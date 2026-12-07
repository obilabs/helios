/**
 * A Google account Helios created a few seconds ago refuses changes (suspend,
 * delete, edits to the account) until Google finishes setting it up; adding the
 * person to a group works at once. The server says how long is left
 * (googleSetupRemainingMs); the page turns that into a time on its own clock
 * when the list arrives, so a clock difference with the server does not matter.
 */

/** When changes to this person may be sent again, on this browser's clock. */
export function googleSetupUntil(remainingMs: unknown, receivedAt: number): number | undefined {
  const ms = Number(remainingMs);
  return Number.isFinite(ms) && ms > 0 ? receivedAt + ms : undefined;
}

/** Whole seconds left in the setting-up pause; 0 when changes can be sent. */
export function googleSetupSecondsLeft(until: number | undefined, now: number): number {
  if (!until || until <= now) return 0;
  return Math.ceil((until - now) / 1000);
}

export const GOOGLE_SETUP_REASON =
  'Google is still setting up this new account. Suspend, Delete and other changes are paused for a few seconds; adding to groups works now.';
