/**
 * The Google Workspace, Microsoft 365, module and licence routes take and send
 * snake_case fields only: each field a screen sends reaches the service or the
 * column, a request under an old name is refused with 400 and the new name
 * (after the permission and target checks, before validation), and the replies
 * have exactly the names listed here.
 *
 * The real routers run; the services and the database answer from here. What
 * the services themselves make of Google's and Microsoft's answers is in
 * platform-vendor-names.test.ts. The old names are written out on purpose: the
 * test must not take them from the list it checks.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

type Row = Record<string, any>;
const ORG = 'org-1';
const AT = '2026-12-01T00:00:00.000Z';
const MODULE_ID = '11111111-1111-4111-8111-111111111111';
const fn = () => jest.fn<(...a: any[]) => any>();
const mocks = (...names: string[]): Record<string, any> => Object.fromEntries(names.map((n) => [n, fn()]));

const gws = mocks('storeServiceAccountCredentials', 'getDomainWideDelegationInfo', 'testConnection', 'testConnectionWithCredentials', 'testConnectionWithDelegation',
  'getOrgUnits', 'syncOrgUnits', 'getGroups', 'syncGroups', 'getGroupMembers', 'addGroupMember', 'removeGroupMember', 'createGroup', 'recordCreatedGroup', 'updateGroup',
  'markModuleEnabled', 'getSetupStatus', 'createUser', 'listBuildings', 'listCalendarResources', 'getLicenseUsers', 'fetchDataMigrationActivity');
const sched = mocks('scheduleFromSettings', 'startTokenSync', 'manualSync', 'pullLoginActivity', 'getOrganizationStats', 'getCachedUsers');
const ms = mocks('testConnection', 'storeCredentials', 'initialize', 'createGroup', 'updateGroup', 'addGroupMember', 'removeGroupMember', 'assignLicense', 'removeLicense');
const msSync = mocks('getSyncStatus', 'syncAll');
const fullSync = fn();
const disconnectPlatform = fn();
const upsertPlatformAccount = fn();

const sent: Array<{ sql: string; params: any[] }> = [];
let rows: Array<[string, Row[]]> = [];
const query = async (text: string, params: any[] = []) => {
  const sql = text.replace(/\s+/g, ' ').trim();
  sent.push({ sql, params });
  const found = rows.find(([part]) => sql.includes(part))?.[1] ?? [];
  return { rows: found, rowCount: found.length || 1 };
};
const writes = () => sent.filter((s) => /^(INSERT|UPDATE|DELETE)/.test(s.sql));

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction: (work: () => Promise<unknown>) => work() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
let permissions = ['admin:full'];
const session = (req: any, _res: any, next: any) => { req.user = { userId: 'u1', email: 'ada@example.test', organizationId: ORG, permissions }; next(); };
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));
/** The target every request is refused for, when a test sets one. */
let refusedTarget: string | null = null;
jest.unstable_mockModule('../lib/account-guard.js', () => ({
  ...targetRuleAllowsAll,
  guardKnownTarget: (pick: (req: any) => unknown) => (req: any, res: any, next: any) =>
    (refusedTarget !== null && pick(req) === refusedTarget ? res.status(403).json({ error: { code: 'target_refused', message: 'No' } }) : next()),
}));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws }));
jest.unstable_mockModule('../services/google-workspace-sync.service.js', () => ({ googleWorkspaceSyncService: { performFullSync: fullSync } }));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({ syncScheduler: sched }));
jest.unstable_mockModule('../services/microsoft-graph.service.js', () => ({ microsoftGraphService: ms }));
jest.unstable_mockModule('../services/microsoft-sync.service.js', () => ({ microsoftSyncService: msSync }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => undefined) }, AuditActions: new Proxy({}, { get: (_t, k) => String(k) }),
}));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackGroupChange: jest.fn(async () => undefined) } }));
jest.unstable_mockModule('../services/google-scope-grants.service.js', () => ({ googleScopeGrants: { load: async (): Promise<unknown> => null, check: async (): Promise<unknown> => null } }));
jest.unstable_mockModule('../lib/audited-change.js', () => ({ AUDIT_REFUSAL: 'x', beginAudit: async () => ({ done: async (): Promise<void> => undefined }) }));
jest.unstable_mockModule('../lib/group-members.js', () => ({
  addGroupMember: async () => true, removeGroupMember: async () => true, deleteGroup: async () => true, googleMemberRole: () => 'member',
  peopleByEmail: async () => new Map(), peopleByMicrosoftId: async () => new Map(), requestActor: () => 'u1', requestContext: () => ({}),
}));
jest.unstable_mockModule('../lib/person-store.js', () => ({ upsertPlatformAccount }));
jest.unstable_mockModule('../lib/directory-link.js', () => ({
  disconnectPlatform, GOOGLE_DISCONNECTED: 'x', MICROSOFT_DISCONNECTED: 'x', linkDirectoryAccount: async (): Promise<void> => undefined,
}));
const decodeKey = fn();
jest.unstable_mockModule('../services/gw-credentials.js', () => ({ decodeServiceAccountKey: decodeKey, encodeServiceAccountKey: () => 'stored' }));

