import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { googleWorkspaceService } from './google-workspace.service.js';
import { GOOGLE_LICENSE_PRODUCTS } from '../config/google-license-skus.js';
import type { GoogleRefusal } from '../lib/google-licence-errors.js';
import { replaceReportedLicenses, type ReportedLicense } from '../lib/platform-licenses.js';

/**
 * The licence step of the Google Workspace sync: the licences Google reports,
 * stored in `platform_licenses` as source `google_workspace`.
 *
 *   - `seats_assigned`: assignments per SKU, from the Licensing API.
 *   - `seat_count`: the total in Google's customer usage report, with that
 *     report's date in `seat_count_reported_on`. Empty where the report has no
 *     total for the SKU (a total of 0 for a licence people hold is no total),
 *     and when the report could not be read.
 *
 * A row exists only for a licence the Licensing API lists assignments of: a
 * total in the report never makes one by itself.
 *
 * How the last run went is kept beside the connection (`gw_credentials
 * .licenses_sync_status`, `_error`, `licenses_last_synced_at`) for the screens.
 * Licences and usage reports are optional permissions, so a refusal here never
 * fails the directory sync; the reasons stored are Helios's own sentences,
 * never Google's text.
 */

export type LicensesSyncStatus = 'completed' | 'partial' | 'failed';

type Refusal = GoogleRefusal | null | undefined;

/** Why Google did not list the licences. Only a missing permission is told as one. */
export const licensesUnread = (refusal: Refusal): string => ({
  permission: 'Google refused to list licences. Authorise the Licences permission for Helios in the Google Admin console.',
  api_disabled: 'The Enterprise License Manager API is turned off in your Google Cloud project, so licences could not be read. Turn it on there.',
  rate_limited: 'Google is limiting requests at the moment, so licences could not be read. The next sync tries again.',
  refused: 'Google refused to list licences for the connected administrator account.',
  failed: 'Google could not list the licences.',
})[refusal ?? 'failed'];

/** Why the seat totals could not be read. */
export const totalsUnread = (refusal: Refusal): string => ({
  permission: 'Google refused its usage report, so seat totals are not shown. Authorise the Usage reports permission for Helios in the Google Admin console.',
  api_disabled: 'The Admin SDK API is turned off in your Google Cloud project, so seat totals are not shown. Turn it on there.',
  rate_limited: 'Google is limiting requests at the moment, so seat totals are not shown. The next sync tries again.',
  refused: 'Google refused its usage report for the connected administrator account, so seat totals are not shown.',
  failed: 'Google could not give its usage report, so seat totals are not shown.',
})[refusal ?? 'failed'];

export const LICENSES_NOT_STORED = 'The licences could not be stored.';
export const TOTALS_NO_REPORT = 'Google has no usage report for the last week, so seat totals are not shown.';
const productsUnread = (names: string[]) =>
  `Google did not list the licences of ${names.join(', ')}; the ones shown are from an earlier sync.`;

class GoogleLicenseSyncService {
  /** Read the licences and make Helios's copy match. Never throws: the outcome is stored and returned. */
  async syncLicenses(organizationId: string): Promise<{ status: LicensesSyncStatus; error: string | null }> {
    try {
      const inventory = await googleWorkspaceService.getLicenseInventory(organizationId);
      if (!inventory.success || !inventory.licenses) {
        return await this.recordFailure(organizationId, licensesUnread(inventory.refusal));
      }
      const unread = inventory.unreadProducts ?? [];
      const report = await googleWorkspaceService.getLicenseSeatTotals(organizationId);

      const totals = new Map(report.totals.map((t) => [`${t.productId}/${t.skuId}`, t]));
      const reported: ReportedLicense[] = inventory.licenses.map((l) => {
        const external_id = `${l.productId}/${l.skuId}`;
        return googleLicense(external_id, l.skuName, l.assignedCount, totals.get(external_id)?.seats ?? null, report.reportedOn);
      });

      const problems: string[] = [];
      if (unread.length) {
        problems.push(productsUnread(GOOGLE_LICENSE_PRODUCTS.filter((p) => unread.includes(p.productId)).map((p) => p.name)));
      }
      if (!report.success) problems.push(totalsUnread(report.refusal));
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
  external_id: string, name: string, assigned: number, reportedSeats: number | null, reportedOn: string | null,
): ReportedLicense {
  // People hold it, so 0 seats cannot be its total.
  const seats = reportedSeats === 0 && assigned > 0 ? null : reportedSeats;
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
