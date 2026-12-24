/**
 * Outgoing email queue.
 *
 * Every product email (setup and reset links, the onboarding welcome, task and
 * request notifications) is queued here and sent from here, so a failed send
 * is tried again instead of being lost.
 *
 * The engine is pg-boss, the Postgres job queue Aegis also uses. It owns the
 * job table (schema "pgboss", created and versioned by pg-boss itself), the
 * locking, the retries with backoff, putting back a send that died mid-way,
 * and how long finished jobs are kept. It runs on Helios's own connection
 * pool. The choices made on top of it (attempt caps, backoff, what is
 * permanent, the sending limit) are in lib/email-queue-policy.ts.
 *
 * A job is an intent, not a message: purpose, recipient, the person it is
 * about and the template inputs. Each purpose registers a handler
 * (registerEmailIntent) that builds the message from the database at send
 * time and sends it through sendEmail(), which writes the send log
 * (email_attempts). A setup link's token is minted inside that handler, so a
 * job never holds a working link.
 *
 * Storms are bounded three ways:
 *   - dedupe: the queue's "exclusive" policy allows one waiting or running job
 *     per key (purpose and person), enforced by pg-boss with a unique index;
 *     a repeat enqueue reports "duplicate" and adds nothing;
 *   - a sending limit per minute (email_settings.queue_rate_per_minute);
 *   - one switch (email_settings.queue_paused_at: set = paused) that holds every waiting email.
 * Helios is one organization per installation, so the switch and the limit
 * are read across the email_settings rows (any paused pauses; the lowest
 * limit applies).
 *
 * This module fetches jobs itself instead of using pg-boss's work(), so the
 * pause switch and the limit are checked before anything is taken.
 *
 * enqueueEmail() tries the first send straight away when the queue is not
 * paused and the limit allows, so callers can say "sent" when it was.
 * Otherwise they get "queued" with the reason, never "sent".
 *
 * A send that dies mid-way is retried by pg-boss after SENDING_LEASE_SECONDS.
 * If the provider had already accepted it, the person can receive it twice;
 * for a setup link, the earlier link stops working when the later one is sent.
 */
import { PgBoss, type JobWithMetadata } from 'pg-boss';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import {
  PRIORITY_CONFIG,
  RETENTION_DAYS,
  RETRY_BASE_SECONDS,
  RETRY_MAX_SECONDS,
  SENDING_LEASE_SECONDS,
  assertIntentInputs,
  clampRate,
  isPermanentFailure,
  rateBudget,
  retryLimitFor,
  type QueuePriority,
} from '../lib/email-queue-policy.js';

export const EMAIL_QUEUE_NAME = 'helios-email';

/** How often the worker looks for due emails. */
const DEFAULT_INTERVAL_MS = 15_000;
/** Most jobs one worker pass takes (the sending limit still applies). */
const MAX_PER_PASS = 50;

const RETENTION_SECONDS = RETENTION_DAYS * 24 * 60 * 60;

/** pg-boss settings for the email queue. */
export const EMAIL_QUEUE_OPTIONS = {
  policy: 'exclusive',
  retryDelay: RETRY_BASE_SECONDS,
  retryBackoff: true,
  retryDelayMax: RETRY_MAX_SECONDS,
  expireInSeconds: SENDING_LEASE_SECONDS,
  // A paused queue must not lose its waiting emails to pg-boss's 14-day default.
  retentionSeconds: RETENTION_SECONDS,
  deleteAfterSeconds: RETENTION_SECONDS,
} as const;

/** A job's data: the intent. Never a body, subject, link, token or password. */
export interface EmailIntent {
  organizationId: string;
  purpose: string;
  to: string;
  subjectUserId: string | null;
  inputs: Record<string, unknown>;
  requestedBy: string | null;
}

/** What a failed or cancelled job keeps as its outcome. */
interface JobOutput {
  code?: string;
  message?: string;
  sent?: boolean;
}

export type EngineJob = Pick<
  JobWithMetadata<EmailIntent>,
  'id' | 'data' | 'state' | 'retryCount' | 'retryLimit' | 'startAfter' | 'startedOn' | 'createdOn' | 'completedOn' | 'singletonKey' | 'output'
>;