const { default: googleRoutes } = await import('../routes/google-workspace.routes.js');
const { default: microsoftRoutes } = await import('../routes/microsoft.routes.js');
const { default: moduleRoutes } = await import('../routes/modules.routes.js');
const { default: licenseRoutes } = await import('../routes/licenses.routes.js');
const app = express();
app.use(express.json());
app.use('/google', googleRoutes);
app.use('/microsoft', microsoftRoutes);
app.use('/modules', moduleRoutes);
app.use('/licenses', session, licenseRoutes);

const send = async (verb: string, path: string, body?: Row) => {
  const call = (request(app) as any)[verb](path);
  return (body === undefined ? call : call.send(body)) as Promise<request.Response>;
};

// Built at run time, so no fixture looks like a stored key.
const KEY = Object.fromEntries(['type', 'project_id', 'private_key_id', 'private_key', 'client_id', 'auth_uri', 'token_uri'].map((f) => [f, `made-${f}`]));
const ACCOUNT_KEY: Row = { ...KEY, client_email: 'helios@example.test' };
const MS_USER = {
  id: 'u1', ms_id: 'm1', upn: 'guest_partner.test#EXT#@corp.test', display_name: 'Pat', assigned_licenses: [{ sku_id: 'sku-1', disabled_plans: [] as string[] }],
  raw_data: { id: 'm1', displayName: 'Pat', userType: 'Guest', creationType: 'Invitation', externalUserState: 'Accepted', assignedLicenses: [] as unknown[] }, // vocabulary-allow: Graph's own record
};
const MS_GROUP = { id: 'g1', ms_id: 'mg1', display_name: 'Team' };
const LICENSE = { id: 'l1', name: 'Business Basic', service_plans: [{ service_plan_id: 'p1', service_plan_name: 'EXCHANGE_S_STANDARD', provisioning_status: 'Success', applies_to: 'User' }] };

beforeEach(() => {
  permissions = ['admin:full'];
  refusedTarget = null;
  sent.length = 0;
  for (const f of [...Object.values(gws), ...Object.values(sched), ...Object.values(ms), ...Object.values(msSync), fullSync, disconnectPlatform, upsertPlatformAccount, decodeKey]) f.mockReset();
  for (const name of ['storeServiceAccountCredentials', 'testConnectionWithCredentials', 'addGroupMember', 'removeGroupMember', 'updateGroup']) gws[name].mockResolvedValue({ success: true, message: 'done' });
  gws.testConnection.mockResolvedValue({ success: true, message: 'ok' });
  gws.testConnectionWithDelegation.mockResolvedValue({ success: true, details: { domain: 'corp.test' } });
  gws.getSetupStatus.mockResolvedValue({ isConfigured: true });
  gws.createGroup.mockResolvedValue({ success: true, data: { group: { id: 'gg1' } } });
  gws.recordCreatedGroup.mockResolvedValue('hg1');
  gws.createUser.mockResolvedValue({ success: true, userId: 'gu1' });
  gws.getOrgUnits.mockResolvedValue({ success: true, data: { org_units: [{ path: '/' }] } });
  gws.getGroups.mockResolvedValue({ success: true, data: { groups: [] } });
  gws.syncGroups.mockResolvedValue({ success: true, message: 'm', count: 1 });
  gws.syncOrgUnits.mockResolvedValue({ success: true, message: 'm', count: 1 });
  gws.getGroupMembers.mockResolvedValue({ success: true, data: { members: [] } });
  gws.listBuildings.mockResolvedValue({ success: true, buildings: [] });
  gws.listCalendarResources.mockResolvedValue({ success: true, resources: [] });
  gws.getLicenseUsers.mockResolvedValue({ success: true, users: [{ email: 'pat@corp.test' }] });
  gws.fetchDataMigrationActivity.mockResolvedValue({ by_user: [] });
  gws.getDomainWideDelegationInfo.mockReturnValue({ features: [] });
  for (const name of ['scheduleFromSettings', 'startTokenSync', 'pullLoginActivity']) sched[name].mockResolvedValue(undefined);
  sched.manualSync.mockResolvedValue({ success: true, message: 'm', stats: {} });
  sched.getCachedUsers.mockResolvedValue([]);
  ms.testConnection.mockResolvedValue({ success: true, message: 'ok', details: { display_name: 'Corp' } });
  ms.storeCredentials.mockResolvedValue({ success: true });
  ms.initialize.mockResolvedValue(true);
  ms.createGroup.mockResolvedValue({
    id: 'mg9', displayName: 'Made', description: 'About', mail: 'made@corp.test', mailNickname: 'made', mailEnabled: false, securityEnabled: true, groupTypes: ['Unified'], createdDateTime: AT,
  });
  msSync.syncAll.mockResolvedValue({ success: true });
  fullSync.mockResolvedValue({ success: true, platform_accounts_created: 1 });
  disconnectPlatform.mockResolvedValue({ accountsRemoved: 5, peopleDeleted: 2 });
  decodeKey.mockReturnValue({ project_id: 'proj-1', client_email: 'helios@example.test', private_key: 'made-key' });
  rows = [
    ['SELECT id FROM organizations', [{ id: ORG }]],
    ['FROM modules m LEFT JOIN', [{ id: MODULE_ID, slug: 'google_workspace', name: 'Google', is_available: true, is_enabled: false, config: { domain: 'corp.test' }, enabled_at: AT }]],
    ["slug = 'google_workspace'", [{ id: MODULE_ID, is_enabled: true, is_configured: true, config: null, last_sync_at: AT, sync_status: 'completed', updated_at: AT }]],
    ['FROM organization_modules', [{ is_enabled: true, is_configured: true, config: null, last_sync_at: AT, sync_status: 'completed', updated_at: AT }]],
    ['COUNT(*) as count FROM gw_synced_users', [{ count: '7' }]],
    ['FROM person_directory', [{ id: '40000000-0000-4000-8000-000000000001' }]],
    ["FROM modules WHERE slug", [{ id: MODULE_ID }]],
    ['FROM gw_credentials', [{ service_account_key: 'stored', admin_email: 'admin@corp.test', domain: 'corp.test', is_valid: true }]],
    ['FROM groups', [{ id: 'hg1', name: 'Team', email: 'team@corp.test', is_system: false }]],
    ['FROM ms_synced_users', [MS_USER]],
    ['FROM ms_synced_groups', [MS_GROUP]],
    ['FROM platform_licenses', [LICENSE]],
  ];
});

