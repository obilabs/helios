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
 * `guardTarget` (middleware) or `checkTarget` (services, bulk rows). A
 * refusal answers core's error shape with the decision's code as
 * `error.code` (refuseTarget in lib/refusals.ts).
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import type { Queryable } from './person-store.js';
import { serverError } from './api-reply.js';
import { refuseSignedOut, refuseTarget } from './refusals.js';

/** What the rule needs to know of one person the target names. */
export interface TargetFacts {
  /** The person's id. */
  personId: string;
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

/**
 * An id as the database and Microsoft store it, from any way of writing it
 * they both read as the same one (capitals, braces, no hyphens). Null when
 * the text is not such an id.
 */
function storedId(text: string): string | null {
  const hex = text.replace(/[{}-]/g, '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-') : null;
}

/**
 * The target is found by person id, by the Helios address (person or
 * account), or by any address or id Helios knows for the person's Google
 * Workspace / Microsoft 365 account: the platform account's address and
 * external id, and the synced copy's primary address, aliases, user
 * principal name and proxy addresses (and its row id). An action that names
 * an outside address is held to the same rule as one that names the person.
 *
 * One identifier can name several people: an address may be one person's in
 * Helios and an alias of another's account. Every one of them is a row here,
 * the person it names most directly first (their id, then their Helios
 * address, then their outside account; a person who is there before one who
 * was deleted; then by id, so the order is always the same).
 *
 * The people named are collected first and only those are looked at, and the
 * administrators are found through their roles: the work, and what the planner
 * expects of it, grows in step with the organization
 * (target-rule-cost.db.test.ts).
 *
 * $1 the actor's account, $2 the identifier, $3 the same as a stored id when
 * it is one (storedId). Addresses and ids are compared without regard to case.
 */
export const FACTS_SQL = `
  WITH org AS (SELECT organization_id AS id FROM accounts WHERE id = $1),
  platform_match AS (
    SELECT pa.person_id, 1 AS rank
      FROM platform_accounts pa
     WHERE pa.organization_id = (SELECT id FROM org) AND pa.person_id IS NOT NULL
       AND (lower(pa.external_id) IN (lower($2), $3::text) OR lower(pa.email) = lower($2))
    UNION ALL
    SELECT pa.person_id, 2
      FROM gw_synced_users g
      JOIN platform_accounts pa ON pa.organization_id = g.organization_id
           AND pa.source = 'google_workspace' AND pa.external_id = g.google_id
     WHERE g.organization_id = (SELECT id FROM org) AND pa.person_id IS NOT NULL
       AND (g.id = $3::text::uuid OR lower(g.email) = lower($2)
            OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(
                 CASE WHEN jsonb_typeof(g.raw_data->'aliases') = 'array' THEN g.raw_data->'aliases' ELSE '[]'::jsonb END
                 || CASE WHEN jsonb_typeof(g.raw_data->'nonEditableAliases') = 'array' THEN g.raw_data->'nonEditableAliases' ELSE '[]'::jsonb END
               ) AS alias WHERE lower(alias) = lower($2)))
    UNION ALL
    SELECT pa.person_id, 2
      FROM ms_synced_users m
      JOIN platform_accounts pa ON pa.organization_id = m.organization_id
           AND pa.source = 'microsoft_365' AND lower(pa.external_id) = lower(m.ms_id)
     WHERE m.organization_id = (SELECT id FROM org) AND pa.person_id IS NOT NULL
       AND (m.id = $3::text::uuid OR lower(m.email) = lower($2) OR lower(m.upn) = lower($2)
            OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(
                 CASE WHEN jsonb_typeof(m.raw_data->'proxyAddresses') = 'array' THEN m.raw_data->'proxyAddresses' ELSE '[]'::jsonb END
               ) AS address WHERE lower(regexp_replace(address, '^smtp:', '', 'i')) = lower($2)))),
  named AS (
    SELECT p.id AS person_id, NULL::int AS rank FROM people p
     WHERE p.organization_id = (SELECT id FROM org) AND (p.id = $3::text::uuid OR lower(p.email) = lower($2))
    UNION ALL
    SELECT a.person_id, NULL FROM accounts a WHERE lower(a.email) = lower($2)
    UNION ALL
    SELECT person_id, rank FROM platform_match),
  target AS (
    SELECT p.id AS person_id, a.id AS account_id, p.deleted_at, n.rank,
           COALESCE(p.id = $3::text::uuid, false) AS by_id,
           COALESCE(lower(p.email) = lower($2) OR lower(a.email) = lower($2), false) AS by_address
      FROM (SELECT person_id, min(rank) AS rank FROM named GROUP BY person_id) n
      JOIN people p ON p.id = n.person_id AND p.organization_id = (SELECT id FROM org)
      LEFT JOIN accounts a ON a.person_id = p.id),
  live_admins AS (
    SELECT array_agg(a.id) AS ids, array_agg(a.id) FILTER (WHERE core_account_holds_owner(a.id)) AS owner_ids
      FROM accounts a JOIN people p ON p.id = a.person_id
     WHERE a.organization_id = (SELECT id FROM org)
       AND a.status = 'active' AND p.deleted_at IS NULL
       AND a.id IN (SELECT ar.account_id FROM roles r JOIN account_roles ar ON ar.role_id = r.id
                     WHERE r.organization_id = (SELECT id FROM org) AND core_role_is_administrative(r.id)))
  SELECT t.person_id,
         core_may_act_on_person($1, t.person_id) AS may_act,
         COALESCE(core_account_holds_owner(t.account_id), false) AS target_is_owner,
         COALESCE(core_account_holds_admin(t.account_id), false) AS target_is_admin,
         COALESCE((SELECT owner_ids FROM live_admins), '{}') <@ ARRAY[t.account_id] AS no_other_owner,
         COALESCE((SELECT ids FROM live_admins), '{}') <@ ARRAY[t.account_id] AS no_other_admin
    FROM target t
   ORDER BY t.by_id DESC, t.by_address DESC, t.rank NULLS LAST, t.deleted_at NULLS FIRST, t.person_id`;

/**
 * The facts about acting, as `actorAccountId`, on each person `target` names
 * (an id, or an address, of a person, an account or an outside account of the
 * organization). The most directly named comes first; empty when it names
 * nobody Helios knows.
 */
export async function targetFacts(actorAccountId: string, target: string, q: Queryable = db): Promise<TargetFacts[]> {
  const key = String(target ?? '').trim();
  if (!actorAccountId || !key) return [];
  const r = await q.query(FACTS_SQL, [actorAccountId, key, storedId(key)]);
  return r.rows.map((row: Record<string, unknown>) => {
    const isOwner = row.target_is_owner === true;
    const isAdmin = row.target_is_admin === true;
    return {
      personId: row.person_id as string,
      mayAct: row.may_act === true,
      targetIsOwner: isOwner,
      targetIsAdmin: isAdmin,
      targetIsLastOwner: isOwner && row.no_other_owner === true,
      targetIsLastAdmin: isAdmin && row.no_other_admin === true,
    };
  });
}

/** Said when the refusal is about someone other than the person named most directly. It does not say who. */
const SHARED_ADDRESS = 'This address also belongs to someone else, and this cannot be done to them. Name the person by their id.';

/**
 * The decision for these people (pure): allowed only when the action is
 * allowed on every one of them, else the strictest refusal any of them gives.
 */
export function decideTarget(people: TargetFacts[], options: TargetOptions = {}): TargetDecision {
  if (people.length === 0) return { ok: false, status: 404, error: 'User not found', code: 'not_found' };
  const reasons: Array<[(p: TargetFacts) => boolean, number, string, string]> = [
    [(p) => !p.mayAct && p.targetIsOwner, 403, 'owner_only', 'Only an owner can change an owner.'],
    [(p) => !p.mayAct && p.targetIsAdmin, 403, 'admin_only', 'Only an owner or admin can change an administrator.'],
    [(p) => !p.mayAct, 403, 'target_refused', 'You cannot change this person.'],
    [(p) => !!options.removesAccess && p.targetIsLastOwner, 409, 'last_owner', 'This is the last owner. Make someone else an owner first.'],
    [(p) => !!options.removesAccess && p.targetIsLastAdmin, 409, 'last_admin', 'This is the last administrator. Make someone else an administrator first.'],
  ];
  for (const [applies, status, code, error] of reasons) {
    if (people.some(applies)) return { ok: false, status, code, error: applies(people[0]) ? error : SHARED_ADDRESS };
  }
  return { ok: true };
}

/**
 * Facts and decision in one call, for services and bulk rows. `personId` is
 * the person `target` names most directly; the decision is about everyone it
 * names.
 */
export async function checkTarget(
  actorAccountId: string, target: string, options: TargetOptions = {}, q: Queryable = db,
): Promise<TargetDecision & { personId: string | null }> {
  const people = await targetFacts(actorAccountId, target, q);
  return { ...decideTarget(people, options), personId: people[0]?.personId ?? null };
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
 * or an email), read once, by Express: the value checked here is the value the
 * handler gets. Put it after requirePermission. A person not found answers
 * 404 here, before the handler runs. An id reaches the handler as it is
 * stored, however the caller wrote it, so the handler can compare it.
 */
export function guardTarget(param = 'userId', options: TargetOptions = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const actor = req.user?.userId;
    if (!actor) {
      refuseSignedOut(res);
      return;
    }
    const target = req.params[param] ?? '';
    const id = storedId(target.trim());
    if (id) req.params[param] = id;
    try {
      // The database takes no NUL character, so no stored name has one.
      const d = target.includes('\0') ? decideTarget([]) : await checkTarget(actor, target, options);
      if (!d.ok) {
        if (d.status !== 404) {
          logger.warn('Action on another account refused', { actor, code: d.code, path: req.path });
        }
        refuseTarget(res, d);
        return;
      }
      next();
    } catch (error) {
      logger.error('Could not check the target of an action', { error: (error as Error)?.message });
      serverError(res, 'Could not check access to this person.');
    }
  };
}

