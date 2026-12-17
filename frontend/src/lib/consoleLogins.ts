/**
 * `list logins` in the console: reading the login-activity answer.
 *
 * GET /api/v1/login-activity answers core's list shape, `{ data: [...], next_cursor }`
 * (it answered `{ success, data: { events: [...], total } }` before; both are read).
 * The console once read `data` itself as the list of the old shape, so the
 * command stopped with "is not iterable" before printing anything; it also
 * looked for the time under names the API does not use.
 */

/** One login as GET /api/v1/login-activity returns it. */
export interface LoginEvent {
  user_email?: string | null;
  login_timestamp?: string | null;
  ip_address?: string | null;
  is_successful?: boolean | null;
  country_code?: string | null;
  country_name?: string | null;
  region?: string | null;
}

/** The logins in an answer from the API, or null when the answer holds none to read. */
export function loginEventsFromResponse(body: unknown): LoginEvent[] | null {
  const data = (body as { data?: unknown } | null | undefined)?.data;
  if (Array.isArray(data)) return data as LoginEvent[];
  const events = (data as { events?: unknown } | null | undefined)?.events;
  return Array.isArray(events) ? (events as LoginEvent[]) : null;
}

/** One line of the `list logins` table, and whether the sign-in succeeded. */
export function formatLoginLine(login: LoginEvent): { text: string; ok: boolean } {
  const when = login.login_timestamp ? new Date(login.login_timestamp) : null;
  const timestamp = (when && !Number.isNaN(when.getTime()) ? when.toLocaleString() : 'unknown').padEnd(22);
  const email = (login.user_email || 'unknown').substring(0, 33).padEnd(35);
  const ip = (login.ip_address || 'N/A').padEnd(18);
  // Country, with the state/province when the location database has it.
  const place = [login.region, login.country_name || login.country_code].filter(Boolean).join(', ');
  const location = (place || 'N/A').substring(0, 22).padEnd(24);
  const ok = login.is_successful !== false;
  return { text: `${timestamp}${email}${ip}${location}${ok ? 'OK' : 'FAILED'}`, ok };
}