// Whatever a route asks of a service or the database, it asks for the signed-in organization, with every value it names.
afterEach(() => {
  const { getDomainWideDelegationInfo: _a, testConnectionWithCredentials: _b, testConnectionWithDelegation: _c, ...scoped } = gws;
  for (const [name, f] of [...Object.entries({ ...scoped, ...sched, ...msSync }), ['performFullSync', fullSync], ['disconnectPlatform', disconnectPlatform]] as Array<[string, any]>) {
    for (const call of f.mock.calls) expect([name, call[0]]).toEqual([name, ORG]);
  }
  for (const { sql, params } of sent) expect([sql, params.includes(undefined)]).toEqual([sql, false]);
});

const SETUP = { organization_id: ORG, organization_name: 'Corp', domain: 'corp.test', admin_email: 'admin@corp.test', credentials: ACCOUNT_KEY };
const PERSON = { person_id: '40000000-0000-4000-8000-000000000001', email: 'pat@corp.test', first_name: 'Pat', last_name: 'Lee', job_title_name: 'Analyst', department: 'Sales', org_unit_path: '/Sales' };

describe('Google Workspace: what is sent reaches the service', () => {
  it('POST /setup', async () => {
    const res = await send('post', '/google/setup', SETUP);
    expect([res.status, res.body.data]).toEqual([200, { message: 'done', delegation_info: { features: [] }, sync_triggered: true }]);
    expect(gws.storeServiceAccountCredentials).toHaveBeenCalledWith(ORG, 'corp.test', expect.objectContaining({ client_email: 'helios@example.test' }), 'admin@corp.test');
  });

  it('POST /setup and /test-credentials without the admin address name admin_email', async () => {
    const fields = async (path: string, body: Row) => (await send('post', path, body)).body.error.details.fields.map((f: Row) => f.field);
    expect(await fields('/google/setup', { ...SETUP, admin_email: undefined })).toEqual(['admin_email']);
    expect(await fields('/google/setup', { ...SETUP, organization_name: '' })).toEqual(['organization_name']);
    expect(await fields('/google/test-credentials', { domain: 'corp.test' })).toEqual(
      expect.arrayContaining(['service_account', 'service_account.client_email', 'service_account.private_key', 'admin_email']));
    expect(await fields('/google/test-connection', { domain: 'corp.test', admin_email: 'nobody' })).toEqual(['admin_email']);
  });

  it('POST /test-credentials and /test-connection', async () => {
    expect((await send('post', '/google/test-credentials', { service_account: ACCOUNT_KEY, domain: 'corp.test', admin_email: 'admin@corp.test' })).status).toBe(200);
    expect(gws.testConnectionWithCredentials).toHaveBeenCalledWith(ACCOUNT_KEY, 'corp.test', 'admin@corp.test');
    const res = await send('post', '/google/test-connection', { domain: 'corp.test', admin_email: 'admin@elsewhere.test' });
    expect([res.status, res.body.error.code]).toEqual([403, 'impersonation_refused']);
  });

  it('POST /users: the person, the names and the organizational unit; the reply names the same', async () => {
    const res = await send('post', '/google/users', PERSON);
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ google_workspace_id: 'gu1', email: 'pat@corp.test', first_name: 'Pat', last_name: 'Lee', linked_to_person: true });
    expect(gws.createUser).toHaveBeenCalledWith(ORG, expect.objectContaining({ email: 'pat@corp.test', firstName: 'Pat', lastName: 'Lee', orgUnitPath: '/Sales' }));
    expect(upsertPlatformAccount.mock.calls[0].some((a: any) => a?.person_id === PERSON.person_id)).toBe(true);
  });

  it('groups: create answers the group with helios_group_id; members are asked for by organization_id', async () => {
    expect((await send('post', '/google/groups', { email: 'new@corp.test', name: 'New' })).body.data).toEqual({ group: { id: 'gg1', helios_group_id: 'hg1' } });
    expect((await send('get', `/google/groups/gg1/members?organization_id=${ORG}`)).status).toBe(200);
    expect(gws.getGroupMembers).toHaveBeenCalledWith(ORG, 'gg1');
    expect((await send('delete', `/google/groups/gg1/members/pat@corp.test?organization_id=${ORG}`)).status).toBe(200);
    expect(gws.removeGroupMember).toHaveBeenCalledWith(ORG, 'gg1', 'pat@corp.test');
    expect((await send('post', '/google/groups/gg1/members', { email: 'pat@corp.test', role: 'MANAGER' })).status).toBe(200);
    expect(gws.addGroupMember.mock.calls[0].slice(0, 3)).toEqual([ORG, 'gg1', 'pat@corp.test']);
    expect((await send('patch', '/google/groups/gg1', { name: 'Renamed' })).status).toBe(200);
    expect(gws.updateGroup.mock.calls[0].slice(0, 2)).toEqual([ORG, 'gg1']);
    for (const missing of [await send('get', '/google/groups/gg1/members'), await send('delete', '/google/groups/gg1/members/pat@corp.test')]) {
      expect([missing.status, missing.body.error.message]).toEqual([400, 'organization_id is required']);
    }
  });

  it('a missing organization_id is the signed-in one; another one is refused, in the body, the query and the path', async () => {
    await send('post', '/google/sync-groups', {});
    expect(gws.syncGroups).toHaveBeenCalledWith(ORG);
    for (const res of [
      await send('post', '/google/sync-groups', { organization_id: 'org-2' }),
      await send('get', '/google/groups/gg1/members?organization_id=org-2'),
      await send('get', '/google/groups/org-2'),
    ]) expect([res.status, res.body.error]).toEqual([403, { code: 'organization_mismatch', message: 'organization_id does not match your session' }]);
  });

  it.each<[string, string, Record<string, any>, string]>([
    ['get', `/organization-stats/${ORG}`, sched, 'getOrganizationStats'], ['get', `/cached-users/${ORG}`, sched, 'getCachedUsers'], ['get', `/org-units/${ORG}`, gws, 'getOrgUnits'],
    ['get', `/groups/${ORG}`, gws, 'getGroups'], ['get', `/resources/buildings/${ORG}`, gws, 'listBuildings'], ['post', '/sync-org-units', gws, 'syncOrgUnits'],
    ['post', '/sync-now', sched, 'manualSync'], ['post', '/test-connection', gws, 'testConnection'], ['post', '/groups', gws, 'createGroup'],
  ])('%s %s asks for the signed-in organization', async (verb, path, service, method) => {
    const res = await send(verb, `/google${path}`, verb === 'post' ? { domain: 'corp.test', email: 'new@corp.test', name: 'New' } : undefined);
    expect(res.status).toBe(200);
    expect(service[method].mock.calls.map((c: any[]) => c[0])).toEqual([ORG]);
  });

  it('POST /disable turns the module off for the signed-in organization', async () => {
    expect((await send('post', `/google/disable/${ORG}`)).status).toBe(200);
    expect(writes().some((w) => w.params.includes(ORG))).toBe(true);
  });

  it('GET /resources/calendars filters by building_id and resource_type', async () => {
    await send('get', `/google/resources/calendars/${ORG}?building_id=b1&resource_type=room`);
    expect(gws.listCalendarResources.mock.calls[0]).toEqual([ORG, expect.objectContaining({ buildingId: 'b1', resourceType: 'room' })]);
  });

  it.each([
    ['?clear_credentials=true', {}, true],
    ['', { clear_credentials: true }, true],
    ['', {}, false],
  ])('POST /disconnect%s %j: cleared_credentials %s, and the counts', async (search, body, cleared) => {
    const res = await send('post', `/google/disconnect/${ORG}${search}`, body);
    expect(res.status).toBe(200);
    const { counts, ...rest } = res.body.data;
    expect(rest).toEqual({ disconnected: true, cleared_credentials: cleared });
    expect(counts).toMatchObject({ google_unlinked_from_m365: 3, google_users_removed: 2, migration_plan_reset: 1 });
    expect('credentials_cleared' in counts).toBe(cleared);
    expect(Object.keys(counts).filter((k) => /[A-Z]/.test(k))).toEqual([]);
  });

  it('POST /enable stores the settings under admin_email', async () => {
    expect((await send('post', '/google/enable', {})).body.data).toEqual({ enabled: true, sync_triggered: true });
    expect(gws.markModuleEnabled.mock.calls[0].slice(0, 2)).toEqual([ORG, { domain: 'corp.test', admin_email: 'admin@corp.test' }]);
  });
});

