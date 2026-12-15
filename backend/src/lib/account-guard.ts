/**
 * The target rule: who may act on someone else's person, account or outside
 * (Google Workspace / Microsoft 365) account, whatever permission the actor
 * holds. The one place Helios decides it.
 *
 *   - Only an owner acts on an owner.
 *   - Only an owner or admin (core's built-in roles) acts on an
 *     administrator: an account holding owner, admin or any role with
 *     admin:full.
 *   - Only an owner acts on the emergency account (core's recovery role).
 *   - Nobody takes access away from the organization's last active owner,
 *     nor from its last active administrator (owners count as
 *     administrators).
 *
 * The first three are core's core_may_act_on_person / core_may_act_on_account
 * (sql/core/012, 015), asked here so a refusal reads the same everywhere. A
 * person without a Helios account is protected by nothing here: the
 * permission check alone decides.
 *
 * A route checks its permission first (requirePermission), then calls
 * `guardTarget` (middleware) or `checkTarget` (services, bulk rows).
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import type { Queryable } from './person-store.js';

export interface TargetFacts {
  /** The target person exists in the actor's organization. */
  found: boolean;
  /** The target person's id. */
  personId: string | null;
  /** core_may_act_on_person(actor, person). */
  mayAct: boolean;
  /** The target's account holds the built-in owner role. */
  targetIsOwner: boolean;
  /** The target's account is an administrator (owner, admin or admin:full). */
  targetIsAdmin: boolean;
  /** No other active, not deleted account holds owner. */
  targetIsLastOwner: boolean;
  /** No other active, not deleted account is an administrator. */
  targetIsLastAdmin: boolean;
}

export interface TargetOptions {
  /**
   * The action takes the target's access away (suspend, block, delete,
   * offboard, demote): refused for the last owner and the last admin.
   */
  removesAccess?: boolean;
}

