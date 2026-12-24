import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCoreReply, type CoreEndpoint } from '@obilabs/core';
import { listGroupNames, loadGroup, loadGroupMembers, loadGroupRules, loadGroups } from './groupLists';
import { apiKeysService } from '../services/api-keys.service';

/**
 * The screens that read groups and API keys, against replies in
 * @obilabs/core's shapes. Every item and list reply below is first checked with
 * core's parseCoreReply, so the fixtures are the shapes the backend serves
 * (backend core-shapes-groups-keys.test.ts).
 */

type Reply = { status?: number; body?: unknown };
type Route = { endpoint?: CoreEndpoint; reply: Reply };

/** Stubs fetch by URL (then by path); records the URLs and methods asked for. */
function stubRoutes(routes: Record<string, Route | Route[]>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    const entry = routes[`${method} ${url}`] ?? routes[url] ?? routes[url.split('?')[0]];
    const route = Array.isArray(entry) ? entry.shift() : entry;
    if (!route) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'No route.' } }), { status: 404 });
    if (route.endpoint) parseCoreReply(route.endpoint, route.reply.body);
    return new Response(route.reply.body === undefined ? null : JSON.stringify(route.reply.body), { status: route.reply.status ?? 200 });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const T = '2026-12-01T10:00:00.000Z';
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const GROUPS = '/api/v1/organization/groups';
const KEYS = '/api/v1/organization/api-keys';

const group = (n: number, source: string | null = null) => ({
  id: ID(n), name: `Group ${n}`, description: null, email: n === 1 ? 'g1@example.test' : null,
  membership_type: 'assigned', rule_logic: 'and', refresh_interval_minutes: null, last_evaluated_at: null,
  is_system: false, builtin_key: null, external_source: source, external_id: null, member_count: n,
  created_at: T, updated_at: T,
});

const member = (n: number, source = 'assigned') => ({
  id: ID(100 + n), group_id: ID(1), person_id: ID(200 + n), person_name: `Ann Lee${n}`,
  person_type: 'staff', membership_source: source, rule_matched_at: null, created_at: T,
});

const rule = (n: number) => ({
  id: ID(300 + n), group_id: ID(1), field: 'department', operator: 'equals', value: n === 1 ? 'Sales' : null,
  sort_order: n, created_at: T, updated_at: T,
});

const key = (n: number, extra: Record<string, unknown> = {}) => ({
  id: ID(400 + n), name: `Key ${n}`, description: null, key_type: 'service', account_id: null,
  key_prefix: `hk_${n}`, scopes: ['people:read'], allowed_ips: null, rate_limit_per_minute: null,
  expires_at: null, last_used_at: null, last_used_ip: null, pairing_window_expires_at: null, paired_at: null,
  created_at: T, updated_at: T, created_by: null, revoked_at: null, revoked_by: null, revoked_reason: null,
  ...extra,
});

describe('groups', () => {
  it('reads every page of groups and joins Helios fields by id', async () => {
    const calls = stubRoutes({
      [`${GROUPS}?limit=500`]: { endpoint: 'groups.list', reply: { body: { data: [group(1, 'google_workspace')], next_cursor: 'o:1' } } },
      [`${GROUPS}?limit=500&cursor=o%3A1`]: { endpoint: 'groups.list', reply: { body: { data: [group(2)], next_cursor: null } } },
      [`${GROUPS}/details`]: { reply: { body: { data: [
        { id: ID(1), group_type: 'google_workspace', external_url: null, is_public: false, allow_external_members: true, metadata: {}, synced_at: T, created_by: null },
      ] } } },
    });
    const rows = await loadGroups();
    expect(calls).toContain(`GET ${GROUPS}?limit=500&cursor=o%3A1`);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: ID(1), platform: 'google_workspace', group_type: 'google_workspace', allow_external_members: true, member_count: 1 });
    expect(rows[1]).toMatchObject({ id: ID(2), platform: 'manual', group_type: 'helios', synced_at: null });
  });

  it('gives pickers id, name and address from every page', async () => {
    stubRoutes({
      [`${GROUPS}?limit=500`]: { endpoint: 'groups.list', reply: { body: { data: [group(1)], next_cursor: 'o:1' } } },
      [`${GROUPS}?limit=500&cursor=o%3A1`]: { endpoint: 'groups.list', reply: { body: { data: [group(2)], next_cursor: null } } },
    });
    expect(await listGroupNames()).toEqual([
      { id: ID(1), name: 'Group 1', email: 'g1@example.test', external_source: null },
      { id: ID(2), name: 'Group 2', email: null, external_source: null },
    ]);
  });

  it('reads one group and its members, joining each member address and role', async () => {
    stubRoutes({
      [`${GROUPS}/${ID(1)}`]: { endpoint: 'groups.get', reply: { body: { data: group(1) } } },
      [`${GROUPS}/details`]: { reply: { body: { data: [] } } },
      [`${GROUPS}/${ID(1)}/members?limit=500`]: { endpoint: 'groups.members.list', reply: { body: { data: [member(1), member(2, 'synced')], next_cursor: null } } },
      [`${GROUPS}/${ID(1)}/members/details`]: { reply: { body: { data: [
        { person_id: ID(202), email: 'b@example.test', role: 'owner' },
      ] } } },
    });
    expect(await loadGroup(ID(1))).toMatchObject({ id: ID(1), platform: 'manual', group_type: 'helios' });
    const members = await loadGroupMembers(ID(1));
    expect(members[0]).toMatchObject({ user_id: ID(201), first_name: 'Ann', last_name: 'Lee1', email: '', role: 'member', membership_source: 'assigned' });
    expect(members[1]).toMatchObject({ user_id: ID(202), email: 'b@example.test', role: 'owner', membership_source: 'synced', joined_at: T });
  });

  it('reads every page of a group rules', async () => {
    stubRoutes({
      [`${GROUPS}/${ID(1)}/rules?limit=500`]: { endpoint: 'groups.rules.list', reply: { body: { data: [rule(1)], next_cursor: 'o:1' } } },
      [`${GROUPS}/${ID(1)}/rules?limit=500&cursor=o%3A1`]: { endpoint: 'groups.rules.list', reply: { body: { data: [rule(2)], next_cursor: null } } },
    });
    const rules = await loadGroupRules(ID(1));
    expect(rules.map((r) => r.value)).toEqual(['Sales', null]);
  });

  it('surfaces a core error message', async () => {
    stubRoutes({
      [`${GROUPS}/${ID(9)}`]: { reply: { status: 404, body: { error: { code: 'not_found', message: 'Group not found' } } } },
      [`${GROUPS}/details`]: { reply: { body: { data: [] } } },
    });
    await expect(loadGroup(ID(9))).rejects.toThrow('Group not found');
  });
});