describe('GET /google-workspace/module-status', () => {
  const status = async () => (await send('get', `/google/module-status/${ORG}`)).body.data;
  const moduleRow = (config: unknown) => rows.unshift(['FROM organization_modules', [{ is_enabled: true, is_configured: true, config, last_sync_at: AT, sync_status: 'completed', updated_at: AT }]]);

  it('answers exactly these fields', async () => {
    expect(await status()).toEqual({
      is_enabled: true, is_configured: true, has_credentials: true, platform_account_count: 7, last_sync: AT, sync_status: 'completed', updated_at: AT,
      configuration: { domain: 'corp.test', admin_email: 'admin@corp.test', project_id: 'proj-1', client_email: 'helios@example.test' },
    });
  });

  it('is_configured is what the module row says, or that there are credentials', async () => {
    rows.unshift(['FROM gw_credentials', []]);
    expect(await status()).toMatchObject({ is_configured: true, has_credentials: false });
    rows.unshift(['FROM organization_modules', []], ["slug = 'google_workspace'", []]);
    expect(await status()).toMatchObject({ is_enabled: false, is_configured: false });
  });

  it('without a readable key: the stored settings, and nothing of a row an earlier build stored but its domain', async () => {
    decodeKey.mockImplementation(() => { throw new Error('unreadable'); });
    const stored = { domain: 'corp.test', admin_email: 'admin@corp.test', project_id: 'proj-1', client_email: 'helios@example.test' };
    moduleRow({ ...stored, extra: 'x' });
    expect((await status()).configuration).toEqual(stored);
    moduleRow({ domain: 'corp.test', adminEmail: 'old@corp.test', projectId: 'old', clientEmail: 'old@example.test' });
    expect((await status()).configuration).toEqual({ domain: 'corp.test' });
    moduleRow(null);
    expect((await status()).configuration).toBeNull();
  });
});

