/**
 * Calendar-date comparisons for DATE columns (due date, start date).
 *
 * node-postgres returns a DATE as a Date at midnight (server time, UTC in the
 * containers), so `new Date(due) < new Date()` is true from the first second of
 * the due day: a task due today showed as overdue on the HR dashboard while the
 * Overdue Tasks count (SQL `due_date < CURRENT_DATE`) said 0. These compare the
 * calendar day, as the SQL does.
 */

/** "YYYY-MM-DD" for a DATE value (Date or string), or null. */
export function toDateOnly(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return m ? m[1] : null;
}

/** Before today (server date, UTC). A task due today is not overdue. */
export function isBeforeToday(value: Date | string | null | undefined, now: Date = new Date()): boolean {
  const day = toDateOnly(value);
  return !!day && day < now.toISOString().slice(0, 10);
}
