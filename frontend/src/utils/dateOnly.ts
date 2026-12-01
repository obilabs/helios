/**
 * Plain calendar dates (start date, last day, due date), as opposed to instants.
 *
 * The API sends a DATE column either as "2026-12-01" or as midnight UTC
 * ("2026-12-01T00:00:00.000Z"). `new Date(value).toLocaleDateString()` turns either
 * into the previous day anywhere west of UTC, and comparing the raw string with
 * today's "YYYY-MM-DD" put a task due today under "Upcoming". These helpers treat
 * the value as the calendar day it names.
 */

const DAY = /^(\d{4})-(\d{2})-(\d{2})/;

/** "YYYY-MM-DD" for a date-only value, or null when there is none. */
export function dateOnly(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = DAY.exec(value);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** Today in the viewer's own time zone, as "YYYY-MM-DD". */
export function todayDateOnly(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** The calendar day as a local Date at midnight, for formatting. */
function localMidnight(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** Show a date-only value in the viewer's locale; `fallback` when there is none. */
export function formatDateOnly(
  value: string | null | undefined,
  options?: Intl.DateTimeFormatOptions,
  fallback = ''
): string {
  const day = dateOnly(value);
  if (!day) return fallback;
  return localMidnight(day).toLocaleDateString(undefined, options);
}

/** Due before today (a task due today is not overdue). */
export function isPastDateOnly(value: string | null | undefined, now: Date = new Date()): boolean {
  const day = dateOnly(value);
  return !!day && day < todayDateOnly(now);
}

/** Whole days from today to the date (0 today, negative when past). */
export function daysUntilDateOnly(value: string | null | undefined, now: Date = new Date()): number | null {
  const day = dateOnly(value);
  if (!day) return null;
  const ms = localMidnight(day).getTime() - localMidnight(todayDateOnly(now)).getTime();
  return Math.round(ms / 86_400_000);
}
