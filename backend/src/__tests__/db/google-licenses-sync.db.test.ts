/**
 * Google Workspace licences, from Google's answers to the screens' replies,
 * against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * The real Google sync runs; only Google's HTTP client, the session, the cache
 * and the key encryption are stood in for. Every raw SQL statement that writes
 * or reads the licence columns runs here, so one left on a wrong name is an
 * error from the database or an empty value in a reply.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const other = randomUUID();
const tag = org.slice(0, 8);
const domain = `licences-${tag}.example`;

const session = (req: any, _res: any, next: any) => {
  req.user = { userId: randomUUID(), organizationId: org, role: 'admin', permissions: ['admin:full'] };
  next();
};
jest.unstable_mockModule('../../middleware/auth.js', () => ({
  authenticateToken: session, requireAuth: session, optionalAuth: session, requireEmployee: session,
  userFromSessionHeaders: async (): Promise<null> => null, currentSessionToken: async (): Promise<null> => null,
  isAdminRole: () => true,
}));
jest.unstable_mockModule('../../services/cache.service.js', () => ({
  cacheService: {
    remember: async (_k: string, f: () => Promise<unknown>) => f(),
    del: async (): Promise<void> => undefined,
    invalidateDirectory: async (): Promise<void> => undefined,
    keys: { dashboardStats: (o: string) => o, dashboardWidgets: (u: string) => u, recentActivity: (o: string) => o },
  },
}));
jest.unstable_mockModule('../../services/gw-credentials.js', () => ({
  decodeServiceAccountKey: () => ({ client_email: 'helios@project.example', private_key: 'not-a-key' }),
  encodeServiceAccountKey: (k: unknown) => JSON.stringify(k),
}));

/** Google's answers. Every call is counted, so "no Google call" can be asserted. */
const listForProduct = jest.fn<(p: any) => Promise<any>>();
const usageReport = jest.fn<(p: any) => Promise<any>>();
jest.unstable_mockModule('googleapis', () => ({
  google: {
    licensing: () => ({ licenseAssignments: { listForProduct, listForProductAndSku: listForProduct } }),
    admin: () => ({
      customerUsageReports: { get: usageReport },
      users: { list: async () => ({ data: {} }) }, groups: { list: async () => ({ data: {} }) }, orgunits: { list: async () => ({ data: {} }) },
    }),
    options: (): void => undefined,
  },
}));

const { db } = await import('../../database/connection.js');
const { googleWorkspaceService } = await import('../../services/google-workspace.service.js');
const { syncScheduler } = await import('../../services/sync-scheduler.service.js');
const { googleWorkspaceSyncService } = await import('../../services/google-workspace-sync.service.js');
const texts = await import('../../services/google-license-sync.service.js');
const { asLicenseSync, replaceReportedLicenses } = await import('../../lib/platform-licenses.js');
const { default: licenseRoutes } = await import('../../routes/licenses.routes.js');
const { default: dashboardRoutes } = await import('../../routes/dashboard.routes.js');
const { default: googleRoutes } = await import('../../routes/google-workspace.routes.js');

const app: Express = express();
app.use(express.json());
app.use('/licenses', licenseRoutes);
app.use('/dashboard', dashboardRoutes);
app.use('/google-workspace', googleRoutes);

const refused = (code: number, reason = 'forbidden', message = 'refused by Google') =>
  Object.assign(new Error(message), { code, response: { status: code, data: { error: { code, message, errors: [{ reason }] } } } });
/** Assignments per product: { 'Google-Apps': { '1010020020': 3 } }; an Error is thrown. */
let assigned: Record<string, Record<string, number> | Error> = {};
/** The report's `accounts:` totals, the day it is for, or an Error. */
let report: { date: string; totals: Record<string, number> } | null | Error = null;

const REPORT_DAY = '2026-12-19';
const sync = () => syncScheduler.syncOrganizationData(org);
const stored = async () => (await db.query(
  `SELECT external_id, name, seat_count, seats_assigned, seats_available, seat_count_reported_on::text AS seat_count_reported_on
     FROM platform_licenses WHERE organization_id = $1 AND source = 'google_workspace' ORDER BY external_id`, [org])).rows;
const overview = async () => (await request(app).get('/licenses')).body.data;
const card = async () => (await request(app).get('/dashboard/stats')).body.data.google.licenses;
const googleCalls = () => listForProduct.mock.calls.length + usageReport.mock.calls.length;

const ENTERPRISE = 'Google-Apps/1010020020';
const BUSINESS = 'Google-Apps/1010020025';

