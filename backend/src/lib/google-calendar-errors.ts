/**
 * Reading Google Calendar's refusals.
 *
 * A Google account does not have a calendar until Calendar has been set up
 * for it, which for a new account can take several minutes. Until then every
 * Calendar call for that person is refused with 403 `notACalendarUser`, "The
 * user must be signed up for Google Calendar." For "cancel this person's
 * future events" that refusal is an answer, not a failure: someone with no
 * calendar has no events.
 *
 * No imports, on purpose: a pure reading, tested as one.
 */
export function isNoCalendarError(error: unknown): boolean {
  const e = error as {
    message?: unknown;
    errors?: Array<{ reason?: unknown }>;
    response?: { data?: { error?: { message?: unknown; errors?: Array<{ reason?: unknown }> } } };
  } | null | undefined;
  if (!e) return false;
  const reasons = [...(e.errors || []), ...(e.response?.data?.error?.errors || [])].map((x) => String(x?.reason || ''));
  if (reasons.includes('notACalendarUser')) return true;
  const text = `${typeof e.message === 'string' ? e.message : ''} ${typeof e.response?.data?.error?.message === 'string' ? e.response.data.error.message : ''}`;
  return /must be signed up for Google Calendar/i.test(text);
}
