/**
 * Platform licences: what Google Workspace and Microsoft 365 report for the
 * tenant (`platform_licenses`, VOCABULARY.md "Platform license (Helios)").
 *
 * The table is filled by sync only. The database enforces it
 * (`platform_licenses_sync_rule()` in init.sql): a write is refused unless the
 * transaction names its sync in `helios.sync_source`, and a sync adds, changes
 * and removes only the rows whose `source` is its own. `asLicenseSync()` is the
 * one way code in Helios writes the table.
 */
import { db } from '../database/connection.js';

/** The integrations that fill `platform_licenses` (its `source` CHECK). */
export const PLATFORM_LICENSE_SOURCES = ['google_workspace', 'microsoft_365'] as const;
export type PlatformLicenseSource = (typeof PLATFORM_LICENSE_SOURCES)[number];

/** One licence as the API answers it (the table's own column names). */
export interface PlatformLicense {
  id: string;
  source: PlatformLicenseSource;
  external_id: string;
  name: string;
  sku_code: string | null;
  seat_unit: string;
  /** Seats the tenant has; null when the vendor does not report it. */
  seat_count: number | null;
  seats_assigned: number | null;
  seats_available: number | null;
  /** When the sync last wrote the row; null only for a licence read live from the vendor. */
  last_synced_at: string | null;
}

/** The columns of `PlatformLicense`, for a SELECT. */
export const PLATFORM_LICENSE_COLUMNS =
  'id, source, external_id, name, sku_code, seat_unit, seat_count, seats_assigned, seats_available, last_synced_at';

/**
 * Run `work` as the `source` sync: one transaction with
 * `helios.sync_source` set, so the sync rule lets it write that source's
 * rows and nothing else. Joined to an outer transaction, it puts the outer
 * writer back when `work` succeeds.
 */
export async function asLicenseSync<T>(source: PlatformLicenseSource, work: () => Promise<T>): Promise<T> {
  return db.inTransaction(async () => {
    const before = await db.query(`SELECT current_setting('helios.sync_source', true) AS writer`);
    await db.query(`SELECT set_config('helios.sync_source', $1, true)`, [source]);
    const result = await work();
    // On failure the transaction rolls back, and the setting with it.
    await db.query(`SELECT set_config('helios.sync_source', $1, true)`, [before.rows[0]?.writer ?? '']);
    return result;
  });
}

/** One licence as a sync reports it. */
export interface ReportedLicense {
  external_id: string;
  name: string;
  sku_code: string | null;
  seat_count: number | null;
  seats_assigned: number | null;
  seats_available: number | null;
  service_plans: unknown[];
  raw_data: unknown;
}

/**
 * Make `source`'s rows for the organization exactly `reported`: add or update
 * each one, and remove the ones the vendor no longer reports (a SKU the tenant
 * dropped). One transaction as that sync, so a failure leaves the last good
 * copy as it was.
 */
export async function replaceReportedLicenses(
  organizationId: string,
  source: PlatformLicenseSource,
  reported: ReportedLicense[],
): Promise<{ synced: number; removed: number }> {
  return asLicenseSync(source, async () => {
    for (const l of reported) {
      await db.query(
        `INSERT INTO platform_licenses (
           organization_id, source, external_id, name, sku_code,
           seat_count, seats_assigned, seats_available,
           service_plans, raw_data, last_synced_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
         ON CONFLICT (organization_id, source, external_id)
         DO UPDATE SET
           name = EXCLUDED.name,
           sku_code = EXCLUDED.sku_code,
           seat_count = EXCLUDED.seat_count,
           seats_assigned = EXCLUDED.seats_assigned,
           seats_available = EXCLUDED.seats_available,
           service_plans = EXCLUDED.service_plans,
           raw_data = EXCLUDED.raw_data,
           last_synced_at = NOW()`,
        [
          organizationId, source, l.external_id, l.name, l.sku_code,
          l.seat_count, l.seats_assigned, l.seats_available,
          JSON.stringify(l.service_plans ?? []), JSON.stringify(l.raw_data ?? null),
        ],
      );
    }
    const gone = await db.query(
      `DELETE FROM platform_licenses
        WHERE organization_id = $1 AND source = $2 AND NOT (external_id = ANY($3::text[]))`,
      [organizationId, source, reported.map((l) => l.external_id)],
    );
    return { synced: reported.length, removed: gone.rowCount || 0 };
  });
}
