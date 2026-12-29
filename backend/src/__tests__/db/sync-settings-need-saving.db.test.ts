/**
 * Stored sync settings that cannot be read in full are a state of their own,
 * not "nothing stored": no sync runs, a delete keeps the Google account unless
 * the request says otherwise, no setting is answered as if it had been chosen,
 * and only a save of every setting leaves it. An organization that never saved
 * the settings keeps the defaults.
 *
 * The real routes, scheduler and settings on a real database (CI "Seed Schema
 * Contract" job); only Google, Microsoft, the session and the log are stood in
 * for. Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const domain = `syncstate-${org.slice(0, 8)}.example`;

jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  googleSignInActive: () => false,
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
        return id ? { user: { id, email: `${id}@${domain}`, organizationId: org }, session: { token: `t-${id}` } } : null;
      },
    },
  },
}));
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), http: jest.fn() };
jest.unstable_mockModule('../../utils/logger.js', () => ({ logger }));

const google = {
  getUsers: jest.fn<any>(), deleteUser: jest.fn<any>(), suspendUser: jest.fn<any>(), updateUser: jest.fn<any>(), googleAccountExists: jest.fn<any>(),
};
jest.unstable_mockModule('../../services/google-workspace.service.js', () => ({ googleWorkspaceService: google, GoogleWorkspaceService: class {} }));
const fullSync = jest.fn<any>();
jest.unstable_mockModule('../../services/google-workspace-sync.service.js', () => ({ googleWorkspaceSyncService: { performFullSync: fullSync } }));
const microsoft = { initialize: jest.fn<any>() };
jest.unstable_mockModule('../../services/microsoft-graph.service.js', () => ({ microsoftGraphService: microsoft, chooseUpnDomain: jest.fn() }));
jest.unstable_mockModule('../../services/gw-credentials.js', () => ({ decodeServiceAccountKey: () => ({}), encodeServiceAccountKey: () => 'k' }));
jest.unstable_mockModule('../../services/google-license-sync.service.js', () => ({ googleLicenseSyncService: { syncLicenses: jest.fn(async () => ({ status: 'completed', error: null })) } }));
const pullLogins = jest.fn(async (): Promise<null> => null);
jest.unstable_mockModule('../../services/login-activity-sync.service.js', () => ({ loginActivitySync: { pullIfDue: pullLogins } }));
jest.unstable_mockModule('../../services/app-access-activity-sync.service.js', () => ({ appAccessActivitySync: { pullIfEnabledAndDue: jest.fn(async () => undefined) } }));
jest.unstable_mockModule('../../services/google-scope-grants.service.js', () => ({ googleScopeGrants: { checkIfDue: jest.fn(async () => undefined) } }));
jest.unstable_mockModule('../../services/user-snapshot.service.js', () => ({ userSnapshotService: { capture: jest.fn(async () => ({ success: true, snapshot: { id: 's' } })) } }));
jest.unstable_mockModule('../../services/cache.service.js', () => ({ cacheService: { invalidateDirectory: async (): Promise<void> => undefined, del: async (): Promise<void> => undefined } }));

const { db } = await import('../../database/connection.js');
const { syncScheduler } = await import('../../services/sync-scheduler.service.js');

/** What an organization chose: Helios owns the department, nothing syncs on its own, a delete keeps the Google account. */
const OWNERS = { job_title: 'google', department: 'helios', manager: 'google', mobile_phone: 'google', work_phone: 'google', location: 'google' }; // vocabulary-allow: the ownership field's own name
const CHOSEN = { interval_seconds: 3600, auto_sync_enabled: true, deletion_default: 'suspend', field_ownership: OWNERS };
const { location: _location, ...FIVE_OWNERS } = OWNERS;
const { deletion_default: _default, ...NO_DEFAULT } = CHOSEN;

const NOTHING_SHOWN: Record<string, unknown> = { interval_seconds: null, auto_sync_enabled: null, deletion_default: null, field_ownership: null, needs_saving: true };