/** The slice of pg-boss this module uses. Tests pass a stand-in (useEmailQueueEngineForTests). */
export interface EmailQueueEngine {
  send(data: EmailIntent, options: { singletonKey: string; priority: number; retryLimit: number }): Promise<string | null>;
  fetch(batchSize: number): Promise<EngineJob[]>;
  complete(id: string, output: JobOutput): Promise<unknown>;
  fail(id: string, output: JobOutput): Promise<unknown>;
  cancel(ids: string[]): Promise<unknown>;
  resume(id: string): Promise<unknown>;
  retry(id: string): Promise<unknown>;
  find(options: { id?: string; key?: string; data?: object }): Promise<EngineJob[]>;
}

function engineFrom(boss: PgBoss): EmailQueueEngine {
  const q = EMAIL_QUEUE_NAME;
  return {
    send: (data, options) => boss.send(q, data, options),
    fetch: (batchSize) => boss.fetch<EmailIntent>(q, { batchSize, includeMetadata: true }),
    complete: (id, output) => boss.complete(q, id, output),
    fail: (id, output) => boss.fail(q, id, output),
    cancel: (ids) => boss.cancel(q, ids),
    resume: (id) => boss.resume(q, id),
    retry: (id) => boss.retry(q, id),
    find: (options) => boss.findJobs<EmailIntent>(q, options),
  };
}

let engine: EmailQueueEngine | null = null;
let starting: Promise<EmailQueueEngine> | null = null;
let bossInstance: PgBoss | null = null;

/** Start pg-boss on Helios's pool (first use) and make sure the queue exists with current settings. */
async function getEngine(): Promise<EmailQueueEngine> {
  if (engine) return engine;
  if (!starting) {
    starting = (async () => {
      const boss = new PgBoss({
        db: { executeSql: (text: string, values?: unknown[]) => db.query(text, values as any[]) },
        schema: 'pgboss',
        schedule: false,
      });
      boss.on('error', (error: Error) => logger.error('Email queue error', { error: error?.message }));
      await boss.start();
      await boss.createQueue(EMAIL_QUEUE_NAME, { ...EMAIL_QUEUE_OPTIONS });
      // createQueue leaves an existing queue as it was; keep its settings current.
      const { policy: _policy, ...updatable } = EMAIL_QUEUE_OPTIONS;
      await boss.updateQueue(EMAIL_QUEUE_NAME, { ...updatable });
      bossInstance = boss;
      engine = engineFrom(boss);
      return engine;
    })();
    starting.catch(() => {
      starting = null;
    });
  }
  return starting;
}

/** Test hook: use a stand-in for pg-boss. Pass null to forget it. */
export function useEmailQueueEngineForTests(stand: EmailQueueEngine | null): void {
  engine = stand;
  starting = null;
}

// ---------------------------------------------------------------------------
// Intents and outcomes
// ---------------------------------------------------------------------------

/** A job as a purpose's handler sees it. */
export interface QueueItem {
  id: string;
  organizationId: string;
  purpose: string;
  toEmail: string;
  subjectUserId: string | null;
  inputs: Record<string, unknown>;
  requestedBy: string | null;
  /** This attempt's number, from 1. */
  attempt: number;
}

/** What a purpose's handler reports for one attempt. */
export type DeliveryOutcome =
  | { sent: true }
  | { sent: false; code: string; message: string }
  /** The intent no longer applies (for example the person was deleted): not sent, not retried. */
  | { cancelled: string };

export type IntentHandler = (item: QueueItem) => Promise<DeliveryOutcome>;

const handlers = new Map<string, IntentHandler>();

/**
 * Register the code that builds and sends one purpose's email. The module
 * that offers a purpose registers it when it loads, so any process that can
 * queue a purpose can also send it.
 */
export function registerEmailIntent(purpose: string, handler: IntentHandler): void {
  handlers.set(purpose, handler);
}

export interface EnqueueRequest {
  organizationId: string;
  purpose: string;
  to: string;
  /** The person the email is about. */
  subjectUserId?: string | null;
  /** Template inputs. Never a body, subject, link, token or password (assertIntentInputs). */
  inputs?: Record<string, unknown>;
  /**
   * Purpose and person (lib/email-queue-policy.ts dedupeKey). Required: one
   * waiting email per key. (The queue's policy also treats every job without
   * a key as one key, so a key is never left out.)
   */
  dedupeKey: string;
  priority?: QueuePriority;
  requestedBy?: string | null;
  /**
   * Also count an email with the same key sent within this many hours as
   * already done. For automated callers (an onboarding run again), not for an
   * admin who asked for a new one.
   */
  skipIfSentWithinHours?: number;
  /** Try the first send now. Default true. */
  attemptNow?: boolean;
}

