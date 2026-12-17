import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../config/api';
import {
  bulkRevokeExternalShares,
  createRelayRule,
  enableGoogleWorkspace,
  googleModuleStatus,
  listGoogleOrgUnits,
  listRelayRules,
  saveGoogleSignInClient,
  syncGoogleNow,
  testGoogleCredentials,
} from './googleWorkspaceApi';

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
        body: { data: { succeeded: false, successCount: 1, failureCount: 1, results: [{ fileId: 'f1', permissionId: 'p1', success: true }] } },
      },
    });
    await expect(bulkRevokeExternalShares([{ fileId: 'f1', permissionId: 'p1' }])).resolves.toMatchObject({ successCount: 1, failureCount: 1 });
  });
});
