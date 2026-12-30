/**
 * What the services make of Google's and Microsoft's answers: the fields they
 * reply with, the ones they store, and what is sent to the provider. The
 * providers' libraries and the database answer from here; everything between
 * them is the real code. The routes themselves are in
 * platform-area-names.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';

type Row = Record<string, any>;
const ORG = 'org-1';
const AT = '2026-12-01T00:00:00.000Z';

const sent: Array<{ sql: string; params: any[] }> = [];
let rows: Array<[string, Row[]]> = [];
const query = async (text: string, params: any[] = []) => {
  const sql = text.replace(/\s+/g, ' ').trim();
  sent.push({ sql, params });
  const found = rows.find(([part]) => sql.includes(part))?.[1] ?? [];
  return { rows: found, rowCount: found.length };
};
const paramsOf = (part: string) => sent.filter((s) => s.sql.includes(part)).map((s) => s.params);

const list = () => jest.fn<(args: any) => Promise<any>>();
const google = { orgunits: list(), groups: list(), members: list(), users: list(), buildings: list(), calendars: list(), licenses: list() };
jest.unstable_mockModule('googleapis', () => ({
  google: {
    admin: () => ({
      orgunits: { list: google.orgunits }, groups: { list: google.groups }, members: { list: google.members }, users: { list: google.users },
      resources: { buildings: { list: google.buildings }, calendars: { list: google.calendars } },
    }),
    licensing: () => ({ licenseAssignments: { listForProductAndSku: google.licenses } }),
  },
}));
jest.unstable_mockModule('google-auth-library', () => ({ JWT: class { async authorize() { return {}; } }, OAuth2Client: class {} }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction: (work: () => Promise<unknown>) => work() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.unstable_mockModule('../services/telemetry.service.js', () => ({ telemetryService: { trackCommand: jest.fn() } }));
jest.unstable_mockModule('../services/google-license-sync.service.js', () => ({ googleLicenseSyncService: { syncLicenses: async (): Promise<void> => undefined, readLicenses: async (): Promise<unknown> => null } }));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  decodeServiceAccountKey: () => ({ project_id: 'proj-1', client_email: 'helios@example.test', private_key: 'made' }), encodeServiceAccountKey: () => 'stored',
}));
const session = (req: any, _res: any, next: any) => { req.user = { userId: 'u1', organizationId: ORG, permissions: ['admin:full'] }; next(); };
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));

const { googleWorkspaceService } = await import('../services/google-workspace.service.js');
const { googleWorkspaceSyncService } = await import('../services/google-workspace-sync.service.js');
const { syncScheduler } = await import('../services/sync-scheduler.service.js');
const { microsoftGraphService } = await import('../services/microsoft-graph.service.js');
const { microsoftSyncService } = await import('../services/microsoft-sync.service.js');
const { migrationPlanService, OutdatedMigrationPlanError } = await import('../services/migration/migration-plan.service.js');
const { default: microsoftRoutes } = await import('../routes/microsoft.routes.js');
const app = express();
app.use(express.json());
app.use('/microsoft', microsoftRoutes);

const svc = googleWorkspaceService as any;
beforeEach(() => {
  sent.length = 0;
  for (const f of Object.values(google)) f.mockReset();
  rows = [
    ['SELECT domain FROM organizations', [{ domain: 'corp.test' }]],
    ['FROM gw_credentials', [{ id: 'c1', service_account_key: 'stored', admin_email: 'admin@corp.test', domain: 'corp.test' }]],
  ];
});

describe('Google Workspace', () => {
  const UNITS = [
    { orgUnitId: 'id:1', name: 'Sales', orgUnitPath: '/Sales', parentOrgUnitId: 'id:0', parentOrgUnitPath: '/', description: 'Sellers', blockInheritance: true },
    { orgUnitId: 'id:2', name: 'Ops', orgUnitPath: '/Ops' },
  ];
  const SALES = { id: 'id:1', name: 'Sales', path: '/Sales', parent_path: '/', description: 'Sellers', block_inheritance: true, platform_account_count: 4 };
  const OPS = { id: 'id:2', name: 'Ops', path: '/Ops', parent_path: null as string | null, description: '', block_inheritance: false, platform_account_count: 0 };

  it('organizational units, with the synced Google accounts in each', async () => {
    google.orgunits.mockResolvedValue({ data: { organizationUnits: UNITS } });
    rows.push(['FROM gw_synced_users', [{ org_unit_path: '/Sales', platform_account_count: '4' }]]);
    expect(await googleWorkspaceService.getOrgUnits(ORG)).toEqual({ success: true, data: { org_units: [SALES, OPS] } });
    const synced = await googleWorkspaceService.syncOrgUnits(ORG);
    expect(synced).toMatchObject({ success: true, count: 2, org_units: [SALES, OPS] });
    expect(paramsOf('INSERT INTO gw_org_units')).toEqual([[ORG, 'id:1', 'Sales', '/Sales', '/', 'Sellers'], [ORG, 'id:2', 'Ops', '/Ops', null, null]]);
  });

  it('groups: the reply, and what the group sync stores with the group', async () => {
    google.groups.mockResolvedValue({ data: { groups: [
      { id: 'g1', name: 'Team', email: 'team@corp.test', description: 'All', directMembersCount: '3', adminCreated: true }, { id: 'g2', name: 'Other', email: 'other@corp.test' },
    ] } });
    google.members.mockResolvedValue({ data: { members: [] } });
    const team = { id: 'g1', name: 'Team', email: 'team@corp.test', description: 'All', member_count: '3', is_admin_created: true };
    const other = { id: 'g2', name: 'Other', email: 'other@corp.test', description: '', member_count: 0, is_admin_created: false };
    expect(await googleWorkspaceService.getGroups(ORG)).toEqual({ success: true, data: { groups: [team, other] } });
    rows.push(['helios_upsert_external_group', [{ id: 'hg' }]], ['helios_sync_group_members', [{ added: 0, removed: 0, unchanged: 0 }]]);
    expect(await googleWorkspaceService.syncGroups(ORG)).toMatchObject({ success: true, count: 2, removals_held: 0, groups: [team, other] });
    expect(paramsOf('INSERT INTO gw_groups').map((p) => p[5])).toEqual(['3', 0]);
    const metadata = () => paramsOf('helios_upsert_external_group').map((p) => p.map(String).find((v) => v.startsWith('{"')) ?? JSON.stringify(p.find((v) => v && typeof v === 'object')));
    expect(metadata().map((m) => JSON.parse(m!).metadata)).toEqual([{ member_count: '3', is_admin_created: true }, { member_count: 0, is_admin_created: false }]);
    sent.length = 0;
    await googleWorkspaceService.recordCreatedGroup(ORG, { id: 'g3', name: 'New' });
    expect(JSON.parse(metadata()[0]!).metadata).toEqual({ member_count: 0, is_admin_created: true });
  });

  it('buildings, and calendar resources with their filter', async () => {
    const address = { addressLines: ['1 Main'], administrativeArea: 'ON', languageCode: 'en', locality: 'Toronto', postalCode: 'M1M', regionCode: 'CA', sublocality: 'East' };
    google.buildings.mockResolvedValue({ data: { buildings: [
      { buildingId: 'b1', buildingName: 'HQ', description: 'Main', floorNames: ['1'], address, coordinates: { latitude: 1, longitude: 2 }, etags: 'x' },
    ] } });
    expect((await googleWorkspaceService.listBuildings(ORG)).buildings).toEqual([{
      building_id: 'b1', building_name: 'HQ', description: 'Main', floor_names: ['1'], coordinates: { latitude: 1, longitude: 2 },
      address: { address_lines: ['1 Main'], administrative_area: 'ON', language_code: 'en', locality: 'Toronto', postal_code: 'M1M', region_code: 'CA', sublocality: 'East' },
    }]);
    google.calendars.mockResolvedValue({ data: { items: [
      {
        resourceId: 'r1', resourceName: 'Room', generatedResourceName: 'HQ-Room', resourceEmail: 'r1@corp.test', resourceType: 'Meeting', resourceCategory: 'CONFERENCE_ROOM', capacity: 8,
        buildingId: 'b1', floorName: '1', floorSection: 'A', userVisibleDescription: 'Nice', featureInstances: [{ feature: { name: 'Phone' } }, {}],
      },
      { resourceId: 'r2', resourceType: 'Van', resourceCategory: 'OTHER' },
    ] } });
    const room = {
      resource_id: 'r1', resource_name: 'Room', generated_resource_name: 'HQ-Room', resource_email: 'r1@corp.test', resource_type: 'Meeting', resource_category: 'CONFERENCE_ROOM', capacity: 8,
      building_id: 'b1', floor_name: '1', floor_section: 'A', user_visible_description: 'Nice', features: ['Phone'],
    };
    const listed = async (options: Row) => (await googleWorkspaceService.listCalendarResources(ORG, options)).resources;
    expect((await listed({}))).toHaveLength(2);
    expect(await listed({ resourceType: 'meet', buildingId: 'b1' })).toEqual([room]);
    expect(google.calendars.mock.calls[1][0].query).toBe('buildingId=b1');
    expect(await listed({ resourceType: 'conference' })).toEqual([room]);
  });

  it('the holders of a licence, by address', async () => {
    svc.listLicenseAssignments = async () => ({ success: true, assignments: [{ userId: 'pat@corp.test', skuId: '1010' }] }); // vocabulary-allow: Google Licensing API fields
    expect(await googleWorkspaceService.getLicenseUsers(ORG, 'Google-Apps', '1010')).toEqual({ success: true, users: [{ email: 'pat@corp.test' }] });
    delete svc.listLicenseAssignments;
  });

  it('the connection test names the tenant fields, and the module settings are stored as given', async () => {
    google.users.mockResolvedValue({ data: { users: [] } });
    google.groups.mockResolvedValue({ data: { groups: [] } });
    google.orgunits.mockResolvedValue({ data: { organizationUnits: [] } });
    const result = await googleWorkspaceService.testConnectionWithDelegation({ client_email: 'helios@example.test', private_key: 'made', project_id: 'proj-1' } as any, 'admin@corp.test', 'corp.test');
    expect(Object.keys((result.details ?? {}) as Row).filter((k) => /[A-Z]/.test(k))).toEqual([]);
    rows.push(['INSERT INTO modules', [{ id: 'mod' }]]);
    await googleWorkspaceService.markModuleEnabled(ORG, { domain: 'corp.test', admin_email: 'admin@corp.test' }, 'syncing');
    expect(paramsOf('INSERT INTO organization_modules')).toEqual([[ORG, 'mod', '{"domain":"corp.test","admin_email":"admin@corp.test"}', 'syncing']]);
  });

  it('POST /modules/:id/sync: the result, and the copies it writes', async () => {
    google.users.mockResolvedValue({ data: { users: [{
      id: 'gu1', primaryEmail: 'Pat@corp.test', name: { givenName: 'Pat', familyName: 'Lee', fullName: 'Pat Lee' }, isAdmin: true, suspended: true, orgUnitPath: '/Sales',
      lastLoginTime: AT, creationTime: AT, isEnrolledIn2Sv: true, isEnforcedIn2Sv: true,
    }] } });
    google.groups.mockResolvedValue({ data: { groups: [{ id: 'g1', email: 'Team@corp.test', name: 'Team', directMembersCount: '3' }] } });
    google.orgunits.mockResolvedValue({ data: { organizationUnits: UNITS } });
    const result = await googleWorkspaceSyncService.performFullSync(ORG, 'corp.test', 'admin@corp.test', {});
    expect(result).toEqual({
      success: true, platform_accounts_created: 1, platform_accounts_updated: 0, platform_accounts_removed: 0, groups_created: 1, groups_updated: 0, org_units_created: 2,
      platform_account_count: 1, group_count: 1, details: { sync_duration_ms: expect.any(Number), domain: 'corp.test' },
    });
    const user = [ORG, 'gu1', 'pat@corp.test', 'Pat', 'Lee', 'Pat Lee', true, true, '/Sales', null, null, new Date(AT), new Date(AT)];
    const written = (part: string) => paramsOf(part)[0];
    expect(written('INSERT INTO gw_synced_users').slice(0, 13)).toEqual(user);
    expect(written('INSERT INTO gw_synced_users').slice(14)).toEqual([true, true]);
    expect(written('INSERT INTO gw_groups').slice(0, 6)).toEqual([ORG, 'g1', 'team@corp.test', 'Team', null, 3]);
    expect(paramsOf('INSERT INTO gw_org_units').map((p) => p.slice(0, 6))).toEqual([[ORG, 'id:1', 'Sales', '/Sales', 'id:0', 'Sellers'], [ORG, 'id:2', 'Ops', '/Ops', null, null]]);

    sent.length = 0;
    rows.push(
      ['SELECT google_id, email FROM gw_synced_users', [{ google_id: 'gu1', email: 'pat@corp.test' }, { google_id: 'gone', email: 'x@corp.test' }]],
      ['SELECT google_id FROM gw_groups', [{ google_id: 'g1' }]], ['SELECT google_id FROM gw_org_units', [{ google_id: 'id:1' }]],
    );
    expect(await googleWorkspaceSyncService.performFullSync(ORG, 'corp.test', 'admin@corp.test', {})).toMatchObject({
      platform_accounts_created: 0, platform_accounts_updated: 1, platform_accounts_removed: 1, groups_created: 0, groups_updated: 1, org_units_created: 1,
    });
    expect(written('UPDATE gw_synced_users').slice(0, 13)).toEqual(user);
    expect(written('UPDATE gw_synced_users').slice(14)).toEqual([true, true]);
    expect(written('UPDATE gw_groups').slice(0, 6)).toEqual([ORG, 'g1', 'team@corp.test', 'Team', null, 3]);
    expect(written('UPDATE gw_org_units').slice(0, 6)).toEqual([ORG, 'id:1', 'Sales', '/Sales', 'id:0', 'Sellers']);

    google.users.mockRejectedValue(new Error('Backend Error'));
    expect(await googleWorkspaceSyncService.performFullSync(ORG, 'corp.test', 'admin@corp.test', {})).toEqual({
      success: false, platform_accounts_created: 0, platform_accounts_updated: 0, platform_accounts_removed: 0, groups_created: 0, groups_updated: 0, org_units_created: 0,
      platform_account_count: 0, group_count: 0, error: 'Backend Error',
    });
  });

  it('the delegation help answers what to authorize and the steps, in these fields', () => {
    const info = googleWorkspaceService.getDomainWideDelegationInfo();
    expect(Object.keys(info).sort()).toEqual([
      'client_id', 'features', 'required_scopes', 'required_scopes_csv', 'scope_details', 'service_account_email', 'setup_instructions',
    ]);
    expect(info.setup_instructions).toContain('Add the service account client ID with the required scopes');
    expect(info.required_scopes_csv).toBe(info.required_scopes.join(','));
  });

  it('organization statistics count people, per platform', async () => {
    const none = { person_count: 0, suspended_count: 0, admin_count: 0, last_synced_at: null as string | null };
    const empty = { total_users: '0', active_users: '0' };
    rows = [['FROM person_directory', [empty]]];
    expect(await syncScheduler.getOrganizationStats(ORG)).toEqual({
      google: { connected: false, ...none }, microsoft: { connected: false, licenses: null, ...none }, helios: { person_count: 0, active_count: 0 },
    });
    rows = [
      ['FROM gw_credentials', [{ id: 'c' }]], ['FROM microsoft365_credentials', [{ id: 'm' }]], ['MAX(last_sync_at)', [{ last_sync: AT }]], ['MAX(microsoft_365_last_sync)', [{ last_sync: AT }]],
      ['as disabled_users', [{ total_users: '6', disabled_users: '2', admin_users: '1' }]], ['as suspended_users', [{ total_users: '9', suspended_users: '3' }]],
      ['as active_users', [{ total_users: '5', active_users: '4' }]], ['as admin_count', [{ admin_count: '2' }]],
    ];
    expect(await syncScheduler.getOrganizationStats(ORG)).toEqual({
      google: { connected: true, person_count: 9, suspended_count: 3, admin_count: 2, last_synced_at: AT },
      microsoft: { connected: true, person_count: 6, suspended_count: 2, admin_count: 1, last_synced_at: AT, licenses: null },
      helios: { person_count: 5, active_count: 4 },
    });
  });
});

describe('Microsoft 365', () => {
  const calls: Array<{ path: string; verb: string; body?: any; select?: string }> = [];
  let answers: Record<string, any> = {};
  const graph = {
    api: (path: string) => {
      const call: any = { path };
      const answer = (verb: string) => async (body?: any) => { calls.push({ ...call, verb, body }); return answers[path]; };
      const req: any = { select: (s: string) => { call.select = s; return req; }, top: () => req, header: () => req, filter: () => req, get: answer('get'), post: answer('post'), patch: answer('patch') };
      return req;
    },
  };
  beforeEach(() => { calls.length = 0; answers = {}; (microsoftGraphService as any).graphClient = graph; });

  it('creates and changes a group with Graph\'s own fields, and only those given', async () => {
    await microsoftGraphService.createGroup({ display_name: 'All Staff', description: 'About', mail_nickname: 'staff', mail_enabled: true, security_enabled: false });
    await microsoftGraphService.createGroup({ display_name: 'All  Staff' });
    await microsoftGraphService.updateGroup('mg1', { display_name: 'New', mail_nickname: 'new' });
    await microsoftGraphService.updateGroup('mg1', { description: '' });
    expect(calls.map((c) => [c.verb, c.path, JSON.stringify(c.body)])).toEqual([
      ['post', '/groups', '{"displayName":"All Staff","description":"About","mailEnabled":true,"mailNickname":"staff","securityEnabled":false}'],
      ['post', '/groups', '{"displayName":"All  Staff","mailEnabled":false,"mailNickname":"all-staff","securityEnabled":true}'],
      ['patch', '/groups/mg1', '{"displayName":"New","mailNickname":"new"}'],
      ['patch', '/groups/mg1', '{"description":""}'],
    ]);
  });

  it('asks Graph for the same group fields in both reads', async () => {
    answers = { '/groups': { value: [] } };
    await microsoftGraphService.listGroups();
    await microsoftGraphService.getGroup('mg1');
    expect(calls.map((c) => c.select)).toEqual(Array(2).fill('id,displayName,description,mail,mailEnabled,securityEnabled,groupTypes'));
  });

  it('GET /microsoft/status: connected or not', async () => {
    expect((await request(app).get('/microsoft/status')).body.data).toEqual({
      is_configured: false, is_active: false, sync_status: 'not_configured', last_sync_at: null, sync_error: null, stats: { users: 0, groups: 0, licenses: 0 },
    });
    rows = [['FROM ms_credentials', [{ is_active: true, sync_status: 'failed', last_sync_at: AT, sync_error: 'No' }]], ['COUNT(*)', [{ count: '2' }]]];
    expect((await request(app).get('/microsoft/status')).body.data).toEqual({
      is_configured: true, is_active: true, sync_status: 'failed', last_sync_at: AT, sync_error: 'No', stats: { users: 2, groups: 2, licenses: 2 },
    });
  });

  it('the sync stores licences as sku_id; an account whose row is from an earlier build is written again, once', async () => {
    const user = { id: 'm1', displayName: 'Pat', userPrincipalName: 'pat@corp.test', accountEnabled: true, assignedLicenses: [{ skuId: 'sku-1', disabledPlans: ['p9'] }] };
    jest.spyOn(microsoftGraphService, 'listUsers').mockResolvedValue([user] as any);
    // The hash an earlier build stored was of Graph's object alone.
    const { createHash } = await import('crypto');
    rows = [['SELECT id, sync_hash FROM ms_synced_users', [{ id: 'u1', sync_hash: createHash('md5').update(JSON.stringify(user)).digest('hex') }]]];
    expect(await microsoftSyncService.syncUsers(ORG)).toEqual({ synced: 1, created: 0, updated: 1 });
    const [written] = paramsOf('UPDATE ms_synced_users');
    expect(written[14]).toBe('[{"sku_id":"sku-1","disabled_plans":["p9"]}]');
    rows = [['SELECT id, sync_hash FROM ms_synced_users', [{ id: 'u1', sync_hash: written[16] }]]];
    expect(await microsoftSyncService.syncUsers(ORG)).toEqual({ synced: 1, created: 0, updated: 0 });
  });

  it.each([
    [{ groupTypes: ['Unified'], securityEnabled: false }, 'microsoft_365_group'], [{ securityEnabled: true }, 'security_group'], [{ securityEnabled: false }, 'distribution_group'],
  ])('a group %j is stored as %s', async (kind, type) => {
    const group = { id: 'mg1', displayName: 'Team', description: 'All', mail: 'team@corp.test', mailEnabled: true, ...kind } as any;
    jest.spyOn(microsoftGraphService, 'listGroups').mockResolvedValue([group]);
    jest.spyOn(microsoftGraphService, 'getGroupMembers').mockResolvedValue([]);
    rows = [['helios_upsert_external_group', [{ id: 'hg' }]]];
    await microsoftSyncService.syncGroups(ORG);
    const columns = ['Team', 'All', 'team@corp.test', true, group.securityEnabled, JSON.stringify(group.groupTypes ?? [])];
    expect(paramsOf('INSERT INTO ms_synced_groups')[0].slice(2, 8)).toEqual(columns);
    expect(paramsOf('helios_upsert_external_group')[0]).toEqual(expect.arrayContaining(['mg1', 'Team', 'team@corp.test', 'All', JSON.stringify({ group_type: type })]));
    sent.length = 0;
    rows.push(['SELECT id, sync_hash FROM ms_synced_groups', [{ id: 'x', sync_hash: 'other' }]]);
    await microsoftSyncService.syncGroups(ORG);
    expect(paramsOf('UPDATE ms_synced_groups')[0].slice(2, 8)).toEqual(columns);
  });
});

describe('the migration plan', () => {
  const TARGET = {
    source_microsoft_365_id: 'm1', source_upn: 'pat@old.test', source_email: 'pat@corp.test', source_name: 'Pat Lee', target_google_email: 'pat@corp.test', target_exists: true,
    transfer: { mail: true, drive: true, calendar: true, contacts: true }, source_mailbox_purpose: null as string | null, destination_type: 'mailbox', status: 'ready',
  };
  const PLAN = { organization_id: ORG, generated_at: AT, targets: [TARGET] };
  const saved = (plan: unknown) => { rows.unshift(['SELECT value FROM organization_settings', [{ value: typeof plan === 'string' ? plan : JSON.stringify(plan) }]]); };
  const directory = (exists = true) => rows.push(
    ['google_workspace_id IS NOT NULL', exists ? [{ email: 'pat@corp.test' }] : []],
    ['microsoft_365_id IS NOT NULL', [{ microsoft_365_id: 'm1', microsoft_365_upn: 'pat@old.test', email: 'pat@corp.test', name: 'Pat Lee', account_purpose: null }]],
  );
  beforeEach(() => {
    rows = [];
    svc.listGoogleWorkspaceDomains = async () => ({ success: true, domains: [{ domainName: 'corp.test', verified: true }] });
    jest.spyOn(microsoftGraphService, 'initialize').mockResolvedValue(false);
  });
  const OLD_PLANS: Array<[string, unknown]> = [
    ['the old plan field', { organizationId: ORG, generated_at: AT, targets: [] }],
    ['an old field on one target', { ...PLAN, targets: [TARGET, { sourceEmail: 'x@corp.test', targetGoogleEmail: null }] }],
  ];

  it('GET answers the default plan and its check under these names', async () => {
    directory();
    const { data } = (await request(app).get('/microsoft/migration/plan')).body;
    expect(data).toEqual({
      plan: { organization_id: ORG, generated_at: expect.any(String), targets: [TARGET] },
      validation: { ok: true, unmapped: [], missing_destination: [], ready_count: 1 }, saved_plan_outdated: false,
    });
  });

  it('PUT checks each destination again, stores the plan and answers it', async () => {
    directory();
    const sentPlan = { ...PLAN, targets: [{ ...TARGET, target_google_email: 'PAT@corp.test', target_exists: false, status: 'unmapped' }, { ...TARGET, source_email: 'z@corp.test', target_google_email: 'new@corp.test' }] };
    const { data } = (await request(app).put('/microsoft/migration/plan').send({ plan: sentPlan })).body;
    expect(data.plan.targets).toEqual([TARGET, { ...TARGET, source_email: 'z@corp.test', target_google_email: 'new@corp.test', target_exists: false }]);
    expect(data.validation).toEqual({ ok: false, unmapped: [], missing_destination: ['z@corp.test -> new@corp.test'], ready_count: 1 });
    expect(JSON.parse(paramsOf('INSERT INTO organization_settings')[0][2])).toEqual(data.plan);
    const other = await request(app).put('/microsoft/migration/plan').send({ plan: { ...PLAN, organization_id: 'org-2' } });
    expect([other.status, other.body.error.code]).toEqual([400, 'validation_failed']);
  });

  it('a saved plan is read back; one saved before destinations could be chosen goes to a mailbox', async () => {
    const { destination_type: _type, ...older } = TARGET;
    saved({ ...PLAN, targets: [older] });
    expect(await migrationPlanService.loadPlan(ORG)).toEqual(PLAN);
    saved('not json');
    expect(await migrationPlanService.loadPlan(ORG)).toBeNull();
  });

  it.each(OLD_PLANS)('a plan an earlier build saved (%s) stops everything that acts on it until it is saved again', async (_what, plan) => {
    directory(false);
    saved(plan);
    const createUser = jest.spyOn(googleWorkspaceService, 'createUser').mockResolvedValue({ success: true, userId: 'x' } as any);
    await expect(migrationPlanService.loadPlan(ORG)).rejects.toThrow(OutdatedMigrationPlanError);
    const shown = (await request(app).get('/microsoft/migration/plan')).body.data;
    expect([shown.saved_plan_outdated, shown.plan.targets.length]).toEqual([true, 1]);
    for (const [verb, path] of [['get', 'plan/csv'], ['get', 'plan/scope-csv'], ['post', 'provision'], ['post', 'provision?execute=true']] as const) {
      const res = await (request(app) as any)[verb](`/microsoft/migration/${path}`);
      expect([path, res.status, res.body.error.code]).toEqual([path, 409, 'outdated_plan']);
    }
    expect(createUser).not.toHaveBeenCalled();
  });

  it('the CSVs and the dry run read the saved plan', async () => {
    directory();
    saved({ ...PLAN, targets: [TARGET, { ...TARGET, source_email: 'team@corp.test', destination_type: 'group' }, { ...TARGET, source_email: 'new@corp.test', target_google_email: 'new@corp.test', target_exists: false }] });
    expect((await request(app).get('/microsoft/migration/plan/csv')).text).toBe('Source Email,Destination Email\npat@corp.test,pat@corp.test\n');
    expect((await request(app).get('/microsoft/migration/plan/scope-csv')).text).toBe('Source OneDrive User\npat@corp.test\n');
    expect((await request(app).post('/microsoft/migration/provision')).body.data).toMatchObject({ execute: false, created: 0, would_create: 1 });
  });

  it('provisioning reads the destination, its kind and its delegates from the plan', async () => {
    directory(false);
    saved({ ...PLAN, targets: [
      { ...TARGET, target_google_email: 'a@corp.test', source_name: 'Ann Bell' },
      { ...TARGET, target_google_email: 'b@corp.test', destination_type: 'delegated', delegates: ['ann@corp.test', 'gone@corp.test', 'full@corp.test'] },
      { ...TARGET, target_google_email: 'c@corp.test', destination_type: 'group', source_name: 'Info' },
      { ...TARGET, source_email: 'none@corp.test', target_google_email: null },
    ] });
    const createUser = jest.spyOn(googleWorkspaceService, 'createUser').mockResolvedValue({ success: true, userId: '100000000000000000042' } as any);
    const createGroup = jest.spyOn(googleWorkspaceService, 'createGroup').mockResolvedValue({ success: true });
    // Each delegate is linked to an account that has another address now; Google has none for one of them, and refuses one.
    rows.push(['SELECT admin_email, domain FROM gw_credentials', [{ admin_email: 'admin@corp.test', domain: 'corp.test' }]], ['SELECT 1 FROM person_directory', [{}]]);
    jest.spyOn(googleWorkspaceService, 'readAccountAt').mockImplementation(async (_org, address) => (address.startsWith('gone')
      ? { ok: false, code: 'account_gone', message: 'Google has no such account.' }
      : { ok: true, account: { id: '100000000000000000077', primaryEmail: `live.${address}` }, addresses: [address], displayName: null, suspended: false }) as any);
    const delegate = jest.spyOn(googleWorkspaceService, 'addGmailDelegate')
      .mockImplementation(async (_org, _mailbox, address) => (address.includes('full') ? { success: false, error: 'No room.' } : { success: true }));
    const result = await migrationPlanService.provisionMigrationDestinations(ORG, true);
    expect(result.results.map((r) => [r.source, r.target, r.action])).toEqual([
      ['pat@corp.test', 'a@corp.test', 'created'], ['pat@corp.test', 'b@corp.test', 'created-delegated'], ['pat@corp.test', 'c@corp.test', 'created-group'],
      ['none@corp.test', undefined, 'skipped-unmapped'],
    ]);
    expect(createUser.mock.calls[0][1]).toMatchObject({ email: 'a@corp.test', firstName: 'Ann', lastName: 'Bell' });
    expect(createGroup.mock.calls[0]).toEqual([ORG, 'c@corp.test', 'Info', 'Migrated shared mailbox (pat@corp.test)']);
    expect(delegate.mock.calls).toEqual([[ORG, 'b@corp.test', 'live.ann@corp.test'], [ORG, 'b@corp.test', 'live.full@corp.test']]);
    expect(result.results.map((r) => r.error)).toEqual([
      undefined,
      'The mailbox was created, but not everyone was given access. gone@corp.test: Google has no such account. full@corp.test: No room.',
      undefined, undefined,
    ]);
    expect(result.created).toBe(3);
  });

  it('setDestination changes only the source it names', async () => {
    directory();
    const two = { ...PLAN, targets: [TARGET, { ...TARGET, source_microsoft_365_id: 'm2' }] } as any;
    const { targets } = await migrationPlanService.setDestination(two, 'm2', null);
    expect(targets).toEqual([TARGET, { ...TARGET, source_microsoft_365_id: 'm2', target_google_email: null, target_exists: false, status: 'unmapped' }]);
    rows = [['google_workspace_id IS NOT NULL', [{ ok: 1 }]]];
    expect((await migrationPlanService.setDestination(two, 'm1', 'Boss@corp.test')).targets[0]).toMatchObject({ target_google_email: 'boss@corp.test', target_exists: true, status: 'ready' });
    expect(sent.at(-1)!.params).toEqual([ORG, 'boss@corp.test']);
  });
});