export type QueuedReason = 'paused' | 'rate-limited' | 'retrying' | 'waiting';

/** What a caller is told. Only 'sent' means the provider accepted the email. */
export type EmailOutcome =
  | { state: 'sent'; queueId: string }
  | {
      state: 'queued';
      queueId: string;
      reason: QueuedReason;
      nextAttemptAt: Date | null;
      lastError: string | null;
    }
  | { state: 'failed'; queueId: string | null; code: string; message: string }
  | { state: 'duplicate'; queueId: string; existingStatus: 'pending' | 'sending' | 'sent' };

/**
 * Why a queued email has not gone yet, as a clause with no closing full stop,
 * for a caller's message ("...has not been sent yet: <this>.").
 */
export function queuedReasonText(outcome: Extract<EmailOutcome, { state: 'queued' }>): string {
  switch (outcome.reason) {
    case 'paused':
      return 'sending is paused in Settings > Email';
    case 'rate-limited':
      return 'Helios is holding it to stay within the sending limit set in Settings > Email';
    case 'retrying': {
      const why = outcome.lastError ? ` (${outcome.lastError.trim().replace(/\.+$/, '')})` : '';
      return `the first try failed${why}, and Helios will try again`;
    }
    default:
      return 'it is waiting to be sent';
  }
}

/** The status words Helios uses for a job. */
export type QueueStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';

function statusOf(job: Pick<EngineJob, 'state'>): QueueStatus {
  switch (job.state) {
    case 'created':
    case 'retry':
      return 'pending';
    case 'active':
      return 'sending';
    case 'completed':
      return 'sent';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'failed';
  }
}

function outputOf(job: Pick<EngineJob, 'output'>): JobOutput {
  const o = job.output as any;
  if (!o || typeof o !== 'object') return {};
  // pg-boss wraps some outputs (its own timeouts) as { value: {...} }.
  const v = o.value && typeof o.value === 'object' ? o.value : o;
  return {
    code: typeof v.code === 'string' ? v.code : undefined,
    message: typeof v.message === 'string' ? v.message : undefined,
    sent: v.sent === true,
  };
}

/** Attempts made so far (the one running counts). */
function attemptsOf(job: Pick<EngineJob, 'startedOn' | 'retryCount'>): number {
  return job.startedOn ? Number(job.retryCount) + 1 : 0;
}

function outcomeFromJob(job: EngineJob): EmailOutcome {
  const out = outputOf(job);
  switch (job.state) {
    case 'completed':
      return { state: 'sent', queueId: job.id };
    case 'failed':
      return {
        state: 'failed',
        queueId: job.id,
        code: out.code ?? 'send-failed',
        message: out.message ?? 'The email could not be sent.',
      };
    case 'cancelled':
      return {
        state: 'failed',
        queueId: job.id,
        code: out.code ?? 'cancelled',
        message: out.message ?? 'The email was cancelled.',
      };
    case 'retry':
      return {
        state: 'queued',
        queueId: job.id,
        reason: 'retrying',
        nextAttemptAt: job.startAfter ? new Date(job.startAfter) : null,
        lastError: out.message ?? null,
      };
    default:
      return { state: 'queued', queueId: job.id, reason: 'waiting', nextAttemptAt: null, lastError: null };
  }
}

async function findJob(e: EmailQueueEngine, id: string): Promise<EngineJob | null> {
  const jobs = await e.find({ id });
  return jobs[0] ?? null;
}

// ---------------------------------------------------------------------------
// Sending gate: the pause switch and the sending limit
// ---------------------------------------------------------------------------

interface Gate {
  paused: boolean;
  budget: number;
}

async function sendingGate(): Promise<Gate> {
  const r = await db.query(
    `SELECT COALESCE(bool_or(s.queue_paused_at IS NOT NULL), false) AS paused,
            MIN(s.queue_rate_per_minute) AS rate,
            (SELECT COUNT(*) FROM email_attempts a
              WHERE a.attempted_at > NOW() - INTERVAL '1 minute'
                AND a.purpose IS DISTINCT FROM 'test')::int AS recent
       FROM email_settings s`,
  );
  const row = r.rows[0] ?? {};
  return {
    paused: row.paused === true,
    budget: rateBudget(Number(row.recent ?? 0), clampRate(row.rate)),
  };
}

