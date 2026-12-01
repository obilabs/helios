/**
 * The timeline on an onboarding or offboarding template: when (trigger) and
 * what (actions) the request's tasks are. Shared by both template services so
 * the shape is checked in one place.
 *
 * Until 2026-12-01 neither service read or wrote the `timeline` column, so the
 * editor's Timeline Actions were dropped on save and approving a request made
 * no tasks (found on a real tenant).
 */

export class TemplateTimelineError extends Error {}

// The triggers the editor offers and timeline-generator.service.ts understands.
const TRIGGERS = new Set(['on_approval', 'days_before_start', 'on_start_date', 'days_after_start']);

/**
 * Check a timeline from a request body and return it as JSON for the jsonb
 * column. Throws TemplateTimelineError with a sentence an admin can act on.
 */
export function timelineForStorage(value: unknown): string {
  if (!Array.isArray(value)) {
    throw new TemplateTimelineError('The timeline must be a list of trigger points.');
  }
  value.forEach((entry, i) => {
    const n = i + 1;
    if (!entry || typeof entry !== 'object') {
      throw new TemplateTimelineError(`Timeline entry ${n} is not a trigger point.`);
    }
    const { trigger, actions } = entry as { trigger?: unknown; actions?: unknown };
    if (typeof trigger !== 'string' || !TRIGGERS.has(trigger)) {
      throw new TemplateTimelineError(`Timeline entry ${n} has an unknown trigger "${String(trigger)}".`);
    }
    if (!Array.isArray(actions)) {
      throw new TemplateTimelineError(`Timeline entry ${n} has no list of actions.`);
    }
  });
  return JSON.stringify(value);
}

/** Read the column back; anything that is not a list becomes an empty timeline. */
export function timelineFromRow(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
