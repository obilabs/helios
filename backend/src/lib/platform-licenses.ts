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
  /**
   * Seats left, never negative. Microsoft 365, whose total is current: 0 when
   * more are assigned than there are. Google, whose total is days old: null then
   * (seats may have been added since), and null when there is no total.
   */
  seats_available: number | null;
  /**
   * The day (YYYY-MM-DD) `seat_count` is true for, when the vendor reports the
   * total for a past day: Google's usage report. Null when `seat_count` is as
   * current as `last_synced_at` (Microsoft 365), and when there is no total.
   */
  seat_count_reported_on: string | null;
  /** When the sync last wrote the row. */
  last_synced_at: string;
}

/** The columns of `PlatformLicense`, for a SELECT. */
export const PLATFORM_LICENSE_COLUMNS =
  'id, source, external_id, name, sku_code, seat_unit, seat_count, seats_assigned, seats_available, ' +
  // As text: a date has no time zone, and the driver would make it a local midnight.
  'seat_count_reported_on::text AS seat_count_reported_on, last_synced_at';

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
  /** YYYY-MM-DD; only with a `seat_count` the vendor reports for a past day. */
  seat_count_reported_on?: string | null;
  service_plans: unknown[];
  raw_data: unknown;
}

/**
 * Make `source`'s rows for the organization exactly `reported`: add or update
 * each one, and remove the ones the vendor no longer reports (a SKU the tenant
 * dropped). One transaction as that sync, so a failure leaves the last good
 * copy as it was.
 *
 * `unreadProducts`: Google products (the part of `external_id` before the
 * slash) that could not be read this time. Their rows stay as they were:
 * "not read" is not "no longer reported".
 */
export async function replaceReportedLicenses(
  organizationId: string,
  source: PlatformLicenseSource,
  reported: ReportedLicense[],
  unreadProducts: string[] = [],
): Promise<{ synced: number; removed: number }> {
  return asLicenseSync(source, async () => {
    // Always in the same order, so two syncs at once wait for each other's rows
    // instead of deadlocking.
    const ordered = [...reported].sort((a, b) => (a.external_id < b.external_id ? -1 : a.external_id > b.external_id ? 1 : 0));
    for (const l of ordered) {
      await db.query(
        `INSERT INTO platform_licenses (
           organization_id, source, external_id, name, sku_code,
           seat_count, seats_assigned, seats_available, seat_count_reported_on,
           service_plans, raw_data, last_synced_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
         ON CONFLICT (organization_id, source, external_id)
         DO UPDATE SET
           name = EXCLUDED.name,
           sku_code = EXCLUDED.sku_code,
           seat_count = EXCLUDED.seat_count,
           seats_assigned = EXCLUDED.seats_assigned,
           seats_available = EXCLUDED.seats_available,
           seat_count_reported_on = EXCLUDED.seat_count_reported_on,
           service_plans = EXCLUDED.service_plans,
           raw_data = EXCLUDED.raw_data,
           last_synced_at = NOW()`,
        [
          organizationId, source, l.external_id, l.name, l.sku_code,
          l.seat_count, l.seats_assigned, l.seats_available, l.seat_count_reported_on ?? null,
          JSON.stringify(l.service_plans ?? []), JSON.stringify(l.raw_data ?? null),
        ],
      );
    }
    const gone = await db.query(
      `DELETE FROM platform_licenses
        WHERE organization_id = $1 AND source = $2 AND NOT (external_id = ANY($3::text[]))
          AND NOT (split_part(external_id, '/', 1) = ANY($4::text[]))`,
      [organizationId, source, reported.map((l) => l.external_id), unreadProducts],
    );
    return { synced: reported.length, removed: gone.rowCount || 0 };
  });
}