/**
 * The target rule for someone who may not be a person in Helios: a group
 * member, a mailbox, a synced Google Workspace / Microsoft 365 user. A target
 * Helios knows (person id, any address or id it holds for them, a synced
 * row's id) is held to the rule; one it does not know passes on the
 * permission alone.
 */
export async function checkKnownTarget(
  actorAccountId: string, target: string, options: TargetOptions = {}, q: Queryable = db,
): Promise<TargetDecision> {
  const d = await checkTarget(actorAccountId, target, options, q);
  return d.ok || d.status === 404 ? { ok: true } : d;
}

/**
 * Route middleware for checkKnownTarget: `targetsOf` reads the target(s) from
 * the request (a parameter or the body). Put it after requirePermission.
 */
export function guardKnownTarget(
  targetsOf: (req: Request) => unknown, options: TargetOptions = {},
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const actor = req.user?.userId;
    if (!actor) {
      refuseSignedOut(res);
      return;
    }
    const raw = targetsOf(req);
    const targets = (Array.isArray(raw) ? raw : [raw])
      .map((t) => (typeof t === 'string' || typeof t === 'number' ? String(t).trim() : ''))
      .filter(Boolean);
    try {
      for (const target of targets) {
        const d = await checkKnownTarget(actor, target, options);
        if (!d.ok) {
          logger.warn('Action on another account refused', { actor, code: d.code, path: req.path });
          refuseTarget(res, d);
          return;
        }
      }
      next();
    } catch (error) {
      logger.error('Could not check the target of an action', { error: (error as Error)?.message });
      serverError(res, 'Could not check access to this person.');
    }
  };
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
      WHERE organization_id = $1 AND source = $2 AND person_id IS NOT NULL
        AND lower(external_id) IN (lower($3), $4::text)`,
    [organizationId, source, String(externalId), storedId(String(externalId))],
  );
  const holders = new Set<string>(r.rows.map((row: { person_id: string }) => row.person_id));
  if (personId) holders.delete(personId);
  for (const holder of holders) {
    // The caller's own outside account stays the caller's: moving it to
    // someone else would move the caller's sign-in with it.
    if (holder === actorAccountId) {
      return { ok: false, status: 403, code: 'own_account', error: 'Your own linked account cannot be moved to someone else.' };
    }
    const d = await checkTarget(actorAccountId, holder, {}, q);
    if (!d.ok) return { ...d, status: d.status === 404 ? 409 : d.status };
  }
  return { ok: true };
}

/**
 * The account a proxied call is made for: the signed-in caller, or for an
 * API key the account that made the key (null when nobody did).
 */
export async function proxyActor(
  user: { userId?: string } | undefined, apiKeyId: string | undefined, q: Queryable = db,
): Promise<string | null> {
  if (!apiKeyId) return user?.userId ?? null;
  const r = await q.query('SELECT created_by FROM api_keys WHERE id = $1', [apiKeyId]);
  return (r.rows[0]?.created_by as string | null | undefined) ?? null;
}

/**
 * The target rule for the people a proxied call acts on. A person Helios does
 * not know is not protected here (a new or unsynced mailbox). A call made
 * with an API key that no account made is held to the rule as nobody: it may
 * act on no person Helios knows.
 */
export async function checkProxyTargets(
  actor: string | null, organizationId: string | undefined, targets: Array<string | null | undefined>, q: Queryable = db,
): Promise<TargetDecision> {
  for (const raw of targets) {
    const target = String(raw ?? '').trim();
    if (!target) continue;
    if (!actor) {
      if (await knownPerson(organizationId, target, q)) {
        return { ok: false, status: 403, code: 'target_refused', error: 'This API key cannot act on this person.' };
      }
      continue;
    }
    const d = await checkTarget(actor, target, {}, q);
    if (!d.ok && d.status !== 404) return d;
  }
  return { ok: true };
}

/** True when `target` names a person of the organization (same lookup as the rule). */
async function knownPerson(organizationId: string | undefined, target: string, q: Queryable): Promise<boolean> {
  if (!organizationId) return false;
  const anyAccount = await q.query('SELECT id FROM accounts WHERE organization_id = $1 LIMIT 1', [organizationId]);
  const actor = anyAccount.rows[0]?.id as string | undefined;
  if (!actor) return false;
  return (await targetFacts(actor, target, q)).length > 0;
}
