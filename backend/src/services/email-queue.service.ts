/**
 * Outgoing email queue.
 *
 * Every product email (setup and reset links, the onboarding welcome, task and
 * request notifications) is queued here and sent from here, so a failed send
 * is tried again instead of being lost.
 *
 * The queue itself is shared with Aegis and lives in @obilabs/email: the
 * policy (attempt caps, backoff, dedupe, the sending limit, what is
 * permanent), the engine interface over pg-boss, and the send, retry and
 * cancel logic. This module supplies what is Helios's own: pg-boss started on
 * Helios's connection pool, the pause switch and the sending limit read from
 * email_settings, the recent sends read from the send log (email_attempts),
 * and the logger.
 *
 * A job is an intent, not a message: purpose, recipient, the person it is
 * about and the template inputs. Each purpose registers a handler
 * (registerEmailIntent) that builds the message from the database at send
 * time and sends it through sendEmail(), which writes the send log. A setup
 * link's token is minted inside that handler, so a job never holds a working
 * link.
 *
 * Helios is one organization per installation, so the switch and the limit
 * are read across the email_settings rows (any paused pauses; the lowest
 * limit applies).
 */
import { PgBoss } from 'pg-boss';
import {
  clampRate,
  createEmailQueue,
  engineFrom,
  ensureEmailQueue,
  type EmailQueueEngine,
  type QueueItemView,
  type QueueStatus,
} from '@obilabs/email';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';

// Re-exported so the rest of Helios imports the queue from here, and only
// this file and the send module import @obilabs/email (email-single-sender.test.ts).
export {
  EMAIL_QUEUE_OPTIONS,
  MAX_RATE_PER_MINUTE,
  MIN_RATE_PER_MINUTE,
  dedupeKey,
  type DeliveryOutcome,
  type EmailIntent,
  type EmailOutcome,
  type EmailQueueEngine,
  type EngineJob,
  type EnqueueRequest,
  type IntentHandler,
  type QueueItem,
  type QueueItemView,
  type QueueStatus,
  type QueuedReason,
  type RetryResult,
} from '@obilabs/email';

export const EMAIL_QUEUE_NAME = 'helios-email';

/** How often the worker looks for due emails. */
const DEFAULT_INTERVAL_MS = 15_000;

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
      await ensureEmailQueue(boss, EMAIL_QUEUE_NAME);
      bossInstance = boss;
      engine = engineFrom(boss, EMAIL_QUEUE_NAME);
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

/** The pause switch, the sending limit and the sends in the last minute (test sends excluded). */
async function readGate() {
  const r = await db.query(
    `SELECT COALESCE(bool_or(s.queue_paused), false) AS paused,
            MIN(s.queue_rate_per_minute) AS rate,
            (SELECT COUNT(*) FROM email_attempts a
              WHERE a.attempted_at > NOW() - INTERVAL '1 minute'
                AND a.purpose IS DISTINCT FROM 'test')::int AS recent
       FROM email_settings s`,
  );
  const row = r.rows[0] ?? {};
  return { paused: row.paused === true, ratePerMinute: row.rate, sentInLastMinute: Number(row.recent ?? 0) };
}

const queue = createEmailQueue({ engine: getEngine, readGate, logger, productName: 'Helios' });

export const {
  registerEmailIntent,
  queuedReasonText,
  enqueueEmail,
  retryQueuedEmail,
  cancelQueuedEmail,
  cancelAllWaiting,
} = queue;

/** One worker pass. Returns how many jobs were attempted. */
export async function processDueEmails(): Promise<number> {
  return queue.processDueEmails();
}

/** Start pg-boss and the in-process sender. Safe to call twice. */
export async function startEmailQueueWorker(intervalMs = DEFAULT_INTERVAL_MS): Promise<void> {
  await queue.startWorker(intervalMs);
}

export async function stopEmailQueueWorker(): Promise<void> {
  queue.stopWorker();
  if (bossInstance) {
    await bossInstance.stop({ graceful: true, timeout: 10_000 }).catch((): void => undefined);
    bossInstance = null;
    engine = null;
    starting = null;
  }
}

// ---------------------------------------------------------------------------
// Settings > Email: status and controls
// ---------------------------------------------------------------------------

export interface QueueOverview {
  paused: boolean;
  pausedAt: Date | null;
  ratePerMinute: number;
  /** Jobs of each status kept now (finished jobs are kept 90 days). */
  counts: Record<QueueStatus, number>;
  /** Jobs not sent: waiting, sending, given up on or cancelled, the ones an admin may act on. */
  items: QueueItemView[];
}

export async function getQueueOverview(organizationId: string, limit = 100): Promise<QueueOverview> {
  const [settings, jobs] = await Promise.all([
    db.query(
      'SELECT queue_paused, queue_paused_at, queue_rate_per_minute FROM email_settings WHERE organization_id = $1',
      [organizationId],
    ),
    queue.listJobs(organizationId, limit),
  ]);
  const s = settings.rows[0];
  return {
    paused: s?.queue_paused === true,
    pausedAt: s?.queue_paused_at ?? null,
    ratePerMinute: clampRate(s?.queue_rate_per_minute),
    counts: jobs.counts,
    items: jobs.items,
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
        SET queue_paused = COALESCE($2::boolean, queue_paused),
            queue_paused_at = CASE WHEN $2::boolean IS NULL THEN queue_paused_at
                                   WHEN $2::boolean THEN NOW() ELSE NULL END,
            queue_paused_by = CASE WHEN $2::boolean IS NULL THEN queue_paused_by
                                   WHEN $2::boolean THEN $4::uuid ELSE NULL END,
            queue_rate_per_minute = COALESCE($3::int, queue_rate_per_minute),
            updated_at = NOW()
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
