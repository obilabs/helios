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
import type { PlatformSource, Queryable } from './person-store.js';
import { serverError } from './api-reply.js';
import { refuseSignedOut, refuseTarget } from './refusals.js';
import { storedId } from './stored-id.js';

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

/** The accounts that count as the organization's owners and administrators: always one row. */
const LIVE_ADMINS = `
    SELECT array_agg(a.id) AS ids, array_agg(a.id) FILTER (WHERE core_account_holds_owner(a.id)) AS owner_ids
      FROM accounts a JOIN people p ON p.id = a.person_id
     WHERE a.organization_id = (SELECT organization_id FROM accounts WHERE id = $1)
       AND a.status = 'active' AND p.deleted_at IS NULL
       AND a.id IN (SELECT ar.account_id FROM roles r JOIN account_roles ar ON ar.role_id = r.id
                     WHERE r.organization_id = (SELECT organization_id FROM accounts WHERE id = $1) AND core_role_is_administrative(r.id))`;

/** What core says of the person and account of a row `t`. */
const CORE_FACTS = `
         core_may_act_on_person($1, t.person_id) AS may_act,
         COALESCE(core_account_holds_owner(t.account_id), false) AS target_is_owner,
         COALESCE(core_account_holds_admin(t.account_id), false) AS target_is_admin`;

