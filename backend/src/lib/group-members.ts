/**
 * Group membership. Groups are @obilabs/core `groups`, `group_members` and
 * `group_rules`; Helios's own fields are in `helios_group_details`,
 * `helios_group_member_roles` and `helios_group_rule_options`.
 *
 * Every add and remove goes through the database functions in init.sql
 * (helios_add_group_member / helios_remove_group_member), which write the
 * audit row in the same statement: a removal deletes the row and the audit
 * row (group_member.remove) holds it. Sync (helios_sync_group_members), rule
 * evaluation (helios_evaluate_group) and group deletion (helios_delete_group)
 * call the same two functions. The routes, the bulk rows, the Google and
 * Microsoft 365 syncs and the Google proxy call this module.
 * src/__tests__/group-members-static.test.ts fails if anything else deletes
 * members.
 *
 * Members:
 *   assigned  added by hand to a Helios group
 *   dynamic   matched by the group's rules
 *   synced    copied from Google Workspace or Microsoft 365. A change made in
 *             Helios to such a group is made there first and recorded as
 *             synced; a sync adds and removes synced members only.
 */
import type { Request } from 'express';
import { auditRequestId } from './audited-change.js';
import { auditActorOf, accountActorId } from './audit-actor.js';
import { db } from '../database/connection.js';

export type MembershipSource = 'assigned' | 'dynamic' | 'synced';
export type GroupMemberRole = 'owner' | 'manager' | 'member';
export type ExternalSource = 'google_workspace' | 'microsoft_365';

/** Who made the change and how, for the audit row. */
export interface GroupChangeContext {
  requestId?: string;
  actorIp?: string;
  actorUserAgent?: string;
  /**
   * Core's actor type: 'account' for a session (the account is the function's
   * actor argument), 'system' for a sync or schedule, 'api_key' or 'provider'
   * for a key (actorId is the key).
   */
  actorType?: 'account' | 'system' | 'api_key' | 'provider';
  /** The key, for an api_key or provider actor. */
  actorId?: string;
  /** A provider's reported person. */
  actorEmail?: string;
  category?: 'admin' | 'sync';
  reason?: string;
}

function contextJson(ctx: GroupChangeContext = {}): string {
  const out: Record<string, string> = {};
  if (ctx.requestId) out['request_id'] = ctx.requestId;
  if (ctx.actorIp) out['actor_ip'] = ctx.actorIp;
  if (ctx.actorUserAgent) out['actor_user_agent'] = ctx.actorUserAgent;
  if (ctx.actorType) out['actor_type'] = ctx.actorType;
  if (ctx.actorId) out['actor_id'] = ctx.actorId;
  if (ctx.actorEmail) out['actor_email'] = ctx.actorEmail;
  if (ctx.category) out['category'] = ctx.category;
  if (ctx.reason) out['reason'] = ctx.reason;
  return JSON.stringify(out);
}

/** The audit context of a request: its id, the caller's address and browser. */
export function requestContext(req: Request): GroupChangeContext {
  return {
    requestId: auditRequestId(req),
    actorIp: req.ip || undefined,
    actorUserAgent: req.get?.('User-Agent') || undefined,
    ...(() => {
      const actor = auditActorOf(req);
      return actor.actorType === 'account'
        ? { actorType: 'account' as const, actorEmail: actor.actorEmail }
        : { actorType: actor.actorType, actorId: actor.actorId, actorEmail: actor.actorEmail };
    })(),
  };
}

/** The actor's account id (a session), or null: a key is never an account. */
export function requestActor(req: Request): string | null {
  return accountActorId(req);
}

/** Add a person to a group. True when a membership was made. */
export async function addGroupMember(params: {
  groupId: string;
  personId: string;
  actorId: string | null;
  source?: MembershipSource;
  role?: GroupMemberRole | null;
  context?: GroupChangeContext;
}): Promise<boolean> {
  const r = await db.query(
    'SELECT helios_add_group_member($1, $2, $3, $4, $5, $6::jsonb) AS changed',
    [params.groupId, params.personId, params.actorId, params.source ?? 'assigned', params.role ?? null,
     contextJson(params.context)],
  );
  return r.rows[0]?.changed === true;
}

/** Remove a person from a group. True when there was a membership to remove. */
export async function removeGroupMember(params: {
  groupId: string;
  personId: string;
  actorId: string | null;
  context?: GroupChangeContext;
}): Promise<boolean> {
  const r = await db.query(
    'SELECT helios_remove_group_member($1, $2, $3, $4::jsonb) AS changed',
    [params.groupId, params.personId, params.actorId, contextJson(params.context)],
  );
  return r.rows[0]?.changed === true;
}

export interface MembershipCounts { added: number; removed: number; unchanged: number }

/**
 * Make a synced group's synced members exactly `members`. Members added by
 * hand or by a rule are never touched.
 */
export async function syncGroupMembers(params: {
  groupId: string;
  members: Array<{ personId: string; role?: GroupMemberRole | null }>;
  actorId?: string | null;
  context?: GroupChangeContext;
}): Promise<MembershipCounts> {
  const members = params.members.map((m) => ({ person_id: m.personId, role: m.role ?? null }));
  const r = await db.query(
    'SELECT added, removed, unchanged FROM helios_sync_group_members($1, $2::jsonb, $3, $4::jsonb)',
    [params.groupId, JSON.stringify(members), params.actorId ?? null,
     contextJson({ actorType: 'system', category: 'sync', ...params.context })],
  );
  return r.rows[0] as MembershipCounts;
}