describe('Microsoft 365: what is sent reaches Microsoft, and the replies', () => {
  const CREDENTIALS = { microsoft_tenant_id: 't1', client_id: 'c1', client_secret: 'made-value' };

  it('POST /test and /connect', async () => {
    const res = await send('post', '/microsoft/test', CREDENTIALS);
    expect(res.body.data).toEqual({ message: 'ok', details: { display_name: 'Corp' } });
    expect((await send('post', '/microsoft/connect', CREDENTIALS)).status).toBe(200);
    for (const call of [ms.testConnection.mock.calls[0], ms.storeCredentials.mock.calls[0]]) {
      const given = Object.assign({}, ...call.filter((a: unknown) => typeof a === 'object'));
      expect(given).toMatchObject({ microsoftTenantId: 't1', clientId: 'c1', clientSecret: 'made-value' });
    }
  });

  it('POST /groups: the group to create, the row stored and the reply', async () => {
    const group = { display_name: 'Made', description: 'About', mail_nickname: 'made', security_enabled: true, mail_enabled: false };
    const res = await send('post', '/microsoft/groups', group);
    expect(ms.createGroup).toHaveBeenCalledWith(group);
    expect(res.body.data).toEqual({
      ms_id: 'mg9', display_name: 'Made', description: 'About', mail: 'made@corp.test', mail_nickname: 'made', mail_enabled: false, security_enabled: true, group_types: ['Unified'],
    });
    const { params } = writes().find((s) => s.sql.includes('ms_synced_groups'))!;
    expect(params.slice(0, 8)).toEqual([ORG, 'mg9', 'Made', 'About', 'made@corp.test', false, true, '["Unified"]']);
    // The stored copy of Graph's own object is as Graph sent it.
    expect(JSON.parse(params[8])).toMatchObject({ id: 'mg9', displayName: 'Made', createdDateTime: AT });
  });

  it('POST /groups: what Graph leaves out is stored as it was asked for', async () => {
    ms.createGroup.mockResolvedValue({ id: 'mg9' });
    await send('post', '/microsoft/groups', { display_name: 'Asked', description: 'Why', security_enabled: false, mail_enabled: false });
    expect(writes().find((s) => s.sql.includes('ms_synced_groups'))!.params.slice(0, 8)).toEqual([ORG, 'mg9', 'Asked', 'Why', null, false, false, '[]']);
  });

  it.each([
    [{ group_types: ['DynamicMembership'] }], [{ mail_enabled: true }], [{ is_assignable_to_role: true }],
  ])('POST /groups %j is a kind Helios cannot manage', async (kind) => {
    const res = await send('post', '/microsoft/groups', { display_name: 'D', ...kind });
    expect([res.status, res.body.error.code]).toEqual([400, 'group_not_manageable']);
    expect(ms.createGroup).not.toHaveBeenCalled();
  });

  it('PATCH /groups/:id sends only what was given', async () => {
    await send('patch', '/microsoft/groups/g1', { display_name: 'Renamed', description: 'New', mail_nickname: 'renamed' });
    expect(ms.updateGroup).toHaveBeenCalledWith('mg1', { display_name: 'Renamed', description: 'New', mail_nickname: 'renamed' });
    expect(writes().find((s) => s.sql.includes('ms_synced_groups'))!.params).toEqual([ORG, 'g1', 'Renamed', 'New']);
    await send('patch', '/microsoft/groups/g1', { description: 'Only' });
    expect(ms.updateGroup.mock.calls[1]).toEqual(['mg1', { description: 'Only' }]);
  });

  it('group members and licences: microsoft_account_id, sku_ids and sku_id', async () => {
    expect((await send('post', '/microsoft/groups/g1/members', { microsoft_account_id: 'u1' })).body.data).toEqual({ added: true, group_id: 'g1', microsoft_account_id: 'u1' });
    expect((await send('delete', '/microsoft/groups/g1/members/u1')).body.data).toEqual({ removed: true, group_id: 'g1', microsoft_account_id: 'u1' });
    expect((await send('post', '/microsoft/users/u1/licenses', { sku_ids: ['s1', 's2'] })).body.data).toEqual({ assigned: true, microsoft_account_id: 'u1', sku_ids: ['s1', 's2'] });
    expect(ms.assignLicense.mock.calls[0]).toEqual(['m1', ['s1', 's2']]);
    expect((await send('delete', '/microsoft/users/u1/licenses/s1')).body.data).toEqual({ removed: true, microsoft_account_id: 'u1', sku_id: 's1' });
    expect(ms.removeLicense.mock.calls[0]).toEqual(['m1', ['s1']]);
    const named = async (path: string) => { const { error } = (await send('post', path, {})).body; return [error.details.fields[0].field, error.message]; };
    expect(await named('/microsoft/groups/g1/members')).toEqual(['microsoft_account_id', 'microsoft_account_id is required']);
    expect(await named('/microsoft/groups')).toEqual(['display_name', 'display_name is required']);
    expect((await named('/microsoft/users/u1/licenses'))[0]).toBe('sku_ids');
    expect((await send('put', '/microsoft/migration/plan', { plan: { organization_id: 'org-2', targets: [] } })).body.error.message)
      .toBe('A plan with a matching organization_id and targets[] is required');
  });

  it('GET /users/:id says what Graph said in Helios\'s words, and never sends Graph\'s object', async () => {
    const { raw_data: _record, ...columns } = MS_USER;
    expect((await send('get', '/microsoft/users/u1')).body.data).toEqual({
      ...columns, is_guest_account: true, creation_type: 'Invitation', external_user_state: 'Accepted',
    });
    expect((await send('get', '/microsoft/groups/g1')).body.data).not.toHaveProperty('raw_data');
    const { sql } = sent.find((s) => s.sql.includes('FROM ms_synced_groups'))!;
    expect(sql).toContain('mail_enabled, security_enabled, group_types, member_count, last_sync_at');
    expect(sql).not.toContain('raw_data');
  });

  it('GET /users/:id/licenses reads the SKUs of the stored copy; a copy an earlier build made is refused, not shown as none', async () => {
    expect((await send('get', '/microsoft/users/u1/licenses')).status).toBe(200);
    expect(sent.find((s) => s.sql.includes('FROM platform_licenses'))!.params).toContainEqual(['sku-1']);
    rows.unshift(['FROM ms_synced_users', [{ assigned_licenses: [{ skuId: 'sku-1', disabledPlans: [] }] }]]);
    const res = await send('get', '/microsoft/users/u1/licenses');
    expect([res.status, res.body.error.code]).toEqual([409, 'sync_required']);
  });

  it('GET /migration/status asks for max_pages and answers window_days', async () => {
    const res = await send('get', '/microsoft/migration/status?days=10&max_pages=4');
    expect(res.body.data).toEqual({ by_user: [], window_days: 10 });
    expect(gws.fetchDataMigrationActivity.mock.calls[0][1]).toMatchObject({ maxPages: 4 });
  });
});

