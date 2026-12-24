/**
 * How a licence's seats read on a screen. A number the vendor does not report
 * says so; a total for a past day (Google's usage report) names that day.
 */
import type { GoogleLicensesSync, LicenseRow } from './microsoftApi';
import { formatDateOnly } from '../utils/dateOnly';

/** The dashboard's Google licence card, as `/dashboard/stats` answers it. */
export interface GoogleLicenseCard {
  /** Assignments of `sku_name`, or of every Workspace edition; null before the first licence sync. */
  used: number | null;
  /** Google's own total for the same licences, or null. */
  total: number | null;
  /** The day (YYYY-MM-DD) `total` is for. */
  seat_count_reported_on: string | null;
  sku_name: string | null;
  /** Assignments of every Workspace edition; what `admin_limit` is compared with. */
  seats_assigned: number | null;
  /** The limit an administrator entered in Settings. Never Google's number. */
  admin_limit: number | null;
  sync: GoogleLicensesSync;
}

type Seats = Pick<LicenseRow, 'source' | 'seat_count_reported_on'>;

export const notReported = (source: LicenseRow['source']): string =>
  source === 'google_workspace' ? 'Not reported by Google' : 'Not reported';

/** " as of 21 Dec 2026" for a total that is for a past day, else "". */
export const asOf = (day: string | null | undefined): string => (day ? ` as of ${formatDateOnly(day)}` : '');

/** The seat total: "25", "50 as of <date>" or "Not reported by Google". */
export const seatTotalText = (l: Seats & Pick<LicenseRow, 'seat_count'>): string =>
  l.seat_count === null ? notReported(l.source) : `${l.seat_count.toLocaleString()}${asOf(l.seat_count_reported_on)}`;

/** One licence in a picker: its name, platform and, when known, the seats left. */
export function licenseOptionText(l: Seats & Pick<LicenseRow, 'name' | 'seats_available'>): string {
  const left = l.seats_available !== null && l.seats_available >= 0
    ? ` - ${l.seats_available} available${asOf(l.seat_count_reported_on)}`
    : '';
  return `${l.name} (${l.source === 'google_workspace' ? 'Google' : 'Microsoft'})${left}`;
}
