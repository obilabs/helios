/**
 * Who an offboarding acts on. An offboarding names its person in one field,
 * the top-level `person_id` (or, for a raw `config`, `config.person_email`),
 * but its settings can carry a person too. This is the one place that reads
 * every field naming the person: each is asked the target rule
 * (lib/account-guard.ts), and all of them must be the same person. The routes
 * ask it before anything is stored or run, and the scheduler asks it again
 * when a scheduled action runs.
 *
 * The people an offboarding hands things to (`manager_email`,
 * `email_forward_address`, `delegate_email`, `drive_transfer_to_person_id`,
 * ...) are other fields with another meaning and are not read here.
 */
import { hasPermission, type HeliosPermission } from '@obilabs/core';
import { db } from '../database/connection.js';
import { checkTarget, type TargetDecision } from './account-guard.js';
import { mayHaveSession } from './session-gate.js';
import type { ActionType } from '../types/user-lifecycle.js';

/** The settings fields that name the person being offboarded. */
export const OFFBOARDING_TARGET_FIELDS = ['person_id', 'person_email', 'email'] as const;

/** `person_id` is null only when nobody was named. */
export type OffboardingTarget = TargetDecision & { person_id: string | null };

const refused = (decision: TargetDecision): OffboardingTarget => ({ ...decision, ok: false, person_id: null });

const isSettings = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The one person named by `personId` and by `settings` (each under the name
 * the caller knows it by, `config_overrides` say), as `actor` may act on them.
 * An empty field names nobody.
 */
export async function resolveOffboardingTarget(
  actor: string,
  personId: unknown,
  settings: Readonly<Record<string, unknown>>,
): Promise<OffboardingTarget> {
  const fields: Array<[string, unknown]> = [['person_id', personId]];
  for (const [name, values] of Object.entries(settings)) {
    if (!isSettings(values)) continue;
    for (const field of OFFBOARDING_TARGET_FIELDS) fields.push([`${name}.${field}`, values[field]]);
  }

  const people: Array<{ field: string; id: string | null }> = [];
  for (const [field, value] of fields) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') {
      return refused({ ok: false, status: 400, code: 'invalid_request', error: `${field} must be text.` });
    }
    if (value.trim() === '') continue;
    const decision = await checkTarget(actor, value, { removesAccess: true });
    if (!decision.ok) return refused(decision);
    people.push({ field, id: decision.personId });
  }

  const first = people[0];
  const other = people.find((p) => p.id !== first?.id);
  if (first && other) {
    return refused({
      ok: false, status: 400, code: 'target_mismatch',
      error: `${first.field} and ${other.field} name different people. Send one of them.`,
    });
  }
  return { ok: true, person_id: first?.id ?? null };
}

/** What the rule needs to know of a scheduled action. */
export interface ActionOnPerson {
  action_type: ActionType;
  person_id?: string | null;
  action_config?: unknown;
  config_overrides?: unknown;
}

/**
 * The target rule for a scheduled action on an existing person, as `actor`:
 * asked when the action is changed or approved, and when it runs. An
 * onboarding creates its person, so there is nobody to ask about.
 */
export async function checkActionTarget(actor: string, action: ActionOnPerson): Promise<TargetDecision> {
  if (!action.person_id || action.action_type === 'onboard') return { ok: true };
  if (action.action_type === 'offboard') {
    return resolveOffboardingTarget(actor, action.person_id, {
      config_overrides: action.config_overrides,
      action_config: action.action_config,
    });
  }
  const removesAccess = action.action_type === 'suspend' || action.action_type === 'delete';
  return checkTarget(actor, action.person_id, { removesAccess });
}

/**
 * What the person who scheduled an action must hold when it runs: the
 * permissions of the route that does the same at once.
 */
export const ACTION_PERMISSIONS: Readonly<Record<ActionType, readonly HeliosPermission[]>> = {
  onboard: ['lifecycle:write', 'people:write', 'passwords:write'],
  offboard: ['people:offboard'],
  suspend: ['accounts:write'],
  unsuspend: ['accounts:write'],
  delete: ['people:delete'],
  restore: ['people:delete'],
  manual: ['admin:full'],
};

/**
 * The first permission this action needs that `actor` does not hold, or null.
 * An account that may not sign in holds nothing. Read from the database now,
 * not from a session's kept answer: a scheduled action can run long after its
 * person signed in.
 */
export async function missingActionPermission(actor: string, actionType: ActionType): Promise<HeliosPermission | null> {
  const r = await db.query(
    `SELECT a.status AS account_status, p.deleted_at AS person_deleted_at, helios_account_permissions(a.id) AS permissions
       FROM accounts a JOIN people p ON p.id = a.person_id
      WHERE a.id = $1`,
    [actor],
  );
  const held: readonly string[] = mayHaveSession(r.rows[0]) ? r.rows[0].permissions ?? [] : [];
  return ACTION_PERMISSIONS[actionType].find((name) => !hasPermission(held, name)) ?? null;
}