/** Rows that cannot be read in full, and what the log names for each. */
const UNREADABLE: Array<[string, string, object]> = [
  ['a row in the previous shape', JSON.stringify({
    intervalSeconds: 3600, autoSyncEnabled: false, deletionDefault: 'keep',
    fieldOwnership: { jobTitle: 'helios', department: 'helios', manager: 'helios', mobilePhone: 'helios', workPhone: 'helios', location: 'helios' }, // vocabulary-allow: the previous names, in a row that is not read
  }), { unknown: ['intervalSeconds', 'autoSyncEnabled', 'deletionDefault', 'fieldOwnership'] }],
  ['a row without the deletion default', JSON.stringify(NO_DEFAULT), { missing: ['deletion_default'], unknown: [] }],
  ['a row without one field owner', JSON.stringify({ ...CHOSEN, field_ownership: FIVE_OWNERS }), { missing: ['field_ownership.location'], unknown: [] }],
  ['a row with a setting that is not known', JSON.stringify({ ...CHOSEN, colour: 'blue' }), { missing: [], unknown: ['colour'] }],
  ['a row with an owner of a field that is not known', JSON.stringify({ ...CHOSEN, field_ownership: { ...OWNERS, pager: 'google' } }), { unknown: ['field_ownership.pager'] }],
  ['a row with a value that is not valid', JSON.stringify({ ...CHOSEN, deletion_default: 'archive' }), { reason: expect.stringContaining('deletion_default') }],
  ['a row that is not a document', '[]', { missing: expect.arrayContaining(['interval_seconds', 'field_ownership.manager']) }],
  ['a row that is not JSON', '{', { reason: 'not a JSON document' }],
];

