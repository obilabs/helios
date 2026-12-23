/**
 * What the screens read about Google Workspace licences: how the last licence
 * sync went, and the dashboard card. Stored rows only, no Google call.
 */
import { db } from '../database/connection.js';
import { GOOGLE_WORKSPACE_PRODUCT } from '../config/google-license-skus.js';

/** How the last licence step of the Google sync went. */
export interface GoogleLicensesSync {
  /** `never`: Google is connected and its licences have not been read yet. */
  status: 'never' | 'completed' | 'partial' | 'failed';
  /** When licences were last stored; a later failure does not move it. */
  last_synced_at: string | null;
  /** What was not read, for people. */
  error: string | null;
}

/** Null when Google Workspace is not connected. */
export async function googleLicensesSync(organizationId: string): Promise<GoogleLicensesSync | null> {
  const r = await db.query(
    `SELECT licenses_sync_status, licenses_last_synced_at, licenses_sync_error
       FROM gw_credentials WHERE organization_id = $1`,
    [organizationId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    status: row.licenses_sync_status ?? 'never',
    last_synced_at: row.licenses_last_synced_at ?? null,
    error: row.licenses_sync_error ?? null,
  };
}

/** The dashboard's Google licence card. */
export interface GoogleLicenseCard {
  /** Assignments the headline counts: of `sku_name`, or of every Workspace edition. Null before the first licence sync. */
  used: number | null;
  /** The total Google reports for the same licences; null when it reports none. */
  total: number | null;
  /** The day (YYYY-MM-DD) `total` is for. */
  seat_count_reported_on: string | null;
  /** The one edition the headline is about, or null when it counts several. */
  sku_name: string | null;
  /** Assignments of every Workspace edition; what `admin_limit` is compared with. */
  seats_assigned: number | null;
  /** The limit an administrator entered in Settings. Never Google's number. */
  admin_limit: number | null;
  sync: GoogleLicensesSync;
}

/**
 * Each SKU is its own pool of seats, so totals are never added up. When Google
 * reports a total for every edition in use, the headline is the fullest one.
 * When a total is missing the headline is the plain count of assignments: a
 * partial total would hide the editions without one. Add-ons (Vault, archived
 * users) are on the Licenses page only; counting them would count a person twice.
 */
export async function googleLicenseCard(organizationId: string, adminLimit: number | null): Promise<GoogleLicenseCard | null> {
  const sync = await googleLicensesSync(organizationId);
  if (!sync) return null;
  const r = await db.query(
    `SELECT name, seat_count, seats_assigned, seat_count_reported_on::text AS seat_count_reported_on
       FROM platform_licenses
      WHERE organization_id = $1 AND source = 'google_workspace' AND split_part(external_id, '/', 1) = $2
      ORDER BY name`,
    [organizationId, GOOGLE_WORKSPACE_PRODUCT],
  );
  const card: GoogleLicenseCard = {
    used: null, total: null, seat_count_reported_on: null, sku_name: null, seats_assigned: null, admin_limit: adminLimit, sync,
  };
  // Never stored: nothing is known, which is not the same as none assigned.
  if (!sync.last_synced_at) return card;
  const editions: Array<{ name: string; seat_count: number | null; seats_assigned: number; seat_count_reported_on: string | null }> = r.rows;
  card.seats_assigned = editions.reduce((n, e) => n + (e.seats_assigned ?? 0), 0);
  card.used = card.seats_assigned;
  if (editions.length === 1) card.sku_name = editions[0].name;
  if (editions.length > 0 && editions.every((e) => e.seat_count !== null)) {
    const fill = (e: (typeof editions)[number]) => (e.seat_count! > 0 ? e.seats_assigned / e.seat_count! : e.seats_assigned > 0 ? Infinity : 0);
    const fullest = editions.reduce((a, b) => (fill(b) > fill(a) ? b : a));
    card.used = fullest.seats_assigned;
    card.total = fullest.seat_count;
    card.seat_count_reported_on = fullest.seat_count_reported_on;
    card.sku_name = fullest.name;
  }
  return card;
}
