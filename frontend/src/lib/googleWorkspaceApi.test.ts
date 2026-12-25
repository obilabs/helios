import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../config/api';
import {
  bulkRevokeExternalShares,
  createRelayRule,
  enableGoogleWorkspace,
  googleModuleStatus,
  listCachedGoogleUsers,
  listGoogleBuildings,
  listGoogleCalendarResources,
  listGoogleGroupMembers,
  listGoogleGroups,
  listGoogleOrgUnits,
  listRelayRules,
  saveGoogleSignInClient,
  syncGoogleNow,
  testGoogleCredentials,
} from './googleWorkspaceApi';
import { loadOrgUnitRows, orgUnitChoices, syncOrgUnits } from './orgUnitList';

/**
 * The Google Workspace, Sign in with Google, relay and external-sharing
 * services against replies in core's shapes, as the backend serves them
 * (backend google-on-core.test.ts).
 */

type Reply = { status?: number; body?: unknown };

function stub(routes: Record<string, Reply | Reply[]>) {
  const calls: Array<{ call: string; body: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ call: `${method} ${url}`, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const entry = routes[`${method} ${url}`];
    const reply = Array.isArray(entry) ? entry.shift() : entry;
    if (!reply) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'No route.' } }), { status: 404 });
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }));
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

const GW = '/api/v1/google-workspace';

describe('Google Workspace', () => {
  it('reads the module status from `data`', async () => {
    stub({ [`GET ${GW}/module-status/org-1`]: { body: { data: { isEnabled: true, hasCredentials: true } } } });
    await expect(googleModuleStatus('org-1')).resolves.toEqual({ isEnabled: true, hasCredentials: true });
  });

  it('a refused credential test throws with the message written for people', async () => {
    stub({ [`POST ${GW}/test-credentials`]: { status: 400, body: { error: { code: 'invalid_request', message: 'Delegation is missing a scope.' } } } });
    const err = await testGoogleCredentials({ serviceAccount: {}, adminEmail: 'a@example.com', domain: 'example.com' }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toBe('Delegation is missing a scope.');
  });

  it('enable without stored credentials is a 400 the screen can tell apart', async () => {
    stub({ [`POST ${GW}/enable`]: { status: 400, body: { error: { code: 'not_configured', message: 'Run setup first.' } } } });
    const err = await enableGoogleWorkspace('org-1').catch((e) => e);
    expect(err.status).toBe(400);
    expect(err.code).toBe('not_configured');
  });

  it('a failed sync throws (502 sync_failed); a good one answers the stats', async () => {
    stub({
      [`POST ${GW}/sync-now`]: [
        { status: 502, body: { error: { code: 'sync_failed', message: 'invalid_grant' } } },
        { body: { data: { message: 'Sync completed successfully', stats: { total_users: 3 } } } },
      ],
    });
    const err = await syncGoogleNow('org-1').catch((e) => e);
    expect(err.code).toBe('sync_failed');
    await expect(syncGoogleNow('org-1')).resolves.toMatchObject({ stats: { total_users: 3 } });
  });

  it('a legacy `{ success: true }` body is not read as an answer', async () => {
    stub({ [`GET ${GW}/module-status/org-1`]: { body: { success: true } } });
    await expect(googleModuleStatus('org-1')).rejects.toBeInstanceOf(ApiError);
  });

  it('lists every organizational unit, following the cursor', async () => {
    const calls = stub({
      [`GET ${GW}/org-units/org-1?limit=500`]: { body: { data: [{ path: '/a' }], next_cursor: 'c2' } },
      [`GET ${GW}/org-units/org-1?limit=500&cursor=c2`]: { body: { data: [{ path: '/b' }], next_cursor: null } },
    });
    await expect(listGoogleOrgUnits('org-1')).resolves.toEqual([{ path: '/a' }, { path: '/b' }]);
    expect(calls).toHaveLength(2);
  });
});

// The Org Units page (pages/OrgUnits.tsx) and Add user's unit picker
// (pages/AddUser.tsx) read their units through lib/orgUnitList.
describe('Org Units page and Add user picker', () => {
  const page1 = { data: [{ orgUnitId: 'ou-1', name: 'Staff', orgUnitPath: '/Staff', parentOrgUnitPath: '/', userCount: 4 }], next_cursor: 'c2' };
  const page2 = { data: [{ id: 'ou-2', name: 'Sales', path: '/Staff/Sales', parentPath: '/Staff' }], next_cursor: null };

  it('the page shows every unit on every page, not an empty list', async () => {
    stub({
      [`GET ${GW}/org-units/org-1?limit=500`]: { body: page1 },
      [`GET ${GW}/org-units/org-1?limit=500&cursor=c2`]: { body: page2 },
    });
    const rows = await loadOrgUnitRows('org-1');
    expect(rows.map((r) => [r.id, r.path, r.parentPath, r.userCount])).toEqual([
      ['ou-1', '/Staff', '/', 4],
      ['ou-2', '/Staff/Sales', '/Staff', 0],
    ]);
  });

  it('a refused list throws its message (the page shows it) instead of showing no units', async () => {
    stub({ [`GET ${GW}/org-units/org-1?limit=500`]: { status: 400, body: { error: { code: 'google_refused', message: 'Not Authorized to access this resource/api' } } } });
    await expect(loadOrgUnitRows('org-1')).rejects.toMatchObject({ code: 'google_refused', message: 'Not Authorized to access this resource/api' });
  });

  it('a sync that worked (`{ data }`) resolves; one that failed throws', async () => {
    const calls = stub({
      [`POST ${GW}/sync-org-units`]: [
        { body: { data: { message: 'Synced 2 organizational units', count: 2 } } },
        { status: 409, body: { error: { code: 'not_configured', message: 'Google Workspace is not configured.' } } },
      ],
    });
    await expect(syncOrgUnits('org-1')).resolves.toMatchObject({ count: 2 });
    await expect(syncOrgUnits('org-1')).rejects.toMatchObject({ code: 'not_configured' });
    expect(calls[0]).toEqual({ call: `POST ${GW}/sync-org-units`, body: { organizationId: 'org-1' } });
  });

  it('the Add user picker offers every unit, past the first page, with the root first', async () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ id: `ou-${i}`, path: `/U${i}` }));
    stub({
      [`GET ${GW}/org-units/org-1?limit=500`]: { body: { data: many, next_cursor: 'c2' } },
      [`GET ${GW}/org-units/org-1?limit=500&cursor=c2`]: { body: { data: [{ id: 'ou-last', path: '/Last' }], next_cursor: null } },
    });
    const choices = await orgUnitChoices('org-1');
    expect(choices).toHaveLength(502);
    expect(choices[0]).toEqual({ id: 'root', path: '/' });
    expect(choices.at(-1)).toEqual({ id: 'ou-last', path: '/Last' });
  });
});