describe('API keys', () => {
  it('lists every page of keys with Helios fields, keeping filters', async () => {
    const calls = stubRoutes({
      [`${KEYS}?limit=500&status=active`]: { endpoint: 'api_keys.list', reply: { body: { data: [key(1)], next_cursor: 'o:1' } } },
      [`${KEYS}?limit=500&status=active&cursor=o%3A1`]: { endpoint: 'api_keys.list', reply: { body: { data: [key(2, { key_type: 'vendor' })], next_cursor: null } } },
      [`${KEYS}/details`]: { reply: { body: { data: [
        { id: ID(401), status: 'expiring_soon', outdated_permissions: ['users:read'], outdated_configuration: ['service_config.systemName'], relay_patterns: ['GET:google/*'], vendor_config: null, service_config: { system_name: 'HR' } }, // vocabulary-allow: the retired name, quoted to refuse it
      ] } } },
    });
    const keys = await apiKeysService.listApiKeys({ status: 'active' });
    expect(calls).toContain(`GET ${KEYS}?limit=500&status=active&cursor=o%3A1`);
    expect(keys[0]).toMatchObject({
      id: ID(401), type: 'service', keyPrefix: 'hk_1', status: 'expiring_soon',
      permissions: ['people:read', 'GET:google/*'], outdatedPermissions: ['users:read'], outdatedConfiguration: ['service_config.systemName'], serviceConfig: { system_name: 'HR' }, // vocabulary-allow: the retired name, quoted to refuse it
    });
    expect(keys[1]).toMatchObject({ id: ID(402), type: 'vendor', status: 'active', outdatedPermissions: [], outdatedConfiguration: [] });
  });

  it('filters by key_type', async () => {
    const calls = stubRoutes({
      [`${KEYS}?limit=500&key_type=vendor`]: { endpoint: 'api_keys.list', reply: { body: { data: [key(2, { key_type: 'vendor' })], next_cursor: null } } },
      [`${KEYS}/details`]: { reply: { body: { data: [] } } },
    });
    expect((await apiKeysService.listApiKeys({ key_type: 'vendor' })).map((k) => k.type)).toEqual(['vendor']);
    expect(calls).toContain(`GET ${KEYS}?limit=500&key_type=vendor`);
  });

  it('creates a key and returns the full key shown once', async () => {
    stubRoutes({
      [`POST ${KEYS}`]: { endpoint: 'api_keys.create', reply: { status: 201, body: { data: { ...key(3), key: 'hk_3_secret' } } } },
    });
    const created = await apiKeysService.createApiKey({ name: 'Key 3', key_type: 'service', scopes: ['people:read'] });
    expect(created).toMatchObject({ key: 'hk_3_secret', id: ID(403), name: 'Key 3', type: 'service', keyPrefix: 'hk_3', expiresAt: null });
  });

  it('renews a key for a number of days', async () => {
    let sent: unknown;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ data: { ...key(4), key: 'hk_4_secret' } }), { status: 201 });
    }));
    await expect(apiKeysService.renewApiKey(ID(403), 90)).resolves.toMatchObject({ key: 'hk_4_secret' });
    expect(sent).toEqual({ expires_in_days: 90 });
  });

  it('refuses a name that is not a permission with the reply message', async () => {
    stubRoutes({
      [`POST ${KEYS}`]: { reply: { status: 400, body: { error: { code: 'invalid_scope', message: 'Unknown permission: users:read' } } } }, // vocabulary-allow: the retired name, quoted to refuse it
    });
    await expect(apiKeysService.createApiKey({ name: 'x', key_type: 'service', scopes: ['users:read'] })) // vocabulary-allow: the retired name, quoted to refuse it
      .rejects.toThrow('Unknown permission: users:read'); // vocabulary-allow: the retired name, quoted to refuse it
  });

  it('revokes a key (core revoke replies with the revoked item)', async () => {
    const calls = stubRoutes({
      [`DELETE ${KEYS}/${ID(401)}`]: { endpoint: 'api_keys.revoke', reply: { body: { data: key(1, { revoked_at: T }) } } },
    });
    await apiKeysService.revokeApiKey(ID(401));
    expect(calls).toEqual([`DELETE ${KEYS}/${ID(401)}`]);
  });
});