describe('modules and licences', () => {
  it('GET /modules and /modules/:id answer exactly these fields', async () => {
    const module = { id: MODULE_ID, name: 'Google', slug: 'google_workspace', is_available: true, is_enabled: false, config: { domain: 'corp.test' }, enabled_at: AT, stats: {} };
    expect((await send('get', '/modules')).body.data).toEqual([module]);
    expect((await send('get', `/modules/${MODULE_ID}`)).body.data).toEqual(module);
  });

  it.each([
    ['every known setting, and nothing else', {
      domain: 'corp.test', admin_email: 'admin@corp.test', project_id: 'p', client_email: 'sa@corp.test', platform_account_count: 7, org_units_count: 2, groups_count: 3, other: 'x',
    }, {
      domain: 'corp.test', admin_email: 'admin@corp.test', project_id: 'p', client_email: 'sa@corp.test', platform_account_count: 7, org_units_count: 2, groups_count: 3,
    }],
    ['of a row an earlier build wrote, only what has a current name', { domain: 'corp.test', adminEmail: 'admin@corp.test', projectId: 'p', clientEmail: 'sa@corp.test' }, { domain: 'corp.test' }],
    ['nothing for a row without settings', null, null],
  ])('the config of a module: %s', async (_what, stored, answered) => {
    rows.unshift(['FROM modules m LEFT JOIN', [{ id: MODULE_ID, slug: 'google_workspace', name: 'Google', config: stored }]]);
    expect((await send('get', '/modules')).body.data[0].config).toEqual(answered);
    expect((await send('get', `/modules/${MODULE_ID}`)).body.data.config).toEqual(answered);
  });

  it('enable stores config as it is sent; enable and disable answer is_enabled', async () => {
    const config = { domain: 'corp.test', admin_email: 'admin@corp.test' };
    expect((await send('post', '/modules/google_workspace/enable', { config })).body.data).toEqual({ slug: 'google_workspace', name: 'Google', is_enabled: true });
    expect(sent[0].params).toEqual([ORG, 'google_workspace']);
    expect(writes()[0].params).toEqual([ORG, MODULE_ID, JSON.stringify(config)]);
    rows.unshift(['FROM modules m LEFT JOIN', [{ id: MODULE_ID, slug: 'google_workspace', name: 'Google', is_enabled: true }]]);
    sent.length = 0;
    expect((await send('post', '/modules/google_workspace/disable')).body.data).toEqual({ slug: 'google_workspace', name: 'Google', is_enabled: false });
    expect(sent[0].params).toEqual([ORG, 'google_workspace']);
  });

  it('test and configure take service_account and admin_email; configure stores the settings', async () => {
    const body = { service_account: ACCOUNT_KEY, admin_email: 'admin@corp.test', domain: 'corp.test' };
    expect((await send('post', '/modules/google-workspace/test', body)).body.data).toEqual({ connected: true, details: { domain: 'corp.test' } });
    expect(gws.testConnectionWithDelegation).toHaveBeenCalledWith(ACCOUNT_KEY, 'admin@corp.test', 'corp.test');
    expect((await send('post', '/modules/google-workspace/configure', body)).status).toBe(200);
    const stored = writes().flatMap((s) => s.params).filter((p) => typeof p === 'string' && p.startsWith('{')).map((p) => JSON.parse(p));
    expect(stored).toContainEqual({ domain: 'corp.test', admin_email: 'admin@corp.test', project_id: 'made-project_id', client_email: 'helios@example.test' });
  });

  it('licences: features from the stored plans, what Microsoft reports in Helios\'s words, and never its object', async () => {
    rows.unshift(['FROM platform_licenses', [{ ...LICENSE, raw_data: { appliesTo: 'User', capabilityStatus: 'Enabled', prepaidUnits: { enabled: 5, suspended: 1, warning: 2 } } }]]);
    const id = '22222222-2222-4222-8222-222222222222';
    expect((await send('get', `/licenses/${id}`)).body.data).toEqual({
      ...LICENSE, features: ['EXCHANGE_S_STANDARD'], applies_to: 'User', capability_status: 'Enabled', seats_suspended: 1, seats_in_warning: 2,
    });
    rows.unshift(['FROM platform_licenses', [{ ...LICENSE, service_plans: [{ servicePlanName: 'OLD' }] }]]);
    expect((await send('get', `/licenses/${id}`)).body.data).toMatchObject({ features: [], applies_to: null, capability_status: null, seats_suspended: null, seats_in_warning: null });
  });

  it('GET /licenses/:product_id/:sku_id/users', async () => {
    expect((await send('get', '/licenses/Google-Apps/1010/users')).body.data).toEqual([{ email: 'pat@corp.test' }]);
    expect(gws.getLicenseUsers).toHaveBeenCalledWith(ORG, 'Google-Apps', '1010');
  });
});

