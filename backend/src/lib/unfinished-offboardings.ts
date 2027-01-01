/**
 * Stops a person's offboardings when what was decided about the person since
 * says they should not go on: made active again, restored, or removed from
 * Helios with their Google account kept.
 *
 * One statement, so it belongs to the caller's transaction: the action is
 * cancelled with the reason, and its lifecycle log says so. A run that is under
 * way reads its action again before it suspends and before it deletes
 * (user-offboarding.service `stopIfOver`).
 *
 * An offboarding asked for at once, in Helios or by MTP, has no action to
 * cancel. It ends with the request it belongs to, so it is kept here, in the
 * memory of the process that carries it out (`beginRun`).
 */
import { db } from '../database/connection.js';
import type { Queryable } from './person-store.js';

export const MADE_ACTIVE = 'The person was made active again.';
export const RESTORED = 'The person was restored in Helios.';
export const REMOVED_ACCOUNTS_KEPT = 'The person was removed from Helios and their accounts were kept as they are.';

export const ACTION_CANCELLED = 'Somebody asked for this scheduled offboarding to be cancelled.';
/** Said in place of "cancelled": the provider may have the account deleted already. */
export const DELETION_SENT = 'An offboarding had already sent the deletion of an account of this person, which cannot be stopped.';

/**
 * An offboarding this process is carrying out. `stopped`: why it must not go on,
 * once something says so. `deletionSent`: set with no wait between the last look at
 * `stopped` and the request that deletes an account, so whoever stops the run knows
 * whether that was in time.
 */
export interface OffboardingRun {
  stopped: string | null;
  deletionSent: boolean;
  readonly actionId?: string;
  end(): void;
}
const running = new Map<string, Set<OffboardingRun>>();

const forget = (key: string, run: OffboardingRun) => {
  running.get(key)?.delete(run);
  if (running.get(key)?.size === 0) running.delete(key);
};

/**
 * To be ended by the caller, however the run goes. One of a scheduled action that
 * sent a deletion is known until its result is stored (`actionStored`).
 */
export function beginRun(personId: string, actionId?: string): OffboardingRun {
  const key = personId.toLowerCase();
  const run: OffboardingRun = {
    stopped: null, deletionSent: false, actionId,
    end: () => { if (!run.actionId || !run.deletionSent) forget(key, run); },
  };
  running.set(key, (running.get(key) ?? new Set()).add(run));
  return run;
}

const runsOf = (personId: string): OffboardingRun[] => [...(running.get(personId.toLowerCase()) ?? [])];

/** Whether an offboarding of this person is being carried out now that can still be stopped. */
export const isRunning = (personId: string): boolean => runsOf(personId).some((run) => !run.deletionSent);

/** Whether an offboarding of this person that is being carried out has sent a deletion. */
export const deletionSent = (personId: string): boolean => runsOf(personId).some((run) => run.deletionSent);

/**
 * Stops the run of a scheduled action, if there is one. False: it has sent a
 * deletion, so it is not cancelled; it does nothing more after that one.
 */
export function stopAction(actionId: string): boolean {
  for (const runs of running.values()) {
    for (const run of runs) {
      if (run.actionId !== actionId) continue;
      run.stopped ??= ACTION_CANCELLED;
      if (run.deletionSent) return false;
    }
  }
  return true;
}

/** The result of the scheduled action is in its row: from here on that says what it did. */
export function actionStored(actionId: string): void {
  for (const [key, runs] of running) for (const run of [...runs]) if (run.actionId === actionId) forget(key, run);
}

export interface StopOffboardings {
  reason: string;
  /** Who made the change behind it; null when nobody did (a scheduled action). */
  by?: string | null;
  /**
   * The ones that have not begun as well. Without it only a run under way or
   * waiting for its next try is stopped: one planned for a later day still runs.
   */
  notBegun?: boolean;
}

/** Under way or between tries. Of a recurring one, the next occurrence has not begun. */
const BEGUN = `(status = 'in_progress' OR (retry_count > 0 AND (is_recurring IS NOT TRUE OR scheduled_for <= now())))`;

/**
 * Returns the ids of the actions it cancelled. A run that has sent a deletion does
 * nothing more after it, but is not cancelled: its own result says what it did.
 */
export async function stopOffboardings(personId: string, options: StopOffboardings, q: Queryable = db): Promise<string[]> {
  const runs = runsOf(personId);
  for (const run of runs) run.stopped ??= options.reason;
  const deleting = runs.flatMap((run) => (run.deletionSent && run.actionId ? [run.actionId] : []));
  const r = await q.query(
    `WITH stopped AS (
       UPDATE scheduled_user_actions
          SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancellation_reason = $3
        WHERE user_id = $1 AND action_type = 'offboard' AND status IN ('pending', 'in_progress')
          AND ($4 OR ${BEGUN}) AND NOT (id = ANY($5::uuid[]))
        RETURNING id, organization_id, user_id, target_email
     )
     INSERT INTO user_lifecycle_logs
       (organization_id, action_id, user_id, user_email, action_type, action_step, status, step_description, step_order, triggered_by, triggered_by_user_id)
     SELECT s.organization_id, s.id, s.user_id, s.target_email, 'offboard', 'stop_offboarding', 'skipped', $3,
            1 + COALESCE((SELECT max(l.step_order) FROM user_lifecycle_logs l WHERE l.action_id = s.id), 0),
            CASE WHEN $2::uuid IS NULL THEN 'system' ELSE 'user' END, $2
       FROM stopped s
     RETURNING action_id`,
    [personId, options.by ?? null, options.reason, options.notBegun === true, deleting],
  );
  return (r?.rows ?? []).map((row: { action_id: string }) => row.action_id);
}

export interface PlannedOffboarding { id: string; scheduled_for: string }

/** The person's offboardings that are planned and have not begun, the next one first. */
export async function plannedOffboardings(personId: string, q: Queryable = db): Promise<PlannedOffboarding[]> {
  const r = await q.query(
    `SELECT id, scheduled_for FROM scheduled_user_actions
      WHERE user_id = $1 AND action_type = 'offboard' AND status = 'pending' AND NOT ${BEGUN} ORDER BY scheduled_for`,
    [personId],
  );
  return (r?.rows ?? []).map((row: { id: string; scheduled_for: Date | string }) => ({ id: row.id, scheduled_for: new Date(row.scheduled_for).toISOString() }));
}

/** Said to the admin who makes someone active: what is planned stays, for its date was set on purpose. */
export function stillPlanned(planned: PlannedOffboarding[]): string | null {
  if (planned.length === 0) return null;
  const on = planned.map((p) => `${p.scheduled_for.slice(0, 16).replace('T', ' ')} UTC`).join(', ');
  return `An offboarding of this person is still planned for ${on}. If they are to stay, cancel it under Scheduled Actions.`;
}
