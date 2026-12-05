/**
 * A Google account Helios has just created is not ready for every change at
 * once. For a few seconds Google answers 412 "User creation is not complete."
 * to an update or a delete of that account, while adding it to a group works
 * straight away. Reading the account back can succeed while changes are still
 * refused, so a read is not a sign that it is ready.
 *
 * Measured on a test tenant, 2026-12-05 (3 rounds): suspend and delete were
 * refused for 0 to under 6 s after the create; a group add was never refused.
 *
 * This module is the one place that knows about that delay:
 * - every Helios path that creates a Google account calls markGoogleAccountCreated;
 * - the Users list reports googleSetupRemainingMs so the page can pause changes
 *   to that person and say why (a click there is sent once, never repeated);
 * - unattended steps (onboarding, the licence after a create) use
 *   waitForGoogleSetup, which waits only on that one refusal, a bounded number
 *   of times, and reports how long it waited.
 *
 * Kept in memory: the window is seconds long, and a restart only ends a pause early.
 */

/** How long the page pauses changes after Helios creates a Google account. */
export const GOOGLE_SETUP_WINDOW_MS = 15_000;

const createdAt = new Map<string, number>();

function key(email: string): string {
  return String(email || '').trim().toLowerCase();
}

/** Record that Helios has just created this Google account. */
export function markGoogleAccountCreated(email: string, now: number = Date.now()): void {
  if (!key(email)) return;
  createdAt.set(key(email), now);
}

/** Milliseconds left before changes to this account should be sent; 0 when none. */
export function googleSetupRemainingMs(email: string, now: number = Date.now()): number {
  const at = createdAt.get(key(email));
  if (at === undefined) return 0;
  const left = at + GOOGLE_SETUP_WINDOW_MS - now;
  if (left <= 0) {
    createdAt.delete(key(email));
    return 0;
  }
  return left;
}

/** Forget every recorded create (tests). */
export function resetGoogleSetupState(): void {
  createdAt.clear();
}

/** True for Google's answer while a new account is still being set up. */
export function isGoogleSetupRefusal(message: unknown): boolean {
  return /creation is not complete/i.test(String(message ?? ''));
}

export interface GoogleSetupWaitOptions {
  /** Pause between tries. */
  stepMs?: number;
  /** Most time spent waiting in total. */
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Run one unattended Google step. If Google answers that the account is still
 * being set up, wait and try again, up to maxWaitMs in total. Any other answer
 * (success or another refusal) is returned at once. The caller records `waits`
 * and `waitedMs` with the step, so the wait is visible in the step's log.
 */
export async function waitForGoogleSetup<T>(
  attempt: () => Promise<T>,
  refusedForSetup: (result: T) => boolean,
  opts: GoogleSetupWaitOptions = {},
): Promise<{ result: T; waits: number; waitedMs: number }> {
  // HELIOS_GOOGLE_SETUP_STEP_MS shortens the pause (tests, small tenants).
  const envStep = parseInt(process.env.HELIOS_GOOGLE_SETUP_STEP_MS || '', 10);
  const stepMs = opts.stepMs ?? (Number.isFinite(envStep) && envStep > 0 ? envStep : 3_000);
  const maxWaitMs = opts.maxWaitMs ?? 20_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let waits = 0;
  let waitedMs = 0;
  let result = await attempt();
  while (refusedForSetup(result) && waitedMs + stepMs <= maxWaitMs) {
    await sleep(stepMs);
    waits += 1;
    waitedMs += stepMs;
    result = await attempt();
  }
  return { result, waits, waitedMs };
}