/** Apply a dynamic group's rules. */
export async function evaluateGroup(params: {
  groupId: string;
  actorId: string | null;
  context?: GroupChangeContext;
}): Promise<MembershipCounts> {
  const r = await db.query(
    'SELECT added, removed, unchanged FROM helios_evaluate_group($1, $2, $3::jsonb)',
    [params.groupId, params.actorId, contextJson(params.context)],
  );
  return r.rows[0] as MembershipCounts;
}

/** Delete a group: each member removed (and audited), then the group. */
export async function deleteGroup(params: {
  groupId: string;
  actorId: string | null;
  context?: GroupChangeContext;
}): Promise<boolean> {
  const r = await db.query(
    'SELECT helios_delete_group($1, $2, $3::jsonb) AS deleted',
    [params.groupId, params.actorId, contextJson(params.context)],
  );
  return r.rows[0]?.deleted === true;
}

/**
 * Create or update a group copied from Google Workspace or Microsoft 365,
 * keyed on its source and id. Returns the Helios id.
 */
export async function upsertExternalGroup(params: {
  organizationId: string;
  source: ExternalSource;
  externalId: string;
  name?: string | null;
  email?: string | null;
  description?: string | null;
  groupType?: string;
  externalUrl?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<string> {
  const details: Record<string, unknown> = {};
  if (params.groupType) details['group_type'] = params.groupType;
  if (params.externalUrl) details['external_url'] = params.externalUrl;
  if (params.metadata) details['metadata'] = params.metadata;
  const r = await db.query(
    'SELECT helios_upsert_external_group($1, $2, $3, $4, $5, $6, $7::jsonb) AS id',
    [params.organizationId, params.source, params.externalId, params.name ?? null, params.email ?? null,
     params.description ?? null, JSON.stringify(details)],
  );
  return r.rows[0].id as string;
}

/** A Google member role ('OWNER', 'MANAGER', 'MEMBER') as Helios stores it. */
export function googleMemberRole(role: unknown): GroupMemberRole {
  const r = String(role || '').toUpperCase();
  return r === 'OWNER' ? 'owner' : r === 'MANAGER' ? 'manager' : 'member';
}

/**
 * The current people (address -> person id) for `emails`: a person's own
 * address, or the address of their Google Workspace or Microsoft 365 account.
 */
export async function peopleByEmail(organizationId: string, emails: string[]): Promise<Map<string, string>> {
  const lower = [...new Set(emails.filter(Boolean).map((e) => e.toLowerCase()))];
  const out = new Map<string, string>();
  if (lower.length === 0) return out;
  const r = await db.query(
    `SELECT lower(p.email) AS email, p.id FROM people p
      WHERE p.organization_id = $1 AND p.deleted_at IS NULL AND lower(p.email) = ANY($2::text[])
     UNION ALL
     SELECT lower(pa.email), pa.person_id FROM platform_accounts pa JOIN people p ON p.id = pa.person_id
      WHERE pa.organization_id = $1 AND p.deleted_at IS NULL AND lower(pa.email) = ANY($2::text[])`,
    [organizationId, lower],
  );
  for (const row of r.rows) if (!out.has(row.email)) out.set(row.email, row.id);
  return out;
}

/** The current people linked to Microsoft 365 accounts (Microsoft id -> person id). */
export const peopleByMicrosoftId = (organizationId: string, ids: string[]) => peopleByAccountId(organizationId, 'microsoft_365', ids);

/** The current people linked to Google Workspace accounts (Google id -> person id). */
export const peopleByGoogleId = (organizationId: string, ids: string[]) => peopleByAccountId(organizationId, 'google_workspace', ids);

async function peopleByAccountId(organizationId: string, source: 'google_workspace' | 'microsoft_365', accountIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ids = [...new Set(accountIds.filter(Boolean))];
  if (ids.length === 0) return out;
  const r = await db.query(
    `SELECT pa.external_id, pa.person_id FROM platform_accounts pa JOIN people p ON p.id = pa.person_id
      WHERE pa.organization_id = $1 AND pa.source = $3 AND p.deleted_at IS NULL
        AND pa.external_id = ANY($2::text[])`,
    [organizationId, ids, source],
  );
  for (const row of r.rows) out.set(row.external_id, row.person_id);
  return out;
}

/**
 * True when a provider group (by its provider id or address) is a Helios
 * system group (mail forwarding), whose members only Helios changes.
 */
export async function isSystemProviderGroup(
  organizationId: string | undefined, source: 'google_workspace' | 'microsoft_365', key: string,
): Promise<boolean> {
  if (!organizationId || !key) return false;
  const r = await db.query(
    `SELECT 1 FROM groups
      WHERE organization_id = $1 AND external_source = $2 AND is_system
        AND (external_id = $3 OR lower(email) = lower($3)) LIMIT 1`,
    [organizationId, source, key]
  );
  return r.rows.length > 0;
}

/** The group a proxied change acts on, read from its path, or null. */
export function proxiedGroupKey(provider: 'google' | 'microsoft', method: string, path: string): string | null {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return null;
  const clean = path.split('?')[0].replace(/^\/+/, '');
  const m = provider === 'google'
    ? clean.match(/^admin\/directory\/v1\/groups\/([^/]+)/)
    : clean.match(/^(?:v1\.0|beta)\/groups\/([^/]+)/);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}
