/**
 * Outgoing email queue: the rules, with no storage and nothing Helios-specific.
 *
 * The queue engine is pg-boss, the same as Aegis (aegis lib/queue.ts and
 * lib/email-queue.ts): it stores the jobs in Postgres, locks them, retries
 * with backoff, puts back a send that died mid-way, and keeps finished jobs
 * for a while. This file holds the choices made on top of it, so it can move
 * into the shared @obilabs/email package unchanged: it imports nothing.
 *
 * Attempt caps are the Aegis ones. Note on priority: pg-boss fetches the
 * HIGHEST priority number first (ORDER BY priority DESC), so critical is the
 * largest number here.
 *
 * One rule Helios adds: a queue entry is an intent, not a message. It names
 * the purpose, the recipient, the person it is about and the template inputs.
 * The message is built when it is sent. assertIntentInputs() refuses inputs
 * that look like a rendered message or a secret.
 */

export type QueuePriority = 'critical' | 'high' | 'normal' | 'low';

/** pg-boss priority (higher goes first) and attempt cap (the Aegis caps). */
export const PRIORITY_CONFIG: Readonly<Record<QueuePriority, { priority: number; maxAttempts: number }>> = {
  critical: { priority: 30, maxAttempts: 10 }, // account setup and reset links
  high: { priority: 20, maxAttempts: 7 }, // task and request notifications
  normal: { priority: 10, maxAttempts: 5 },
  low: { priority: 0, maxAttempts: 3 },
};

/** Retries: first after about 30 seconds, doubling (pg-boss adds jitter), never more than an hour apart. */
export const RETRY_BASE_SECONDS = 30;
export const RETRY_MAX_SECONDS = 60 * 60;

/** A send still running after this long is taken to have died with its process, and is retried. */
export const SENDING_LEASE_SECONDS = 10 * 60;

/** Jobs are kept this long, waiting or finished (like the send log). */
export const RETENTION_DAYS = 90;

/** Default and bounds of the per-organization sending limit. */
export const DEFAULT_RATE_PER_MINUTE = 30;
export const MIN_RATE_PER_MINUTE = 1;
export const MAX_RATE_PER_MINUTE = 600;

/**
 * Failures that trying again cannot fix. email-not-configured waits for an
 * admin (who then presses Retry), as in Aegis: sending a backlog the moment
 * email is set up is not something anyone asked for.
 */
export const PERMANENT_ERROR_CODES: ReadonlySet<string> = new Set(['email-not-configured']);

export function isPermanentFailure(code: string | null | undefined): boolean {
  return !!code && PERMANENT_ERROR_CODES.has(code);
}

/** pg-boss counts retries, not attempts: the first send plus retryLimit retries. */
export function retryLimitFor(maxAttempts: number): number {
  return Math.max(0, Math.trunc(maxAttempts) - 1);
}

/** The dedupe key: one waiting email per purpose and person. */
export function dedupeKey(purpose: string, ...about: Array<string | number>): string {
  return [purpose, ...about.map(String)].join(':');
}

/** Clamp a requested sending limit to the allowed range. */
export function clampRate(value: unknown): number {
  const n = Math.trunc(Number(value));
  if (value === null || value === undefined || !Number.isFinite(n)) return DEFAULT_RATE_PER_MINUTE;
  return Math.min(Math.max(n, MIN_RATE_PER_MINUTE), MAX_RATE_PER_MINUTE);
}

/** How many more emails may go out now, given how many went out in the last minute. */
export function rateBudget(sentInLastMinute: number, ratePerMinute: number): number {
  return Math.max(0, clampRate(ratePerMinute) - Math.max(0, Math.trunc(sentInLastMinute)));
}

/** Keys an intent may never carry: they would hold a message or a secret. */
const FORBIDDEN_INPUT_KEY = /^(html|text|body|bodyhtml|bodytext|subject|message|link|url|setuplink|secret)$/;
/** Values that look like a link with a secret in it. */
const LINK_WITH_SECRET = /[#?&](token|code|key)=/i;

/**
 * Throws when the inputs look like a rendered message or carry a secret.
 * Checked on every enqueue, so a caller cannot store a body by mistake.
 */
export function assertIntentInputs(inputs: unknown, path = 'inputs'): void {
  if (inputs === null || inputs === undefined) return;
  if (typeof inputs === 'string') {
    if (LINK_WITH_SECRET.test(inputs)) throw new Error(`${path} looks like a link with a secret in it`);
    return;
  }
  if (typeof inputs !== 'object') return;
  for (const [key, value] of Object.entries(inputs as Record<string, unknown>)) {
    const normalised = key.toLowerCase().replace(/[^a-z]/g, '');
    if (FORBIDDEN_INPUT_KEY.test(normalised) || normalised.includes('password') || normalised.includes('token')) {
      throw new Error(`${path}.${key} is not allowed in a queued email: store the intent, build the message at send time`);
    }
    assertIntentInputs(value, `${path}.${key}`);
  }
}