/** Old name -> new name, by route. */
const GOOGLE_OLD: Record<string, string> = {
  organizationId: 'organization_id', organizationName: 'organization_name', adminEmail: 'admin_email', serviceAccount: 'service_account', clearCredentials: 'clear_credentials',
  heliosUserId: 'person_id', firstName: 'first_name', lastName: 'last_name', orgUnitPath: 'org_unit_path', buildingId: 'building_id', resourceType: 'resource_type',
};
const GROUP_OLD = {
  displayName: 'display_name', mailNickname: 'mail_nickname', mailEnabled: 'mail_enabled', securityEnabled: 'security_enabled', groupTypes: 'group_types', isAssignableToRole: 'is_assignable_to_role',
};
const CREDENTIAL_OLD = { tenantId: 'microsoft_tenant_id', tenant_id: 'microsoft_tenant_id', clientId: 'client_id', clientSecret: 'client_secret' }; // vocabulary-allow: retired names, quoted to check they are refused
const MODULE_OLD = { serviceAccount: 'service_account', adminEmail: 'admin_email' };
const PLAN_OLD = { organizationId: 'organization_id', generatedAt: 'generated_at' };
const TARGET_OLD = {
  sourceMs365Id: 'source_microsoft_365_id', sourceUpn: 'source_upn', sourceEmail: 'source_email', sourceName: 'source_name', targetGoogleEmail: 'target_google_email',
  targetExists: 'target_exists', destinationType: 'destination_type', sourceMailboxPurpose: 'source_mailbox_purpose',
};
const top = (body: Row): Row => body;

