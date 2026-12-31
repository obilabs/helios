/**
 * What still needs an onboarding or offboarding template, in one place. Such a
 * template is not deleted: a scheduled offboarding reads its settings when it
 * runs, and a request makes its tasks from it when it is approved. (A scheduled
 * onboarding took its settings when it was scheduled, so it does not wait.)
 */
import { db } from '../database/connection.js';

export interface WaitingForTemplate {
  kind: 'scheduled_offboarding' | 'request';
  id: string;
  /** Who it is for. */
  name: string;
}

export class TemplateInUseError extends Error {
  constructor(readonly waiting: WaitingForTemplate[]) {
    const named = waiting.slice(0, 5).map((w) => (w.kind === 'request' ? `the request for ${w.name}` : `the scheduled offboarding of ${w.name}`));
    if (waiting.length > named.length) named.push(`${waiting.length - named.length} more`);
    const kinds = new Set(waiting.map((w) => w.kind));
    const what = [
      ...(kinds.has('scheduled_offboarding') ? ['cancel the offboarding under Scheduled Actions'] : []),
      ...(kinds.has('request') ? ['decide on the request under Requests'] : []),
    ].join(' and ').replace(/^./, (c) => c.toUpperCase());
    super(`This template was not deleted, because something still needs it: ${named.join(', ')}. ${what}, or let it finish.`);
  }
}

/** Throws TemplateInUseError when something still needs the template. */
export async function assertTemplateNotWaitedFor(templateId: string): Promise<void> {
  const r = await db.query(
    `SELECT 'scheduled_offboarding' AS kind, id, scheduled_for AS at,
            COALESCE(target_email, NULLIF(concat_ws(' ', target_first_name, target_last_name), ''), 'someone') AS name
       FROM scheduled_user_actions
      WHERE offboarding_template_id = $1 AND action_type = 'offboard' AND status IN ('pending', 'in_progress')
      UNION ALL
     SELECT 'request', id, created_at, COALESCE(email, NULLIF(concat_ws(' ', first_name, last_name), ''), 'someone')
       FROM user_requests
      WHERE template_id = $1 AND status = 'pending'
      ORDER BY at, id`,
    [templateId],
  );
  if (r.rows.length > 0) throw new TemplateInUseError(r.rows.map(({ kind, id, name }: WaitingForTemplate) => ({ kind, id, name })));
}