/** Send one fetched job through its purpose's handler and record the result in pg-boss. */
async function deliverJob(e: EmailQueueEngine, job: EngineJob): Promise<void> {
  const intent = job.data;
  const handler = handlers.get(intent?.purpose);
  let outcome: DeliveryOutcome;
  if (!intent || !handler) {
    logger.error('No email handler is registered for a queued purpose', { purpose: intent?.purpose, queueId: job.id });
    outcome = { sent: false, code: 'no-handler', message: 'Helios has no sender for this kind of email.' };
  } else {
    try {
      outcome = await handler({
        id: job.id,
        organizationId: intent.organizationId,
        purpose: intent.purpose,
        toEmail: intent.to,
        subjectUserId: intent.subjectUserId ?? null,
        inputs: intent.inputs ?? {},
        requestedBy: intent.requestedBy ?? null,
        attempt: attemptsOf(job) || 1,
      });
    } catch (error: any) {
      logger.error('Queued email could not be built or sent', { purpose: intent.purpose, queueId: job.id, error: error?.message });
      outcome = { sent: false, code: 'send-error', message: 'The email could not be built or sent.' };
    }
  }

  if ('cancelled' in outcome) {
    // Recorded as the outcome, then taken out of the retries.
    await e.fail(job.id, { code: 'no-longer-applies', message: outcome.cancelled });
    await e.cancel([job.id]);
    logger.info('Queued email no longer applies and was not sent', { purpose: intent?.purpose, queueId: job.id });
    return;
  }
  if (outcome.sent === true) {
    await e.complete(job.id, { sent: true });
    return;
  }
  const failure = outcome as Extract<DeliveryOutcome, { sent: false }>;
  await e.fail(job.id, { code: failure.code, message: failure.message });
  if (isPermanentFailure(failure.code)) {
    // Retrying cannot fix it; an admin presses Retry once it is fixed.
    await e.cancel([job.id]);
  }
  logger.warn('Queued email not sent', { purpose: intent?.purpose, queueId: job.id, code: failure.code, attempt: attemptsOf(job) });
}

/** Send up to `max` due jobs, if the pause switch and the sending limit allow. Returns how many were attempted. */
async function sendDue(e: EmailQueueEngine, max: number): Promise<{ attempted: number; gate: Gate }> {
  const gate = await sendingGate();
  if (gate.paused || gate.budget <= 0) return { attempted: 0, gate };
  const jobs = await e.fetch(Math.min(gate.budget, max));
  for (const job of jobs) await deliverJob(e, job);
  return { attempted: jobs.length, gate };
}

// ---------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------

/**
 * Queue an email and, unless told not to, try to send now. Never throws. A
 * repeat for a key that is already waiting (or, with skipIfSentWithinHours,
 * recently sent) adds nothing and says "duplicate".
 */
export async function enqueueEmail(request: EnqueueRequest): Promise<EmailOutcome> {
  try {
    assertIntentInputs(request.inputs ?? {});
    if (!request.dedupeKey) throw new Error('dedupeKey is required');
  } catch (error: any) {
    logger.error('Refused to queue an email', { purpose: request.purpose, error: error?.message });
    return { state: 'failed', queueId: null, code: 'invalid-intent', message: 'Helios could not queue this email.' };
  }

  const config = PRIORITY_CONFIG[request.priority ?? 'normal'];
  const singletonKey = `${request.organizationId}:${request.dedupeKey}`;
  try {
    const e = await getEngine();

    if (request.skipIfSentWithinHours && request.skipIfSentWithinHours > 0) {
      const since = Date.now() - request.skipIfSentWithinHours * 3_600_000;
      const recent = (await e.find({ key: singletonKey })).find(
        (j) => j.state === 'completed' && j.completedOn && new Date(j.completedOn).getTime() > since,
      );
      if (recent) return { state: 'duplicate', queueId: recent.id, existingStatus: 'sent' };
    }

    const intent: EmailIntent = {
      organizationId: request.organizationId,
      purpose: request.purpose,
      to: request.to,
      subjectUserId: request.subjectUserId ?? null,
      inputs: request.inputs ?? {},
      requestedBy: request.requestedBy ?? null,
    };
    const id = await e.send(intent, {
      singletonKey,
      priority: config.priority,
      retryLimit: retryLimitFor(config.maxAttempts),
    });

    if (!id) {
      const waiting = (await e.find({ key: singletonKey })).find(
        (j) => j.state === 'created' || j.state === 'retry' || j.state === 'active',
      );
      if (waiting) {
        logger.info('Email already waiting; not queued again', { purpose: request.purpose, queueId: waiting.id });
        return { state: 'duplicate', queueId: waiting.id, existingStatus: waiting.state === 'active' ? 'sending' : 'pending' };
      }
      return { state: 'failed', queueId: null, code: 'queue-error', message: 'The email could not be queued.' };
    }

    logger.info('Email queued', { organizationId: request.organizationId, purpose: request.purpose, queueId: id });
    if (request.attemptNow === false) {
      return { state: 'queued', queueId: id, reason: 'waiting', nextAttemptAt: null, lastError: null };
    }
    return await tryNow(e, id);
  } catch (error: any) {
    logger.error('Failed to queue email', {
      organizationId: request.organizationId,
      purpose: request.purpose,
      error: error?.message,
    });
    return { state: 'failed', queueId: null, code: 'queue-error', message: 'The email could not be queued.' };
  }
}