run('Google licences: sync, store, read (real database)', () => {
  beforeAll(async () => {
    for (const id of [org, other]) {
      await db.query('INSERT INTO organizations (id, name, domain) VALUES ($1, $2, $3)', [id, `Licences ${id.slice(0, 8)}`, `${id.slice(0, 8)}.example`]);
    }
    await db.query(
      `INSERT INTO organization_modules (organization_id, module_id, is_enabled)
       SELECT $1, id, true FROM modules WHERE slug = 'google_workspace'`, [org]);
    await db.query(
      `INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain) VALUES ($1, 'sealed', $2, $3)`,
      [org, `admin@${domain}`, domain]);
    // Rows Google's sync for this organization must leave alone.
    await asLicenseSync('microsoft_365', async () => {
      await db.query(`INSERT INTO platform_licenses (organization_id, source, external_id, name, last_synced_at) VALUES ($1, 'microsoft_365', 'ms-sku', 'A Microsoft licence', now())`, [org]);
    });
    await asLicenseSync('google_workspace', async () => {
      await db.query(`INSERT INTO platform_licenses (organization_id, source, external_id, name, last_synced_at) VALUES ($1, 'google_workspace', $2, 'Another organization', now())`, [other, BUSINESS]);
    });
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(googleWorkspaceService, 'getUsers').mockImplementation(async () => ({ success: true, users: [] }) as any);
    assigned = {};
    report = { date: REPORT_DAY, totals: {} };
    listForProduct.mockReset().mockImplementation(async ({ productId }) => {
      const a = assigned[productId] ?? {};
      if (a instanceof Error) throw a;
      return { data: { items: Object.entries(a).flatMap(([skuId, n]) =>
        Array.from({ length: n }, (_, i) => ({ productId, skuId, skuName: `Google's name for ${skuId}`, userId: `u${i}@${domain}` }))) } };
    });
    usageReport.mockReset().mockImplementation(async () => {
      if (report instanceof Error) throw report;
      if (!report) return { data: { warnings: [{ code: '200' }] } };
      return { data: { usageReports: [{ date: report.date, parameters: [
        { name: 'accounts:num_users', intValue: '9' },
        ...Object.entries(report.totals).map(([k, v]) => ({ name: `accounts:${k}`, intValue: String(v) })),
      ] }] } };
    });
  });

  afterAll(async () => {
    await db.close();
  });

  it('before the first sync: an empty list that says so, not invented editions, and no Google call', async () => {
    const data = await overview();
    expect(data.licenses.filter((l: any) => l.source === 'google_workspace')).toEqual([]);
    expect(data.google_workspace_sync).toEqual({ status: 'never', last_synced_at: null, error: null });
    expect(await card()).toMatchObject({ used: null, total: null, seats_assigned: null, sync: { status: 'never' } });
    expect(googleCalls()).toBe(0);
  });

  it("stores assignments, Google's total and the report's own date", async () => {
    assigned = { 'Google-Apps': { '1010020020': 3, '1010020025': 2, 'new-sku': 1 } };
    report = { date: REPORT_DAY, totals: { gsuite_enterprise_total_licenses: 10, vault_total_licenses: 4, gsuite_basic_total_licenses: 0 } };
    await sync();
    const none: Record<string, unknown> = { seat_count: null, seats_available: null, seat_count_reported_on: null };
    expect(await stored()).toEqual([
      { external_id: ENTERPRISE, name: 'Google Workspace Enterprise Plus', seat_count: 10, seats_assigned: 3, seats_available: 7, seat_count_reported_on: REPORT_DAY },
      { external_id: BUSINESS, name: 'Google Workspace Business Plus', seats_assigned: 2, ...none },
      // The report's Vault total makes no row: nobody is listed as holding it.
      { external_id: 'Google-Apps/new-sku', name: "Google's name for new-sku", seats_assigned: 1, ...none },
    ]);

    const before = googleCalls();
    const data = await overview();
    expect(data.google_workspace_sync).toEqual({ status: 'completed', last_synced_at: expect.any(String), error: null });
    expect(data.summary).toEqual({ total: 4, google_workspace: 3, microsoft_365: 1 });
    const enterprise = data.licenses.find((l: any) => l.external_id === ENTERPRISE);
    expect(enterprise).toEqual({
      id: expect.any(String), source: 'google_workspace', external_id: ENTERPRISE, name: 'Google Workspace Enterprise Plus',
      sku_code: null, seat_unit: 'seat', seat_count: 10, seats_assigned: 3, seats_available: 7,
      seat_count_reported_on: REPORT_DAY, last_synced_at: expect.any(String), features: [],
    });
    const one = await request(app).get(`/licenses/${enterprise.id}`);
    expect([one.status, one.body.data.seat_count_reported_on]).toEqual([200, REPORT_DAY]);
    expect((await request(app).get('/licenses/not-a-stored-id')).status).toBe(404);
    expect(googleCalls()).toBe(before);
  });

  it('the dashboard card: a total only when every edition has one; the entered limit stays apart', async () => {
    // From the last sync: three editions, one with a total.
    expect(await card()).toMatchObject({ used: 6, total: null, seat_count_reported_on: null, sku_name: null, seats_assigned: 6, admin_limit: null });

    await db.query(
      `INSERT INTO organization_settings (organization_id, key, value) VALUES ($1, 'license_limits', $2)`,
      [org, JSON.stringify({ google: 8, microsoft: null })]);
    assigned = { 'Google-Apps': { '1010020020': 3 }, 'Google-Vault': { 'Google-Vault': 1 } };
    report = { date: REPORT_DAY, totals: { gsuite_enterprise_total_licenses: 10 } };
    await sync();
    const before = googleCalls();
    expect(await card()).toEqual({
      used: 3, total: 10, seat_count_reported_on: REPORT_DAY, sku_name: 'Google Workspace Enterprise Plus', seats_assigned: 3, admin_limit: 8,
      sync: { status: 'completed', last_synced_at: expect.any(String), error: null },
    });
    expect(googleCalls()).toBe(before);
  });

  it('a licence Google no longer reports is removed; other sources and organizations keep theirs', async () => {
    assigned = { 'Google-Apps': { '1010020025': 1 } };
    await sync();
    expect((await stored()).map((r: any) => r.external_id)).toEqual([BUSINESS]);
    expect((await db.query(`SELECT 1 FROM platform_licenses WHERE organization_id = $1`, [other])).rowCount).toBe(1);
    expect((await db.query(`SELECT 1 FROM platform_licenses WHERE organization_id = $1 AND source = 'microsoft_365'`, [org])).rowCount).toBe(1);
  });

  it('a reported total of 0 for a licence people hold is no total', async () => {
    assigned = { 'Google-Apps': { '1010020020': 5 } };
    report = { date: REPORT_DAY, totals: { gsuite_enterprise_total_licenses: 0 } };
    await sync();
    expect((await stored())[0]).toMatchObject({ seat_count: null, seats_assigned: 5, seats_available: null, seat_count_reported_on: null });
    expect(await card()).toMatchObject({ used: 5, total: null });
  });

  it.each<[string, Error | null, string]>([
    ['refused', refused(403, 'insufficientPermissions'), texts.totalsUnread('permission')],
    ['not answered', refused(503), texts.totalsUnread(null)],
    ['empty for every day', null, texts.TOTALS_NO_REPORT],
  ])('usage report %s: totals blank, assignments still stored', async (_case, answer, sentence) => {
    assigned = { 'Google-Apps': { '1010020020': 3 } };
    report = { date: REPORT_DAY, totals: { gsuite_enterprise_total_licenses: 10 } };
    await sync();
    report = answer;
    assigned = { 'Google-Apps': { '1010020020': 4 } };
    await sync();
    expect(await stored()).toEqual([
      { external_id: ENTERPRISE, name: 'Google Workspace Enterprise Plus', seat_count: null, seats_assigned: 4, seats_available: null, seat_count_reported_on: null },
    ]);
    expect((await overview()).google_workspace_sync).toMatchObject({ status: 'partial', error: sentence });
  });

  it('more assigned than the older total: no number is claimed as available', async () => {
    assigned = { 'Google-Apps': { '1010020020': 12 } };
    report = { date: REPORT_DAY, totals: { gsuite_enterprise_total_licenses: 10 } };
    await sync();
    expect((await stored())[0]).toMatchObject({ seat_count: 10, seats_assigned: 12, seats_available: null });
  });

  it.each<[string, Error, string]>([
    ['not found', refused(404, 'notFound', 'text only Google would say'), texts.licensesUnread(null)],
    ['no permission', refused(403, 'insufficientPermissions', 'text only Google would say'), texts.licensesUnread('permission')],
    ['too many requests', refused(403, 'rateLimitExceeded', 'text only Google would say'), texts.licensesUnread('rate_limited')],
    ['API turned off', refused(403, 'accessNotConfigured', 'text only Google would say'), texts.licensesUnread('api_disabled')],
  ])('a failing Licensing API (%s) invents nothing and keeps the last licences with their time', async (_case, answer, sentence) => {
    const rows = await stored();
    const at = (await overview()).google_workspace_sync.last_synced_at;
    expect(rows).toHaveLength(1);
    assigned = { 'Google-Apps': answer };
    await sync();
    const data = await overview();
    expect(await stored()).toEqual(rows);
    expect(data.google_workspace_sync).toEqual({ status: 'failed', last_synced_at: at, error: sentence });
    expect(JSON.stringify(data)).not.toContain('text only Google would say');
    // The directory sync itself is not failed by it.
    const module = await db.query(
      `SELECT om.last_sync_at FROM organization_modules om JOIN modules m ON m.id = om.module_id WHERE om.organization_id = $1 AND m.slug = 'google_workspace'`, [org]);
    expect(module.rows[0].last_sync_at).not.toBeNull();
  });

  it.each([500, 404])('one product not read (%s): its row stays as it was, the others are brought up to date', async (code) => {
    assigned = { 'Google-Apps': { '1010020025': 1 }, 'Google-Vault': { 'Google-Vault': 2 } };
    report = { date: '2026-12-18', totals: { vault_total_licenses: 9 } };
    await sync();
    // The newer report's Vault total must not reach a row whose holders were not read.
    report = { date: REPORT_DAY, totals: { vault_total_licenses: 40 } };
    assigned = { 'Google-Apps': { '1010020020': 1 }, 'Google-Vault': refused(code) };
    await sync();
    expect((await stored()).map((r: any) => [r.external_id, r.seats_assigned])).toEqual([[ENTERPRISE, 1], ['Google-Vault/Google-Vault', 2]]);
    expect((await stored())[1]).toMatchObject({ seat_count: 9, seats_assigned: 2, seats_available: 7, seat_count_reported_on: '2026-12-18' });
    const { status, error } = (await overview()).google_workspace_sync;
    expect([status, error]).toEqual(['partial', expect.stringContaining('Google Vault')]);
  });

  it('the sync run from the Modules page stores the licences too', async () => {
    assigned = { 'Google-Apps': { '1010020025': 3 } };
    const result = await googleWorkspaceSyncService.performFullSync(org, domain, `admin@${domain}`, { client_email: 'x', private_key: 'x' });
    expect(result).toMatchObject({ success: true });
    expect((await stored()).map((r: any) => [r.external_id, r.seats_assigned])).toEqual([[BUSINESS, 3]]);
  });

  it('two syncs at once wait for each other: no deadlock', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      external_id: `Google-Apps/sku-${String(i).padStart(2, '0')}`, name: `SKU ${i}`, sku_code: null as string | null,
      seat_count: null as number | null, seats_assigned: i, seats_available: null as number | null, service_plans: [] as unknown[], raw_data: null as unknown,
    }));
    for (let round = 0; round < 5; round++) {
      await Promise.all([rows, [...rows].reverse(), rows, [...rows].reverse()].map((r) => replaceReportedLicenses(org, 'google_workspace', r)));
    }
    expect(await stored()).toHaveLength(60);
  });

  it('a disconnect that cannot remove the licences says so, and still disconnects', async () => {
    jest.spyOn(texts.googleLicenseSyncService, 'forgetLicenses').mockRejectedValue(new Error('database text'));
    const res = await request(app).post(`/google-workspace/disconnect/${org}`).send({});
    expect([res.status, res.body.error.code]).toEqual([502, 'partially_applied']);
    expect(res.body.error.message).toMatch(/licences could not be removed/);
    expect(res.body.error.details.failed_steps).toEqual(['google_licences']);
    expect(JSON.stringify(res.body)).not.toContain('database text');
    const module = await db.query(
      `SELECT om.is_enabled FROM organization_modules om JOIN modules m ON m.id = om.module_id WHERE om.organization_id = $1 AND m.slug = 'google_workspace'`, [org]);
    expect(module.rows[0].is_enabled).toBe(false);
  });

  it('disconnecting Google removes its licences and how their sync went', async () => {
    const res = await request(app).post(`/google-workspace/disconnect/${org}`).send({});
    expect(res.status).toBe(200);
    expect(await stored()).toEqual([]);
    const cred = await db.query(`SELECT licenses_sync_status, licenses_sync_error, licenses_last_synced_at FROM gw_credentials WHERE organization_id = $1`, [org]);
    for (const row of cred.rows) expect(row).toEqual({ licenses_sync_status: null, licenses_sync_error: null, licenses_last_synced_at: null });
    expect((await db.query(`SELECT 1 FROM platform_licenses WHERE organization_id = $1`, [other])).rowCount).toBe(1);
  });
});
