import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { googleWorkspaceService } from './google-workspace.service.js';
import { GOOGLE_LICENSE_PRODUCTS, skuName } from '../config/google-license-skus.js';
import { replaceReportedLicenses, type ReportedLicense } from '../lib/platform-licenses.js';

/**
 * The licence step of the Google Workspace sync: the licences Google reports,
 * stored in `platform_licenses` as source `google_workspace`.
 *
 *   - `seats_assigned`: assignments per SKU, from the Licensing API.
 *   - `seat_count`: the total in Google's customer usage report, with that
 *     report's date in `seat_count_reported_on`. Empty where the report has no
 *     total for the SKU, and when the report could not be read.
 *
 * How the last run went is kept beside the connection (`gw_credentials
 * .licenses_sync_status`, `_error`, `licenses_last_synced_at`) for the screens.
 * Licences and usage reports are optional permissions, so a refusal here never
 * fails the directory sync; the reasons stored are Helios's own sentences,
 * never Google's text.
 */

export type LicensesSyncStatus = 'completed' | 'partial' | 'failed';

export const LICENSES_REFUSED =
  'Google refused to list licences. Authorise the Licences permission for Helios in the Google Admin console.';
export const LICENSES_NO_ANSWER = 'Google did not answer the licence request.';
export const LICENSES_NOT_STORED = 'The licences could not be stored.';
export const TOTALS_REFUSED =
  'Google refused its usage report, so seat totals are not shown. Authorise the Usage reports permission for Helios in the Google Admin console.';
export const TOTALS_NO_ANSWER = 'Google did not answer the usage report request, so seat totals are not shown.';
export const TOTALS_NO_REPORT = 'Google has no usage report for the last week, so seat totals are not shown.';
const productsUnread = (names: string[]) =>
  `Google did not list the licences of ${names.join(', ')}; the ones shown are from an earlier sync.`;

class GoogleLicenseSyncService {
  /** Read the licences and make Helios's copy match. Never throws: the outcome is stored and returned. */
  async syncLicenses(organizationId: string): Promise<{ status: LicensesSyncStatus; error: string | null }> {
    try {
      const inventory = await googleWorkspaceService.getLicenseInventory(organizationId);
      if (!inventory.success || !inventory.licenses) {
        return await this.recordFailure(organizationId, inventory.accessDenied ? LICENSES_REFUSED : LICENSES_NO_ANSWER);
      }
      const unread = inventory.unreadProducts ?? [];
      const report = await googleWorkspaceService.getLicenseSeatTotals(organizationId);

      const totals = new Map(report.totals.map((t) => [`${t.productId}/${t.skuId}`, t]));
      const reported: ReportedLicense[] = inventory.licenses.map((l) => {
        const external_id = `${l.productId}/${l.skuId}`;
        return googleLicense(external_id, l.skuName, l.assignedCount, totals.get(external_id)?.seats ?? null, report.reportedOn);
      });
      // Seats Google reports that nobody holds: a licence the tenant has, with none assigned.
      const listed = new Set(reported.map((l) => l.external_id));
      for (const [external_id, t] of totals) {
        if (t.seats > 0 && !listed.has(external_id) && !unread.includes(t.productId)) {
          reported.push(googleLicense(external_id, skuName(t.skuId), 0, t.seats, report.reportedOn));
        }
      }

      const problems: string[] = [];
      if (unread.length) {
        problems.push(productsUnread(GOOGLE_LICENSE_PRODUCTS.filter((p) => unread.includes(p.productId)).map((p) => p.name)));
      }
      if (!report.success) problems.push(report.accessDenied ? TOTALS_REFUSED : TOTALS_NO_ANSWER);
      else if (!report.reportedOn) problems.push(TOTALS_NO_REPORT);
      const status: LicensesSyncStatus = problems.length ? 'partial' : 'completed';
      const error = problems.length ? problems.join(' ') : null;

      const result = await db.inTransaction(async () => {
        const stored = await replaceReportedLicenses(organizationId, 'google_workspace', reported, unread);
        await db.query(
          `UPDATE gw_credentials
              SET licenses_sync_status = $2, licenses_sync_error = $3, licenses_last_synced_at = NOW(), updated_at = NOW()
            WHERE organization_id = $1`,
          [organizationId, status, error],
        );
        return stored;
      });
      logger.info('Google licences sync completed', { organizationId, status, ...result, seatTotalsOn: report.reportedOn });
      return { status, error };
    } catch (error: any) {
      logger.error('Failed to sync Google licences', { organizationId, error: error?.message });
      return this.recordFailure(organizationId, LICENSES_NOT_STORED);
    }
  }

  /** Google was disconnected: its licences are no longer Helios's to show. */
  async forgetLicenses(organizationId: string): Promise<number> {
    return db.inTransaction(async () => {
      const { removed } = await replaceReportedLicenses(organizationId, 'google_workspace', []);
      await db.query(
        `UPDATE gw_credentials
            SET licenses_sync_status = NULL, licenses_sync_error = NULL, licenses_last_synced_at = NULL, updated_at = NOW()
          WHERE organization_id = $1`,
        [organizationId],
      );
      return removed;
    });
  }

  /** The stored licences stay as the last good sync left them, and `licenses_last_synced_at` with them. */
  private async recordFailure(organizationId: string, error: string): Promise<{ status: LicensesSyncStatus; error: string }> {
    await db.query(
      `UPDATE gw_credentials SET licenses_sync_status = 'failed', licenses_sync_error = $2, updated_at = NOW()
        WHERE organization_id = $1`,
      [organizationId, error],
    ).catch((e: any) => logger.warn('Could not record the Google licence sync failure', { organizationId, error: e?.message }));
    return { status: 'failed', error };
  }
}

function googleLicense(
  external_id: string, name: string, assigned: number, seats: number | null, reportedOn: string | null,
): ReportedLicense {
  return {
    external_id,
    name,
    sku_code: null,
    seat_count: seats,
    seats_assigned: assigned,
    // The total is days older than the assignments. When more are assigned now
    // than the report's total, seats were added since: no number follows.
    seats_available: seats !== null && seats >= assigned ? seats - assigned : null,
    seat_count_reported_on: seats === null ? null : reportedOn,
    service_plans: [],
    raw_data: null,
  };
}

export const googleLicenseSyncService = new GoogleLicenseSyncService();
