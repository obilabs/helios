/**
 * Reading Google's customer usage report (Reports API customerUsageReports)
 * for the "accounts" application. No Google call here: dates and parsing only.
 *
 * The report is dated by Google's day (Pacific time) and arrives days late:
 * Google's lag page gives 1 to 5 days for account data.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** The newest day asked for, and how many days back before giving up. */
const NEWEST_DAYS_BACK = 2;
const OLDEST_DAYS_BACK = 7;

/** The day (YYYY-MM-DD) it is for Google's reports, whose days are Pacific. */
export function pacificDate(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** The days worth asking for, newest first. */
export function newestReportDates(today: string): string[] {
  const start = Date.parse(`${today}T00:00:00Z`);
  const dates: string[] = [];
  for (let back = NEWEST_DAYS_BACK; back <= OLDEST_DAYS_BACK; back++) {
    dates.push(new Date(start - back * DAY_MS).toISOString().slice(0, 10));
  }
  return dates;
}

/** The newest day Google has, when it refuses a later one and names it; else null. */
export function notYetAvailableAfter(error: any): string | null {
  return /later than (\d{4}-\d{2}-\d{2})/.exec(String(error?.message ?? ''))?.[1] ?? null;
}

/**
 * The report's own date and its `accounts:` numbers, or null when Google sent
 * no report, one without a date, or one whose account data is not there yet
 * (`num_users`, always asked for, is missing).
 */
export function seatTotalsFrom(data: any): { date: string; values: Map<string, number> } | null {
  const report = data?.usageReports?.[0];
  if (!report || !/^\d{4}-\d{2}-\d{2}$/.test(String(report.date ?? ''))) return null;
  const values = new Map<string, number>();
  for (const p of report.parameters ?? []) {
    const name = /^accounts:(\w+)$/.exec(String(p?.name ?? ''))?.[1];
    // Google sends integers as strings. Anything else is not a seat total.
    if (name && /^\d+$/.test(String(p.intValue ?? ''))) values.set(name, Number(p.intValue));
  }
  return values.has('num_users') ? { date: report.date, values } : null;
}