/** Whether the account of a row `t` is the only one left (`live_admins`). */
const LAST_ONE_FACTS = `
         COALESCE(live_admins.owner_ids, '{}') <@ ARRAY[t.account_id] AS no_other_owner,
         COALESCE(live_admins.ids, '{}') <@ ARRAY[t.account_id] AS no_other_admin`;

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
  live_admins AS MATERIALIZED (${LIVE_ADMINS})
  SELECT t.person_id, ${CORE_FACTS}, ${LAST_ONE_FACTS}
    FROM target t CROSS JOIN live_admins
   ORDER BY t.by_id DESC, t.by_address DESC, t.rank NULLS LAST, t.deleted_at NULLS FIRST, t.person_id`;

/**
 * FACTS_SQL for many identifiers at once: the same people in the same order
 * for each (target-rule-many.db.test.ts holds the two to that). Every name
 * Helios holds is read once and matched with all of them together, so a whole
 * directory costs a few single questions; for one identifier FACTS_SQL is the
 * cheaper form. What core says depends on the roles an account holds, not on
 * whose it is, so core is asked once for each set of roles (and status) found,
 * about one of the people who have it.
 *
 * $1 the actor's account, $2 the identifiers, $3 the same as stored ids where
 * they are one. A row carries the place of its identifier in $2 (`ord`).
 */
const FACTS_OF_MANY_SQL = `
  WITH org AS (SELECT organization_id AS id FROM accounts WHERE id = $1),
  asked AS (
    SELECT lower(name) AS name, id::uuid AS id, ord
      FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS t (name, id, ord)),
  asked_keys AS (
    SELECT ord, 'name ' || name AS key FROM asked WHERE name IS NOT NULL
    UNION ALL SELECT ord, 'id ' || id FROM asked WHERE id IS NOT NULL),
  held AS (
    SELECT p.id AS person_id, NULL::int AS rank, ARRAY['id ' || p.id, 'name ' || lower(p.email)] AS keys
      FROM people p WHERE p.organization_id = (SELECT id FROM org)
    UNION ALL
    SELECT a.person_id, NULL, ARRAY['name ' || lower(a.email)]
      FROM accounts a WHERE a.organization_id = (SELECT id FROM org)
    UNION ALL
    SELECT pa.person_id, 1, ARRAY['id ' || lower(pa.external_id), 'name ' || lower(pa.external_id), 'name ' || lower(pa.email)]
      FROM platform_accounts pa WHERE pa.organization_id = (SELECT id FROM org) AND pa.person_id IS NOT NULL
    UNION ALL
    SELECT pa.person_id, 2, ARRAY['id ' || g.id, 'name ' || lower(g.email)] || ARRAY(
             SELECT 'name ' || lower(alias) FROM jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(g.raw_data->'aliases') = 'array' THEN g.raw_data->'aliases' ELSE '[]'::jsonb END
               || CASE WHEN jsonb_typeof(g.raw_data->'nonEditableAliases') = 'array' THEN g.raw_data->'nonEditableAliases' ELSE '[]'::jsonb END
             ) AS alias)
      FROM gw_synced_users g
      JOIN platform_accounts pa ON pa.organization_id = g.organization_id
           AND pa.source = 'google_workspace' AND pa.external_id = g.google_id
     WHERE g.organization_id = (SELECT id FROM org) AND pa.person_id IS NOT NULL
    UNION ALL
    SELECT pa.person_id, 2, ARRAY['id ' || m.id, 'name ' || lower(m.email), 'name ' || lower(m.upn)] || ARRAY(
             SELECT 'name ' || lower(regexp_replace(address, '^smtp:', '', 'i')) FROM jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(m.raw_data->'proxyAddresses') = 'array' THEN m.raw_data->'proxyAddresses' ELSE '[]'::jsonb END
             ) AS address)
      FROM ms_synced_users m
      JOIN platform_accounts pa ON pa.organization_id = m.organization_id
           AND pa.source = 'microsoft_365' AND lower(pa.external_id) = lower(m.ms_id)
     WHERE m.organization_id = (SELECT id FROM org) AND pa.person_id IS NOT NULL),
  holders AS MATERIALIZED (
    SELECT key, array_agg(person_id) AS person_ids, array_agg(rank) AS ranks
      FROM held CROSS JOIN LATERAL unnest(keys) AS key GROUP BY key),
  named AS MATERIALIZED (
    SELECT k.ord, n.person_id, min(n.rank) AS rank
      FROM asked_keys k JOIN holders h ON h.key = k.key
     CROSS JOIN LATERAL unnest(h.person_ids, h.ranks) AS n (person_id, rank)
     GROUP BY k.ord, n.person_id),
  target AS MATERIALIZED (
    SELECT p.id AS person_id, p.deleted_at, lower(p.email) AS email, a.id AS account_id, lower(a.email) AS account_email,
           COALESCE(a.status, '') AS status,
           ARRAY(SELECT ar.role_id FROM account_roles ar WHERE ar.account_id = a.id ORDER BY ar.role_id) AS roles
      FROM (SELECT DISTINCT person_id FROM named) n
      JOIN people p ON p.id = n.person_id AND p.organization_id = (SELECT id FROM org)
      LEFT JOIN accounts a ON a.person_id = p.id),
  live_admins AS MATERIALIZED (${LIVE_ADMINS}),
  core_facts AS MATERIALIZED (
    SELECT t.roles, t.status, ${CORE_FACTS}
      FROM (SELECT DISTINCT ON (roles, status) * FROM target ORDER BY roles, status, person_id) t)
  SELECT k.ord::int AS ord, t.person_id, c.may_act, c.target_is_owner, c.target_is_admin, ${LAST_ONE_FACTS}
    FROM named n
    JOIN asked k ON k.ord = n.ord
    JOIN target t ON t.person_id = n.person_id
    JOIN core_facts c ON c.roles = t.roles AND c.status = t.status
   CROSS JOIN live_admins
   ORDER BY k.ord, COALESCE(t.person_id = k.id, false) DESC,
            COALESCE(t.email = k.name OR t.account_email = k.name, false) DESC,
            n.rank NULLS LAST, t.deleted_at NULLS FIRST, t.person_id`;

const factsFrom = (row: Record<string, unknown>): TargetFacts => {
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
};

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
  return r.rows.map(factsFrom);
}

/** targetFacts for each of `targets`, in their order, in one query. */
export async function targetFactsOfEach(actorAccountId: string, targets: string[], q: Queryable = db): Promise<TargetFacts[][]> {
  const keys = targets.map((target) => String(target ?? '').trim());
  const people = keys.map((): TargetFacts[] => []);
  if (!actorAccountId || !keys.some(Boolean)) return people;
  const r = await q.query(FACTS_OF_MANY_SQL, [actorAccountId, keys.map((key) => key || null), keys.map(storedId)]);
  for (const row of r.rows) people[row.ord - 1]!.push(factsFrom(row));
  return people;
}

/** Each person once, at the place they are first named. */
function eachOnce(named: TargetFacts[]): TargetFacts[] {
  const people = new Map<string, TargetFacts>();
  for (const facts of named) if (!people.has(facts.personId)) people.set(facts.personId, facts);
  return [...people.values()];
}

/**
 * Everyone these names belong to, each once: for an outside account, whose id
 * and every address can each name someone. The person named first is first.
 */
export async function peopleNamed(actorAccountId: string, names: Iterable<string>, q: Queryable = db): Promise<TargetFacts[]> {
  const named: TargetFacts[] = [];
  for (const name of new Set(names)) named.push(...await targetFacts(actorAccountId, name, q));
  return eachOnce(named);
}

/** peopleNamed for the names of each of many outside accounts, in one query. */
export async function peopleNamedByEach(actorAccountId: string, accounts: string[][], q: Queryable = db): Promise<TargetFacts[][]> {
  const named = await targetFactsOfEach(actorAccountId, accounts.flat(), q);
  let from = 0;
  return accounts.map((names) => eachOnce(named.slice(from, from += names.length).flat()));
}

/** Who a refused change is for, by the refusal's code: a sentence to put after it. */
export const askedOf = (code: string | undefined): string =>
  (code === 'admin_only' ? 'An owner or administrator can do this.' : 'An owner can do this.');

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

/** From this many names on, one query about all of them costs less than one each. */
const FEW_NAMES = 5;

/**
 * The target rule for the people a proxied call acts on. A person Helios does
 * not know is not protected here (a new or unsynced mailbox). A call made
 * with an API key that no account made is held to the rule as nobody: it may
 * act on no person Helios knows.
 */
export async function checkProxyTargets(
  actor: string | null, organizationId: string | undefined, targets: Array<string | null | undefined>,
  options: TargetOptions = {}, q: Queryable = db,
): Promise<TargetDecision> {
  const names = targets.map((raw) => String(raw ?? '').trim()).filter(Boolean);
  const asks = names.length > 0 ? actor ?? await anyAccount(organizationId, q) : null;
  if (!asks) return { ok: true };
  // A few names are asked about one by one, a long list in one query: each is cheaper for its own.
  const together = names.length > FEW_NAMES ? await targetFactsOfEach(asks, names, q) : null;
  for (const [i, name] of names.entries()) {
    const people = together ? together[i]! : await targetFacts(asks, name, q);
    if (people.length === 0) continue;
    if (!actor) return { ok: false, status: 403, code: 'target_refused', error: 'This API key cannot act on this person.' };
    const d = decideTarget(people, options);
    if (!d.ok) return d;
  }
  return { ok: true };
}

/**
 * The synced accounts that have one of the names are found first, and only
 * those are matched with the linked ones: the work grows in step with the
 * organization, whatever the planner knows of it.
 */
export const LINKED_SQL = `
  WITH held AS MATERIALIZED (
    SELECT id, names FROM (
      SELECT lower(google_id) AS id, ARRAY[lower(email)] || ARRAY(SELECT lower(alias) FROM jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(raw_data->'aliases') = 'array' THEN raw_data->'aliases' ELSE '[]'::jsonb END
               || CASE WHEN jsonb_typeof(raw_data->'nonEditableAliases') = 'array' THEN raw_data->'nonEditableAliases' ELSE '[]'::jsonb END
             ) AS alias) AS names
        FROM gw_synced_users WHERE $2 = 'google_workspace' AND organization_id = $1 OFFSET 0) AS google
     WHERE names && $3
    UNION ALL
    SELECT lower(ms_id), ARRAY[lower(upn)] FROM ms_synced_users
     WHERE $2 = 'microsoft_365' AND organization_id = $1 AND lower(upn) = ANY ($3)),
  linked AS MATERIALIZED (
    SELECT lower(external_id) AS id, CASE WHEN source = 'google_workspace' THEN lower(email) END AS address
      FROM platform_accounts
     WHERE organization_id = $1 AND source = $2 AND person_id IS NOT NULL AND platform_state <> 'deleted'
       AND (lower(external_id) = ANY ($3) OR (source = 'google_workspace' AND lower(email) = ANY ($3))
            OR lower(external_id) = ANY (ARRAY(SELECT id FROM held))))
  SELECT named.name, array_agg(DISTINCT named.id) AS ids
    FROM (SELECT id, id AS name FROM linked
          UNION ALL SELECT id, address FROM linked
          UNION ALL SELECT id, unnest(held.names) FROM held JOIN linked USING (id)) AS named
   WHERE named.name = ANY ($3)
   GROUP BY named.name`;

/**
 * Which of `keys`, as the vendor would read them, are accounts Helios has
 * linked to a person: for Google an id or any address, for Microsoft an id or
 * sign-in name (Graph finds an account by no other). The answer has the key in
 * lower case, and the ids of the accounts it names. An account on record as
 * deleted does not count: its address may be someone else's now.
 */
export async function linkedAccounts(
  organizationId: string | undefined, source: PlatformSource, keys: string[], q: Queryable = db,
): Promise<Map<string, string[]>> {
  if (!organizationId || keys.length === 0) return new Map();
  const r = await q.query(
    LINKED_SQL,
    [organizationId, source, keys.map((key) => key.toLowerCase())],
  );
  return new Map(r.rows.map((row: { name: string; ids: string[] }) => [row.name, row.ids]));
}

/** Whether the account that acts is an owner's. False for nobody's (an API key no account made). */
export async function holdsOwner(actorAccountId: string | null, q: Queryable = db): Promise<boolean> {
  if (!actorAccountId) return false;
  return (await q.query('SELECT core_account_holds_owner($1) AS is_owner', [actorAccountId])).rows[0]?.is_owner === true;
}

/** An account of the organization, to ask on behalf of nobody in particular. */
async function anyAccount(organizationId: string | undefined, q: Queryable): Promise<string | null> {
  if (!organizationId) return null;
  const r = await q.query('SELECT id FROM accounts WHERE organization_id = $1 LIMIT 1', [organizationId]);
  return (r.rows[0]?.id as string | undefined) ?? null;
}