describe('requests under an old name', () => {
  it.each<[string, string, Record<string, string>, (body: Row) => Row]>([
    ...([
      ['post', '/setup'], ['post', '/test-connection'], ['post', '/test-credentials'], ['post', '/permissions/check'], ['post', '/sync-now'], ['post', '/sync-org-units'],
      ['post', '/sync-groups'], ['post', '/groups/gg1/members'], ['post', '/groups'], ['patch', '/groups/gg1'], ['post', `/disable/${ORG}`], ['post', `/disconnect/${ORG}`],
      ['post', '/enable'], ['post', '/users'],
    ].map(([verb, path]) => [verb, `/google${path}`, GOOGLE_OLD, top]) as Array<[string, string, Record<string, string>, (b: Row) => Row]>),
    ['post', '/microsoft/connect', CREDENTIAL_OLD, top],
    ['post', '/microsoft/test', CREDENTIAL_OLD, top],
    ['post', '/microsoft/groups', GROUP_OLD, top],
    ['patch', '/microsoft/groups/g1', GROUP_OLD, top],
    ['post', '/microsoft/groups/g1/members', { userId: 'microsoft_account_id' }, top],
    ['post', '/microsoft/users/u1/licenses', { skuIds: 'sku_ids' }, top],
    ['put', '/microsoft/migration/plan', PLAN_OLD, (b) => ({ plan: b })],
    ['put', '/microsoft/migration/plan', TARGET_OLD, (b) => ({ plan: { organization_id: ORG, targets: [{ source_upn: 'a' }, b] } })],
    ['post', '/modules/google-workspace/test', MODULE_OLD, top],
    ['post', '/modules/google-workspace/configure', MODULE_OLD, top],
    ['post', '/modules/google_workspace/enable', { adminEmail: 'admin_email', projectId: 'project_id', clientEmail: 'client_email' }, (b) => ({ config: b })],
  ])('%s %s: 400 with the new name, after the permission check; nothing is written or sent', async (verb, path, names, wrap) => {
    for (const [old, now] of Object.entries(names)) {
      const res = await send(verb, path, wrap({ [old]: 'x' }));
      expect([old, res.status, res.body]).toEqual([old, 400, { error: { code: 'invalid_request', message: `${old} is no longer accepted; use ${now}.` } }]);
    }
    expect(writes()).toEqual([]);
    for (const f of [...Object.values(gws), ...Object.values(sched), ...Object.values(ms)]) expect(f).not.toHaveBeenCalled();
    permissions = [];
    expect((await send(verb, path, wrap({ [Object.keys(names)[0]]: 'x' }))).status).toBe(403);
  });

  it.each<[string, string, string[]]>([
    ['get', '/google/delegation-info', ['organizationId']],
    ['get', '/google/permissions', ['organizationId']],
    ['get', `/google/organization-stats/${ORG}`, ['organizationId']],
    ['get', `/google/cached-users/${ORG}`, ['organizationId']],
    ['get', `/google/org-units/${ORG}`, ['organizationId']],
    ['get', `/google/module-status/${ORG}`, ['organizationId']],
    ['get', `/google/groups/${ORG}`, ['organizationId']],
    ['get', '/google/groups/gg1/members', ['organizationId']],
    ['delete', '/google/groups/gg1/members/pat@corp.test', ['organizationId']],
    ['post', `/google/disconnect/${ORG}`, ['clearCredentials']],
    ['get', `/google/resources/buildings/${ORG}`, ['organizationId']],
    ['get', `/google/resources/calendars/${ORG}`, ['buildingId', 'resourceType']],
  ])('%s %s: in the query', async (verb, path, names) => {
    for (const old of names) {
      const res = await send(verb, `${path}?${old}=x`);
      expect([old, res.status, res.body.error?.message]).toEqual([old, 400, `${old} is no longer accepted; use ${GOOGLE_OLD[old]}.`]);
    }
    permissions = [];
    expect((await send(verb, `${path}?${names[0]}=x`)).status).toBe(403);
  });

  it('GET /microsoft/migration/status?maxPages', async () => {
    const res = await send('get', '/microsoft/migration/status?maxPages=4');
    expect([res.status, res.body.error.message]).toEqual([400, 'maxPages is no longer accepted; use max_pages.']);
    permissions = [];
    expect((await send('get', '/microsoft/migration/status?maxPages=4')).status).toBe(403);
  });

  it.each<[string, string, string, Row | undefined]>([
    ['post', '/google/groups/gg1/members', 'pat@corp.test', { email: 'pat@corp.test', organizationId: ORG }],
    ['delete', '/google/groups/gg1/members/pat@corp.test?organizationId=x', 'pat@corp.test', undefined],
    ['post', '/microsoft/groups/g1/members', 'u1', { microsoft_account_id: 'u1', userId: 'someone-else' }],
    ['delete', '/microsoft/groups/g1/members/u1', 'u1', undefined],
    ['post', '/microsoft/users/u1/licenses', 'u1', { skuIds: ['s1'] }],
    ['delete', '/microsoft/users/u1/licenses/s1', 'u1', undefined],
  ])('%s %s: the target check reads the target and comes first', async (verb, path, target, body) => {
    refusedTarget = target;
    const res = await send(verb, path, body);
    expect([res.status, res.body.error.code]).toEqual([403, 'target_refused']);
  });
});