// The developer console's Google Workspace commands (pages/DeveloperConsole.tsx)
// read these lists; a bulk command acts on what they return, so they must
// walk every page.
describe('Developer console lists', () => {
  const two = (path: string, a: unknown[], b: unknown[]) => ({
    [`GET ${path}${path.includes('?') ? '&' : '?'}limit=500`]: { body: { data: a, next_cursor: 'p2' } },
    [`GET ${path}${path.includes('?') ? '&' : '?'}limit=500&cursor=p2`]: { body: { data: b, next_cursor: null } },
  });

  it('cached users: every page, so a filtered bulk command sees everyone', async () => {
    const first = Array.from({ length: 500 }, (_, i) => ({ email: `u${i}@corp.test` }));
    stub(two(`${GW}/cached-users/org-1`, first, [{ email: 'last@corp.test' }]));
    const users = await listCachedGoogleUsers<{ email: string }>('org-1');
    expect(users).toHaveLength(501);
    expect(users.at(-1)?.email).toBe('last@corp.test');
  });

  it('groups: every page', async () => {
    stub(two(`${GW}/groups/org-1`, [{ email: 'a@corp.test' }], [{ email: 'b@corp.test' }]));
    await expect(listGoogleGroups('org-1')).resolves.toEqual([{ email: 'a@corp.test' }, { email: 'b@corp.test' }]);
  });

  it('group members: every page, the group key in the path', async () => {
    const calls = stub(two(`${GW}/groups/team%40corp.test/members?organizationId=org-1`, [{ email: 'a@corp.test' }], [{ email: 'b@corp.test' }]));
    await expect(listGoogleGroupMembers('team@corp.test', 'org-1')).resolves.toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  it('buildings and calendar resources: every page, filters passed on', async () => {
    stub(two(`${GW}/resources/buildings/org-1`, [{ buildingId: 'b1' }], [{ buildingId: 'b2' }]));
    await expect(listGoogleBuildings('org-1')).resolves.toHaveLength(2);
    const calls = stub({
      [`GET ${GW}/resources/calendars/org-1?limit=500&buildingId=b1&resourceType=room`]: { body: { data: [{ resourceName: 'R1' }], next_cursor: 'p2' } },
      [`GET ${GW}/resources/calendars/org-1?limit=500&buildingId=b1&resourceType=room&cursor=p2`]: { body: { data: [{ resourceName: 'R2' }], next_cursor: null } },
    });
    await expect(listGoogleCalendarResources('org-1', { buildingId: 'b1', resourceType: 'room' })).resolves.toHaveLength(2);
    expect(calls).toHaveLength(2);
  });

  it('a refused list throws its message, not an empty result', async () => {
    stub({ [`GET ${GW}/groups/org-1?limit=500`]: { status: 502, body: { error: { code: 'upstream_error', message: 'Google did not answer.' } } } });
    await expect(listGoogleGroups('org-1')).rejects.toMatchObject({ message: 'Google did not answer.' });
  });

  it('module status for `gw domains`: a connected workspace reads as enabled', async () => {
    stub({ [`GET ${GW}/module-status/org-1`]: { body: { data: { isEnabled: true, configuration: { adminEmail: 'admin@corp.test' }, userCount: 3 } } } });
    await expect(googleModuleStatus<any>('org-1')).resolves.toMatchObject({ isEnabled: true, configuration: { adminEmail: 'admin@corp.test' } });
  });
});

describe('Sign in with Google', () => {
  it('a bad client file throws its reason', async () => {
    stub({ ['PUT /api/v1/settings/google-sign-in']: { status: 400, body: { error: { code: 'invalid_client_file', message: 'That file is not JSON.' } } } });
    const err = await saveGoogleSignInClient('{').catch((e) => e);
    expect(err.code).toBe('invalid_client_file');
    expect(err.message).toBe('That file is not JSON.');
  });
});

describe('API relay', () => {
  it('lists every rule, following the cursor', async () => {
    stub({
      ['GET /api/v1/organization/relay/rules?limit=500']: { body: { data: [{ id: 'r1' }], next_cursor: 'c2' } },
      ['GET /api/v1/organization/relay/rules?limit=500&cursor=c2']: { body: { data: [{ id: 'r2' }], next_cursor: null } },
    });
    await expect(listRelayRules()).resolves.toEqual([{ id: 'r1' }, { id: 'r2' }]);
  });

  it('a refused rule carries the fields it broke', async () => {
    stub({
      ['POST /api/v1/organization/relay/rules']: {
        status: 400,
        body: { error: { code: 'validation_failed', message: 'Validation failed', details: { fields: [{ field: 'effect', message: "Must be 'allow' or 'deny'" }] } } },
      },
    });
    const err = await createRelayRule({ effect: 'x' }).catch((e) => e);
    expect(err.details).toEqual({ fields: [{ field: 'effect', message: "Must be 'allow' or 'deny'" }] });
  });
});

describe('external sharing', () => {
  it('bulk revoke answers the counts even when some failed', async () => {
    stub({
      ['POST /api/v1/external-sharing/bulk-revoke']: {
        body: { data: { succeeded: false, success_count: 1, failure_count: 1, results: [{ file_id: 'f1', permission_id: 'p1', success: true }] } },
      },
    });
    await expect(bulkRevokeExternalShares([{ file_id: 'f1', permission_id: 'p1' }])).resolves.toMatchObject({ success_count: 1, failure_count: 1 });
  });
});