export interface TargetDecision {
  ok: boolean;
  /** Set when refused: 404, 403 or 409. */
  status?: number;
  error?: string;
  code?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FACTS_SQL = `
  WITH target AS (
    SELECT p.id AS person_id, p.organization_id, a.id AS account_id
      FROM people p
      LEFT JOIN accounts a ON a.person_id = p.id
     WHERE p.organization_id = (SELECT organization_id FROM accounts WHERE id = $1)
       AND (p.id::text = $2 OR lower(p.email) = lower($2) OR lower(a.email) = lower($2))
     ORDER BY (p.id::text = $2) DESC, p.deleted_at NULLS FIRST
     LIMIT 1),
  live_admins AS (
    SELECT a.id, core_account_holds_owner(a.id) AS owner
      FROM accounts a JOIN people p ON p.id = a.person_id
     WHERE a.organization_id = (SELECT organization_id FROM target)
       AND a.status = 'active' AND p.deleted_at IS NULL
       AND core_account_holds_admin(a.id))
  SELECT t.person_id,
         core_may_act_on_person($1, t.person_id) AS may_act,
         COALESCE(core_account_holds_owner(t.account_id), false) AS target_is_owner,
         COALESCE(core_account_holds_admin(t.account_id), false) AS target_is_admin,
         NOT EXISTS (SELECT 1 FROM live_admins l WHERE l.owner AND l.id IS DISTINCT FROM t.account_id) AS no_other_owner,
         NOT EXISTS (SELECT 1 FROM live_admins l WHERE l.id IS DISTINCT FROM t.account_id) AS no_other_admin
    FROM target t`;

/**
 * The facts about acting on `target` (a person id, or an email of the
 * organization's person or account) as `actorAccountId`.
 */
export async function targetFacts(actorAccountId: string, target: string, q: Queryable = db): Promise<TargetFacts> {
  const key = String(target ?? '').trim();
  if (!actorAccountId || !key) {
    return { found: false, personId: null, mayAct: false, targetIsOwner: false, targetIsAdmin: false, targetIsLastOwner: false, targetIsLastAdmin: false };
  }
  const r = await q.query(FACTS_SQL, [actorAccountId, key]);
  const row = r.rows[0];
  if (!row) {
    return { found: false, personId: null, mayAct: false, targetIsOwner: false, targetIsAdmin: false, targetIsLastOwner: false, targetIsLastAdmin: false };
  }
  const isOwner = row.target_is_owner === true;
  const isAdmin = row.target_is_admin === true;
  return {
    found: true,
    personId: row.person_id,
    mayAct: row.may_act === true,
    targetIsOwner: isOwner,
    targetIsAdmin: isAdmin,
    targetIsLastOwner: isOwner && row.no_other_owner === true,
    targetIsLastAdmin: isAdmin && row.no_other_admin === true,
  };
}

/** The decision for these facts (pure). */
export function decideTarget(facts: TargetFacts, options: TargetOptions = {}): TargetDecision {
  if (!facts.found) return { ok: false, status: 404, error: 'User not found', code: 'not_found' };
  if (!facts.mayAct) {
    if (facts.targetIsOwner) {
      return { ok: false, status: 403, code: 'owner_only', error: 'Only an owner can change an owner.' };
    }
    if (facts.targetIsAdmin) {
      return { ok: false, status: 403, code: 'admin_only', error: 'Only an owner or admin can change an administrator.' };
    }
    return { ok: false, status: 403, code: 'target_refused', error: 'You cannot change this person.' };
  }
  if (options.removesAccess && facts.targetIsLastOwner) {
    return { ok: false, status: 409, code: 'last_owner', error: 'This is the last owner. Make someone else an owner first.' };
  }
  if (options.removesAccess && facts.targetIsLastAdmin) {
    return { ok: false, status: 409, code: 'last_admin', error: 'This is the last administrator. Make someone else an administrator first.' };
  }
  return { ok: true };
}

/** Facts and decision in one call, for services and bulk rows. */
export async function checkTarget(
  actorAccountId: string, target: string, options: TargetOptions = {}, q: Queryable = db,
): Promise<TargetDecision & { personId: string | null }> {
  const facts = await targetFacts(actorAccountId, target, q);
  return { ...decideTarget(facts, options), personId: facts.personId };
}

/** Thrown by `assertTarget`; routes turn it into its status. */
export class TargetRefusedError extends Error {
  constructor(public readonly decision: TargetDecision) {
    super(decision.error ?? 'Refused');
    this.name = 'TargetRefusedError';
  }
}

/** checkTarget that throws TargetRefusedError on a refusal. */
export async function assertTarget(
  actorAccountId: string, target: string, options: TargetOptions = {}, q: Queryable = db,
): Promise<string> {
  const d = await checkTarget(actorAccountId, target, options, q);
  if (!d.ok) throw new TargetRefusedError(d);
  return d.personId as string;
}

/**
 * Route middleware: the target is the route parameter `param` (a person id
 * or an email). Put it after requirePermission. A person not found answers
 * 404 here, before the handler runs.
 */
export function guardTarget(param = 'userId', options: TargetOptions = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const actor = req.user?.userId;
    if (!actor) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const raw = req.params[param];
    const target = raw ? decodeURIComponent(String(raw)) : '';
    try {
      const d = await checkTarget(actor, target, options);
      if (!d.ok) {
        if (d.status !== 404) {
          logger.warn('Action on another account refused', { actor, code: d.code, path: req.path });
        }
        res.status(d.status ?? 403).json({ success: false, code: d.code, error: d.error });
        return;
      }
      next();
    } catch (error) {
      logger.error('Could not check the target of an action', { error: (error as Error)?.message });
      res.status(500).json({ success: false, error: 'Could not check access to this person' });
    }
  };
}

/** True when `value` reads as a person id (not an email). */
export function isPersonId(value: string): boolean {
  return UUID.test(value);
}

/**
 * Linking an outside account (Google Workspace, Microsoft 365) that today
 * belongs to another person moves it, and with it that person's sign-in
 * through it. The target rule applies to that other person too. Answers ok
 * when the outside account is new, unlinked, or already this person's.
 */
export async function checkPlatformRelink(
  actorAccountId: string, organizationId: string, source: 'google_workspace' | 'microsoft_365',
  externalId: string, personId: string | null, q: Queryable = db,
): Promise<TargetDecision> {
  const r = await q.query(
    `SELECT person_id FROM platform_accounts
      WHERE organization_id = $1 AND source = $2 AND external_id = $3`,
    [organizationId, source, String(externalId)],
  );
  const holder = r.rows[0]?.person_id as string | null | undefined;
  if (!holder || holder === personId) return { ok: true };
  const d = await checkTarget(actorAccountId, holder, {}, q);
  return d.ok ? { ok: true } : { ...d, status: d.status === 404 ? 409 : d.status };
}
