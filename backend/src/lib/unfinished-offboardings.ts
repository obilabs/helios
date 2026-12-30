/**
 * Stops a person's scheduled offboardings when what was decided about the
 * person since says they should not go on: made active again, restored, or
 * removed from Helios with their Google account kept.
 *
 * One statement, so it belongs to the caller's transaction: the action is
 * cancelled with the reason, and its lifecycle log says so. A run that is under
 * way reads its action again before it suspends and before it deletes
 * (user-offboarding.service `stopIfOver`).
 */
import { db } from '../database/connection.js';
import type { Queryable } from './person-store.js';

export const MADE_ACTIVE = 'The person was made active again.';
export const RESTORED = 'The person was restored in Helios.';
export const REMOVED_ACCOUNTS_KEPT = 'The person was removed from Helios and their accounts were kept as they are.';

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

/** Returns the ids of the actions it cancelled. */
export async function stopOffboardings(personId: string, options: StopOffboardings, q: Queryable = db): Promise<string[]> {
  const r = await q.query(
    `WITH stopped AS (
       UPDATE scheduled_user_actions
          SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancellation_reason = $3
        WHERE user_id = $1 AND action_type = 'offboard' AND status IN ('pending', 'in_progress')
          -- Of a recurring one, the next occurrence has not begun.
          AND ($4 OR status = 'in_progress' OR (retry_count > 0 AND (is_recurring IS NOT TRUE OR scheduled_for <= now())))
        RETURNING id, organization_id, user_id, target_email
     )
     INSERT INTO user_lifecycle_logs
       (organization_id, action_id, user_id, user_email, action_type, action_step, status, step_description, step_order, triggered_by, triggered_by_user_id)
     SELECT s.organization_id, s.id, s.user_id, s.target_email, 'offboard', 'stop_offboarding', 'skipped', $3,
            1 + COALESCE((SELECT max(l.step_order) FROM user_lifecycle_logs l WHERE l.action_id = s.id), 0),
            CASE WHEN $2::uuid IS NULL THEN 'system' ELSE 'user' END, $2
       FROM stopped s
     RETURNING action_id`,
    [personId, options.by ?? null, options.reason, options.notBegun === true],
  );
  return (r?.rows ?? []).map((row: { action_id: string }) => row.action_id);
}