run('Sync settings that need saving again (real database)', () => {
  let app: Express;
  let owner = '';
  let pat = '';
  const BASE = '/api/v1/organization';
  const cookie = () => ({ Cookie: `session=${owner}` });
  const get = (path: string) => request(app).get(path).set(cookie());
  const put = (body: object) => request(app).put(`${BASE}/sync-settings`).set(cookie()).send(body);
  const post = (path: string) => request(app).post(path).set(cookie()).send({ organization_id: org });
  const store = async (value: string | null) => {
    await db.query(`DELETE FROM organization_settings WHERE organization_id = $1 AND key = 'sync_settings'`, [org]);
    if (value !== null) await db.query(`INSERT INTO organization_settings (organization_id, key, value) VALUES ($1, 'sync_settings', $2)`, [org, value]);
  };
  const stored = async () => (await db.query(`SELECT value FROM organization_settings WHERE organization_id = $1 AND key = 'sync_settings'`, [org])).rows[0]?.value;
  const fields = async () => (await db.query('SELECT job_title_name, department, work_phone FROM person_directory WHERE id = $1', [pat])).rows[0];
  const syncRecord = async () => (await db.query('SELECT sync_status, sync_error, last_sync_at FROM gw_credentials WHERE organization_id = $1', [org])).rows[0];
  const openFields = async () => (await db.query('SELECT field FROM user_field_drift WHERE user_id = $1 AND resolved_at IS NULL ORDER BY field', [pat])).rows.map((r: any) => r.field);
  const HELIOS = { job_title_name: 'Engineer', department: 'Research', work_phone: '100' };

  async function person(name: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email) VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, `${name}@${domain}`],
    );
    return id;
  }

  async function linked(name: string, googleId: string): Promise<string> {
    const { upsertPlatformAccount } = await import('../../lib/person-store.js');
    const id = await person(name);
    await upsertPlatformAccount({ organization_id: org, source: 'google_workspace', external_id: googleId, person_id: id, email: `${name}@${domain}` });
    return id;
  }

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner, createAccount } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Sync state test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    owner = await person('owner');
    await createAccount({ personId: owner, organizationId: org, email: `owner@${domain}`, status: 'active' });
    await bootstrapOwner(owner, org);
    pat = await linked('pat', '5000001');
    await db.query(
      `INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain, sync_status) VALUES ($1, 'k', $2, $3, 'completed')`,
      [org, `owner@${domain}`, domain],
    );
    await db.query(
      `INSERT INTO ms_credentials (organization_id, microsoft_tenant_id, client_id, client_secret_encrypted, is_active) VALUES ($1, 't', 'c', 's', true)`,
      [org],
    );
    app = express();
    app.use(express.json());
    app.use(BASE, (await import('../../routes/organization.routes.js')).default);
    app.use('/api/v1/google-workspace', (await import('../../routes/google-workspace.routes.js')).default);
    app.use('/api/v1/modules', (await import('../../routes/modules.routes.js')).default);
    app.use('/api/v1/microsoft', (await import('../../routes/microsoft.routes.js')).default);
  });

  beforeEach(async () => {
    const { updatePerson } = await import('../../lib/person-store.js');
    jest.clearAllMocks();
    google.getUsers.mockImplementation(async () => ({
      success: true,
      users: [
        { id: '5000001', primaryEmail: `pat@${domain}`, name: { givenName: 'pat', familyName: 'Test' }, organizations: [{ primary: true, title: 'Director', department: 'Sales' }], phones: [{ type: 'work', value: '200' }] },
      ],
    }));
    google.googleAccountExists.mockImplementation(async () => 'present');
    google.deleteUser.mockImplementation(async () => ({ success: true }));
    google.suspendUser.mockImplementation(async () => ({ success: true }));
    microsoft.initialize.mockImplementation(async () => false);
    fullSync.mockImplementation(async () => ({ success: true }));
    await updatePerson(pat, HELIOS);
    await db.query('DELETE FROM user_field_drift WHERE organization_id = $1', [org]);
  });

  afterAll(async () => {
    syncScheduler.stopAll();
    await db.close();
  });

  describe.each(UNREADABLE)('%s', (_name, value, logged) => {
    beforeEach(async () => { await store(value); });

    it('is answered as its own state, with no setting shown as chosen, and the log names what was not read', async () => {
      expect((await get(`${BASE}/sync-settings`)).body).toEqual({ data: NOTHING_SHOWN });
      expect(logger.warn.mock.calls).toEqual([[
        'The stored sync settings cannot be read in full; no sync runs until they are saved again',
        expect.objectContaining({ organizationId: org, ...logged }),
      ]]);
      const status = (await get(`${BASE}/sync-status`)).body.data;
      expect(status.schedule).toEqual({ ...NOTHING_SHOWN, scheduled: false, next_sync_at: null });
    });

    it('runs no automatic sync and refuses a manual one, and changes nothing', async () => {
      const before = await syncRecord();
      await syncScheduler.startOrganizationSync(org);
      expect(syncScheduler.getSchedule(org)).toEqual({ scheduled: false, next_sync_at: null });
      for (const path of ['google-workspace/sync-now', 'modules/google-workspace/sync', 'microsoft/sync']) {
        const res = await post(`/api/v1/${path}`);
        expect([path, res.status, res.body.error.code, res.body.error.message]).toEqual([
          path, 409, 'sync_settings_need_saving', expect.stringContaining('saved again'),
        ]);
      }
      const { microsoftSyncService } = await import('../../services/microsoft-sync.service.js');
      expect(await microsoftSyncService.syncAll(org)).toEqual({ success: false, message: expect.stringContaining('saved again') });
      for (const called of [google.getUsers, fullSync, microsoft.initialize, pullLogins]) expect(called).not.toHaveBeenCalled();
      expect(await fields()).toEqual(HELIOS);
      expect(await openFields()).toEqual([]);
      expect(await syncRecord()).toEqual(before);
    });

    it('a delete that names no action keeps the Google account; one that names it does as asked', async () => {
      const [kept, removed] = [await linked(`kept-${randomUUID()}`, `6${Date.now()}`), await linked(`gone-${randomUUID()}`, '5000002')];
      expect((await request(app).delete(`${BASE}/users/${kept}`).set(cookie()).send({})).status).toBe(200);
      expect([google.deleteUser.mock.calls, google.suspendUser.mock.calls]).toEqual([[], []]);
      expect((await db.query('SELECT status FROM person_directory WHERE id = $1', [kept])).rows[0].status).toBe('deleted');
      expect((await request(app).delete(`${BASE}/users/${removed}`).set(cookie()).send({ google_action: 'delete' })).status).toBe(200);
      expect(google.deleteUser.mock.calls).toEqual([[org, '5000002']]);
    });

    it('a partial save is refused with what is missing; a full save leaves the state', async () => {
      const partial = await put({ interval_seconds: 900, field_ownership: FIVE_OWNERS });
      expect([partial.status, partial.body.error.message]).toEqual([
        400, 'The sync settings have to be saved in full. Missing: auto_sync_enabled, deletion_default, field_ownership.location',
      ]);
      expect(await stored()).toBe(value);
      expect(syncScheduler.getSchedule(org).scheduled).toBe(false);

      expect((await put(CHOSEN)).body).toEqual({ data: { ...CHOSEN, needs_saving: false } });
      expect(JSON.parse(await stored())).toEqual(CHOSEN);
      expect((await get(`${BASE}/sync-settings`)).body.data).toEqual({ ...CHOSEN, needs_saving: false });
      expect((await get(`${BASE}/sync-status`)).body.data.schedule).toMatchObject({ needs_saving: false, scheduled: true, auto_sync_enabled: true });
      // The next sync follows the owners just saved, and a part can be saved again.
      expect((await post('/api/v1/google-workspace/sync-now')).status).toBe(200);
      expect(await fields()).toEqual({ job_title_name: 'Director', department: 'Research', work_phone: '200' });
      expect((await put({ interval_seconds: 1800 })).status).toBe(200);
      syncScheduler.stopOrganizationSync(org);
    });
  });

  describe('nothing stored', () => {
    beforeEach(async () => { await store(null); });

    it('the defaults apply: they are answered, syncs run, and a delete deletes in Google', async () => {
      expect((await get(`${BASE}/sync-settings`)).body.data).toEqual({
        interval_seconds: 900, auto_sync_enabled: true, deletion_default: 'delete', needs_saving: false,
        field_ownership: { ...OWNERS, department: 'google' },
      });
      await syncScheduler.startOrganizationSync(org);
      expect(syncScheduler.getSchedule(org).scheduled).toBe(true);
      syncScheduler.stopOrganizationSync(org);
      expect([google.getUsers.mock.calls.length, microsoft.initialize.mock.calls.length, pullLogins.mock.calls.length]).toEqual([1, 1, 1]);
      expect(await fields()).toEqual({ job_title_name: 'Director', department: 'Sales', work_phone: '200' });
      for (const path of ['google-workspace/sync-now', 'modules/google-workspace/sync', 'microsoft/sync']) expect([path, (await post(`/api/v1/${path}`)).status]).toEqual([path, 200]);
      const leaver = await linked(`leaver-${randomUUID()}`, '5000003');
      expect((await request(app).delete(`${BASE}/users/${leaver}`).set(cookie()).send({})).status).toBe(200);
      expect(google.deleteUser.mock.calls).toEqual([[org, '5000003']]);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('sync settings'), expect.anything());
    });

    it('a part of the settings can be saved', async () => {
      const res = await put({ deletion_default: 'suspend' });
      expect([res.status, res.body.data]).toEqual([200, expect.objectContaining({ interval_seconds: 900, deletion_default: 'suspend', needs_saving: false })]);
      syncScheduler.stopOrganizationSync(org);
    });
  });

  it('a sync closes the open differences about a field that is not a known one, and only those', async () => {
    await store(JSON.stringify(CHOSEN));
    await db.query(
      `INSERT INTO user_field_drift (organization_id, user_id, platform, field, helios_value, platform_value, owner)
       VALUES ($1, $2, 'google', 'pager', 'a', 'b', 'google'), ($1, $2, 'google', 'department', 'Research', 'Sales', 'helios')`,
      [org, pat],
    );
    expect((await post('/api/v1/google-workspace/sync-now')).status).toBe(200);
    expect(await openFields()).toEqual(['department']);
    expect((await get(`${BASE}/field-drift`)).body.data.map((d: any) => d.field)).toEqual(['department']);
  });

  it('organization stats answer the same names as the dashboard, for a connected platform and without one', async () => {
    const counts = { person_count: expect.any(Number), suspended_count: expect.any(Number), admin_count: expect.any(Number) };
    const { data } = (await get(`${BASE}/stats`)).body;
    expect(data).toEqual({
      google: { connected: true, ...counts, last_synced_at: expect.any(String) },
      microsoft: { connected: false, ...counts, last_synced_at: null, licenses: null },
      helios: { person_count: expect.any(Number), active_count: expect.any(Number) },
    });
    expect((await get(`/api/v1/google-workspace/organization-stats/${org}`)).body.data).toEqual(data);
    await db.query('DELETE FROM gw_credentials WHERE organization_id = $1', [org]);
    expect((await get(`${BASE}/stats`)).body.data.google).toEqual({ connected: false, person_count: 0, suspended_count: 0, admin_count: 0, last_synced_at: null });
  });
});
