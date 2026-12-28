import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../config/api';
import {
  addMicrosoftGroupMember,
  createMicrosoftGroup,
  licenseOverview,
  listLicenseUsers,
  listMicrosoftGroups,
  listMicrosoftUsers,
  listWorkspaces,
  microsoftGroup,
  microsoftStatus,
  migrationPlan,
  provisionMigration,
  removeMicrosoftGroupMember,
  saveMigrationPlan,
  startMicrosoftSync,
  testMicrosoftConnection,
} from './microsoftApi';

/**
 * The Microsoft 365, licence and workspace services against replies in
 * core's shapes, as the backend serves them (backend microsoft-on-core.test.ts).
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

const M = '/api/v1/microsoft';
const L = '/api/v1/organization/licenses';
const W = '/api/v1/organization/workspaces';

describe('Microsoft 365 connection', () => {
  it('reads the status from `data`', async () => {
    stub({ [`GET ${M}/status`]: { body: { data: { is_configured: true, is_active: true, stats: { users: 3, groups: 1, licenses: 0 } } } } });
    await expect(microsoftStatus()).resolves.toMatchObject({ is_configured: true, stats: { users: 3 } });
  });

  it('a refused connection test throws with the reason written for people', async () => {
    stub({ [`POST ${M}/test`]: { status: 400, body: { error: { code: 'connection_failed', message: 'Invalid client ID or secret' } } } });
    const err = await testMicrosoftConnection({ microsoft_tenant_id: 't', client_id: 'c', client_secret: 's' }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect([err.status, err.code, err.message]).toEqual([400, 'connection_failed', 'Invalid client ID or secret']);
  });

  it('a passed test answers the tenant details', async () => {
    stub({ [`POST ${M}/test`]: { body: { data: { message: 'ok', details: { display_name: 'Contoso' } } } } });
    await expect(testMicrosoftConnection({ microsoft_tenant_id: 't', client_id: 'c', client_secret: 's' })).resolves.toEqual({ message: 'ok', details: { display_name: 'Contoso' } });
  });

  it('a sync answers at once that it started', async () => {
    stub({ [`POST ${M}/sync`]: { body: { data: { started: true } } } });
    await expect(startMicrosoftSync()).resolves.toEqual({ started: true });
  });
});

describe("Helios's copy of the tenant", () => {
  it('users and groups follow next_cursor to the end, 500 a page', async () => {
    const calls = stub({
      [`GET ${M}/users?limit=500`]: { body: { data: [{ id: 'u1' }], next_cursor: 'c2' } },
      [`GET ${M}/users?limit=500&cursor=c2`]: { body: { data: [{ id: 'u2' }], next_cursor: null } },
      [`GET ${M}/groups?limit=500`]: { body: { data: [{ id: 'g1' }], next_cursor: null } },
    });
    await expect(listMicrosoftUsers()).resolves.toEqual([{ id: 'u1' }, { id: 'u2' }]);
    await expect(listMicrosoftGroups()).resolves.toEqual([{ id: 'g1' }]);
    expect(calls.map((c) => c.call)).toEqual([
      `GET ${M}/users?limit=500`, `GET ${M}/users?limit=500&cursor=c2`, `GET ${M}/groups?limit=500`,
    ]);
  });

  it('a list refusal throws rather than look empty', async () => {
    stub({ [`GET ${M}/groups?limit=500`]: { status: 403, body: { error: { code: 'forbidden', message: "The 'groups:read' permission is required." } } } });
    await expect(listMicrosoftGroups()).rejects.toMatchObject({ status: 403, code: 'forbidden' });
  });

  it('a group comes with its members', async () => {
    stub({ [`GET ${M}/groups/g1`]: { body: { data: { id: 'g1', display_name: 'Team', members: [{ id: 'u1' }] } } } });
    await expect(microsoftGroup('g1')).resolves.toMatchObject({ display_name: 'Team', members: [{ id: 'u1' }] });
  });

  it('a group kind Microsoft cannot manage throws with the reason', async () => {
    stub({ [`POST ${M}/groups`]: { status: 400, body: { error: { code: 'group_not_manageable', message: 'Dynamic-membership groups require Entra ID P1.' } } } });
    const err = await createMicrosoftGroup({ display_name: 'D', group_types: ['DynamicMembership'] }).catch((e) => e);
    expect([err.code, err.message]).toEqual(['group_not_manageable', 'Dynamic-membership groups require Entra ID P1.']);
  });

  it('member changes name the group and the user in the path, encoded', async () => {
    const calls = stub({
      [`POST ${M}/groups/g%2F1/members`]: { body: { data: { added: true } } },
      [`DELETE ${M}/groups/g%2F1/members/u%201`]: { body: { data: { removed: true } } },
    });
    await addMicrosoftGroupMember('g/1', 'u1');
    await removeMicrosoftGroupMember('g/1', 'u 1');
    expect(calls).toEqual([
      { call: `POST ${M}/groups/g%2F1/members`, body: { microsoft_account_id: 'u1' } },
      { call: `DELETE ${M}/groups/g%2F1/members/u%201`, body: undefined },
    ]);
  });
});

describe('Migration', () => {
  it('saves the plan it is given, as `plan`', async () => {
    const plan = { organization_id: 'org-1', generated_at: '2026-12-01T00:00:00Z', targets: [] };
    const calls = stub({ [`PUT ${M}/migration/plan`]: { body: { data: { plan, validation: { ok: true } } } } });
    await expect(saveMigrationPlan(plan)).resolves.toMatchObject({ plan });
    expect(calls[0].body).toEqual({ plan });
  });

  it('reads the plan and runs provisioning dry unless told to execute', async () => {
    const calls = stub({
      [`GET ${M}/migration/plan`]: { body: { data: { plan: { targets: [] }, validation: { ok: true } } } },
      [`POST ${M}/migration/provision`]: { body: { data: { dryRun: true } } },
      [`POST ${M}/migration/provision?execute=true`]: { body: { data: { dryRun: false } } },
    });
    await expect(migrationPlan()).resolves.toEqual({ plan: { targets: [] }, validation: { ok: true } });
    await expect(provisionMigration(false)).resolves.toEqual({ dryRun: true });
    await expect(provisionMigration(true)).resolves.toEqual({ dryRun: false });
    expect(calls.map((c) => c.call)).toContain(`POST ${M}/migration/provision?execute=true`);
  });
});

describe('Licences and workspaces', () => {
  it('the overview keeps its summary', async () => {
    stub({ [`GET ${L}`]: { body: { data: { licenses: [{ id: 'l1', source: 'microsoft_365' }], summary: { total: 1, google_workspace: 0, microsoft_365: 1 } } } } });
    await expect(licenseOverview()).resolves.toEqual({
      licenses: [{ id: 'l1', source: 'microsoft_365' }], summary: { total: 1, google_workspace: 0, microsoft_365: 1 },
    });
  });

  it('the holders of a Google licence are read page by page', async () => {
    stub({
      [`GET ${L}/Google-Apps/1010020025/users?limit=500`]: { body: { data: [{ email: 'a@example.com' }], next_cursor: 'n' } },
      [`GET ${L}/Google-Apps/1010020025/users?limit=500&cursor=n`]: { body: { data: [{ email: 'b@example.com' }], next_cursor: null } },
    });
    await expect(listLicenseUsers('Google-Apps', '1010020025')).resolves.toEqual([{ email: 'a@example.com' }, { email: 'b@example.com' }]);
  });

  it('workspaces are read page by page', async () => {
    stub({
      [`GET ${W}?limit=500`]: { body: { data: [{ id: 'w1' }], next_cursor: 'n' } },
      [`GET ${W}?limit=500&cursor=n`]: { body: { data: [{ id: 'w2' }], next_cursor: null } },
    });
    await expect(listWorkspaces()).resolves.toEqual([{ id: 'w1' }, { id: 'w2' }]);
  });

  it('a reply in the old shape is not mistaken for a list', async () => {
    stub({ [`GET ${W}?limit=500`]: { body: { success: true, data: { workspaces: [] } } } });
    await expect(listWorkspaces()).rejects.toMatchObject({ code: 'bad_reply' });
  });
});