/** Try to send now and report where the given job stands afterwards. */
async function tryNow(e: EmailQueueEngine, id: string): Promise<EmailOutcome> {
  // The fetch takes the next due job by priority: normally this one. If older
  // jobs are ahead of it, it is reported as waiting, which it is.
  const { gate } = await sendDue(e, 1);
  const job = await findJob(e, id);
  if (!job) return { state: 'failed', queueId: id, code: 'not-found', message: 'The queued email is gone.' };
  const outcome = outcomeFromJob(job);
  if (outcome.state === 'queued' && outcome.reason === 'waiting') {
    if (gate.paused) return { ...outcome, reason: 'paused' };
    if (gate.budget <= 0) return { ...outcome, reason: 'rate-limited' };
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

/** One worker pass. Returns how many jobs were attempted. */
export async function processDueEmails(): Promise<number> {
  const e = await getEngine();
  const { attempted } = await sendDue(e, MAX_PER_PASS);
  return attempted;
}

let timer: NodeJS.Timeout | null = null;
let passRunning = false;

/** Start pg-boss and the in-process sender. Safe to call twice. */
export async function startEmailQueueWorker(intervalMs = DEFAULT_INTERVAL_MS): Promise<void> {
  if (timer) return;
  await getEngine();
  timer = setInterval(async () => {
    if (passRunning) return;
    passRunning = true;
    try {
      await processDueEmails();
    } catch (error: any) {
      logger.error('Email queue pass failed', { error: error?.message });
    } finally {
      passRunning = false;
    }
  }, intervalMs);
  timer.unref?.();
  logger.info('Email queue worker started', { intervalMs });
}

export async function stopEmailQueueWorker(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  if (bossInstance) {
    await bossInstance.stop({ graceful: true, timeout: 10_000 }).catch((): void => undefined);
    bossInstance = null;
    engine = null;
    starting = null;
  }
}

// ---------------------------------------------------------------------------
// Settings > Email: status, controls, retry and cancel
// ---------------------------------------------------------------------------

/** A job as the admin screen sees it: what, to whom, where it stands. No inputs, no message. */
export interface QueueItemView {
  id: string;
  purpose: string;
  to_email: string;
  status: QueueStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date | null;
  last_error_code: string | null;
  last_error: string | null;
  created_at: Date;
}

export interface QueueOverview {
  paused: boolean;
  paused_at: Date | null;
  rate_per_minute: number;
  /** Jobs of each status kept now (finished jobs are kept 90 days). */
  counts: Record<QueueStatus, number>;
  /** Jobs not sent: waiting, sending, given up on or cancelled, the ones an admin may act on. */
  items: QueueItemView[];
}

const LIST_ORDER: Record<QueueStatus, number> = { sending: 0, pending: 1, failed: 2, cancelled: 3, sent: 4 };

export async function getQueueOverview(organizationId: string, limit = 100): Promise<QueueOverview> {
  const capped = Math.min(Math.max(Math.trunc(limit) || 100, 1), 200);
  const e = await getEngine();
  const [settings, jobs] = await Promise.all([
    db.query(
      'SELECT (queue_paused_at IS NOT NULL) AS queue_paused, queue_paused_at, queue_rate_per_minute FROM email_settings WHERE organization_id = $1',
      [organizationId],
    ),
    e.find({ data: { organizationId } }),
  ]);
  const s = settings.rows[0];
  const counts: Record<QueueStatus, number> = { pending: 0, sending: 0, sent: 0, failed: 0, cancelled: 0 };
  const items: QueueItemView[] = [];
  for (const job of jobs) {
    const status = statusOf(job);
    counts[status]++;
    if (status === 'sent') continue;
    const out = outputOf(job);
    items.push({
      id: job.id,
      purpose: job.data?.purpose ?? '',
      to_email: job.data?.to ?? '',
      status,
      attempts: attemptsOf(job),
      max_attempts: Number(job.retryLimit) + 1,
      next_attempt_at: status === 'pending' && job.startAfter ? new Date(job.startAfter) : null,
      last_error_code: out.code ?? null,
      last_error: out.message ?? null,
      created_at: new Date(job.createdOn),
    });
  }
  items.sort(
    (a, b) => LIST_ORDER[a.status] - LIST_ORDER[b.status] || b.created_at.getTime() - a.created_at.getTime(),
  );
  return {
    paused: s?.queue_paused === true,
    paused_at: s?.queue_paused_at ?? null,
    rate_per_minute: clampRate(s?.queue_rate_per_minute),
    counts,
    items: items.slice(0, capped),
  };
}

/**
 * Pause or resume sending, or change the sending limit. False when email has
 * never been set up (there is no settings row to hold the switch).
 */
export async function setQueueControls(
  organizationId: string,
  controls: { paused?: boolean; ratePerMinute?: number },
  actorId: string | null,
): Promise<boolean> {
  const r = await db.query(
    `UPDATE email_settings
        SET queue_paused_at = CASE WHEN $2::boolean IS NULL THEN queue_paused_at
                                   WHEN $2::boolean THEN NOW() ELSE NULL END,
            queue_paused_by = CASE WHEN $2::boolean IS NULL THEN queue_paused_by
                                   WHEN $2::boolean THEN $4::uuid ELSE NULL END,
            queue_rate_per_minute = COALESCE($3::int, queue_rate_per_minute),
            updated_by = COALESCE($4::uuid, updated_by)
      WHERE organization_id = $1
      RETURNING organization_id`,
    [
      organizationId,
      typeof controls.paused === 'boolean' ? controls.paused : null,
      controls.ratePerMinute === undefined ? null : clampRate(controls.ratePerMinute),
      actorId,
    ],
  );
  return r.rows.length > 0;
}

async function findOwnJob(e: EmailQueueEngine, organizationId: string, id: string): Promise<EngineJob | null> {
  const job = await findJob(e, id);
  return job && job.data?.organizationId === organizationId ? job : null;
}

export type RetryResult =
  | { result: 'not-found' }
  | { result: 'duplicate' }
  | { result: 'ok'; outcome: EmailOutcome };

/**
 * Admin Retry: a failed or cancelled email is tried again now (if not paused
 * and within the limit). Refused when an equal email is already waiting.
 */
export async function retryQueuedEmail(organizationId: string, id: string): Promise<RetryResult> {
  const e = await getEngine();
  const job = await findOwnJob(e, organizationId, id);
  if (!job || (job.state !== 'failed' && job.state !== 'cancelled')) return { result: 'not-found' };
  if (job.singletonKey) {
    const other = (await e.find({ key: job.singletonKey })).find(
      (j) => j.id !== id && (j.state === 'created' || j.state === 'retry' || j.state === 'active'),
    );
    if (other) return { result: 'duplicate' };
  }
  try {
    if (job.state === 'failed') await e.retry(id);
    else await e.resume(id);
  } catch (error: any) {
    // The unique index on waiting jobs per key: another one was queued meanwhile.
    if (error?.code === '23505') return { result: 'duplicate' };
    throw error;
  }
  return { result: 'ok', outcome: await tryNow(e, id) };
}

/** Admin Cancel: a waiting email is not sent. False when there is no such waiting email. */
export async function cancelQueuedEmail(organizationId: string, id: string): Promise<boolean> {
  const e = await getEngine();
  const job = await findOwnJob(e, organizationId, id);
  if (!job || (job.state !== 'created' && job.state !== 'retry')) return false;
  await e.cancel([id]);
  return true;
}

/** Cancel every waiting email (the brake after pausing a storm). Returns how many. */
export async function cancelAllWaiting(organizationId: string): Promise<number> {
  const e = await getEngine();
  const ids = (await e.find({ data: { organizationId } }))
    .filter((j) => j.state === 'created' || j.state === 'retry')
    .map((j) => j.id);
  if (ids.length > 0) await e.cancel(ids);
  return ids.length;
}
