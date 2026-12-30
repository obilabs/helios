/**
 * The synced copies of the two directories use the shared vocabulary
 * (`gw_synced_users.job_title_name`, `ms_synced_users.job_title_name`,
 * `ms_credentials.microsoft_tenant_id`), against a real database (CI "Seed
 * Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that
 * database.
 *
 * Every raw SQL statement that writes or reads those columns runs here, through
 * the real sync, proxy and routes: a statement left on an old column name is an
 * error from the database, and a value written under one name and read under
 * another comes back empty. Only the session, the encryption and the two
 * providers' answers are stood in for.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const org = randomUUID();
const actor = randomUUID();
const tag = org.slice(0, 8);
const domain = `copies-${tag}.example`;
const mail = (name: string) => `${name}@${domain}`;

const session = (req: any, _res: any, next: any) => {
  req.user = {
    userId: actor, email: mail('admin'), organizationId: org, role: 'admin', permissions: ['admin:full'],
    isAdmin: true, isEmployee: true,
  };
  next();
};
jest.unstable_mockModule('../../middleware/auth.js', () => ({
  authenticateToken: session,
  requireAuth: session,
  requireEmployee: (_req: any, _res: any, next: any) => next(),
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../../services/encryption.service.js', () => ({
  encryptionService: {
    encrypt: async (text: string) => `sealed:${text}`,
    decrypt: async (text: string) => text.replace('sealed:', ''),
  },
}));
/** Microsoft's answers to the relay. */
const BEN = '5b0e7c1a-0000-4000-8000-00000000be17';
const graphCall = jest.fn<(config: any) => Promise<any>>();
const graphPost = jest.fn<(url: string, body: any) => Promise<any>>();
jest.unstable_mockModule('axios', () => ({
  default: Object.assign((config: any): Promise<any> => graphCall(config), { post: graphPost }),
}));

const { db } = await import('../../database/connection.js');
const { microsoftGraphService } = await import('../../services/microsoft-graph.service.js');
const { microsoftSyncService } = await import('../../services/microsoft-sync.service.js');
const { userSyncService } = await import('../../services/user-sync.service.js');
const { googleWorkspaceSyncService } = await import('../../services/google-workspace-sync.service.js');
const { executeDataQueryTool } = await import('../../knowledge/tools/query-data.tool.js');

type Row = Record<string, any>;
const OLD_TITLES = ['jobTitle', 'job_title']; // vocabulary-allow: the old names, which no reply may carry

const graphUser = (id: string, name: string, title: string): Row => ({
  id,
  userPrincipalName: mail(name),
  displayName: `${name} Test`,
  givenName: name,
  surname: 'Test',
  mail: mail(name),
  jobTitle: title, // vocabulary-allow: Microsoft Graph user field
  department: 'Operations',
  officeLocation: 'Room 4',
  mobilePhone: '+1 555 0100', // vocabulary-allow: Microsoft Graph user field
  businessPhones: ['+1 555 0101'],
  accountEnabled: true,
  assignedLicenses: [],
});

const googleUser = (id: string, name: string, title: string): Row => ({
  id,
  primaryEmail: mail(name),
  name: { givenName: name, familyName: 'Test', fullName: `${name} Test` },
  organizations: [{ title, department: 'Finance', primary: true }],
  orgUnitPath: '/Staff',
  suspended: false,
});

run('the synced copies of Google and Microsoft users (real database)', () => {
  let app: Express;
  const M = '/api/v1/microsoft';
  const GRAPH = `${M}/graph/v1.0`;

  const msRow = async (id: string): Promise<Row> =>
    (await db.query('SELECT * FROM ms_synced_users WHERE organization_id = $1 AND ms_id = $2', [org, id])).rows[0];
  const gwRow = async (id: string): Promise<Row> =>
    (await db.query('SELECT * FROM gw_synced_users WHERE organization_id = $1 AND google_id = $2', [org, id])).rows[0];
  const hasNoOldName = (value: unknown) => {
    for (const old of OLD_TITLES) expect(JSON.stringify(value)).not.toContain(`"${old}"`);
  };
  const syncMicrosoft = async (users: Row[]) => {
    jest.spyOn(microsoftGraphService, 'listUsers').mockResolvedValue(users as any);
    return microsoftSyncService.syncUsers(org);
  };
  const syncGoogle = async (users: Row[]) =>
    (googleWorkspaceSyncService as any).syncUsers({ users: { list: async () => ({ data: { users } }) } }, org, domain);

  beforeAll(async () => {
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Synced copies test', $2)`, [org, domain]);
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email) VALUES ($1, $2, 'staff', 'Admin', 'Test', $3)`,
      [actor, org, mail('admin')],
    );
    // The relay's target rule reads the caller's role from the database.
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner, createAccount } = await import('../../lib/accounts.js');
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    await createAccount({ personId: actor, organizationId: org, email: mail('admin'), status: 'active' });
    await bootstrapOwner(actor, org);
    await db.query(
      `INSERT INTO organization_modules (organization_id, module_id, is_enabled)
       SELECT $1, id, true FROM modules WHERE slug = 'google_workspace'`,
      [org],
    );
    const load = async (path: string) => ((await import(path)) as { default: Router }).default;
    app = express();
    app.use(express.json());
    app.use(await load('../../middleware/microsoft-transparent-proxy.js'));
    app.use(M, await load('../../routes/microsoft.routes.js'));
    app.use('/api/v1/modules', await load('../../routes/modules.routes.js'));
    app.use('/api/v1/google-workspace', await load('../../routes/google-workspace.routes.js'));
    app.use('/api/v1/organization', await load('../../routes/organization.routes.js'));
  });

  beforeEach(() => {
    graphPost.mockResolvedValue({ data: { access_token: 'token', expires_in: 3600 } });
  });

  afterAll(async () => {
    await db.close();
  });

  describe('the Microsoft connection', () => {
    const body = { microsoft_tenant_id: `tenant-${tag}`, client_id: 'app', client_secret: 'secret' };

    it.each(['connect', 'test'])('%s refuses the old names of the tenant ID, naming the new one', async (route) => {
      const probe = jest.spyOn(microsoftGraphService, 'testConnection');
      for (const old of ['tenantId', 'tenant_id']) { // vocabulary-allow: the retired names, quoted to prove they are refused
        const res = await request(app).post(`${M}/${route}`).send({ [old]: 't', client_id: 'app', client_secret: 'secret' });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatchObject({ code: 'invalid_request', message: `${old} is no longer accepted; use microsoft_tenant_id.` });
      }
      expect(probe).not.toHaveBeenCalled();
    });

    it('connect stores microsoft_tenant_id, and the Graph client is made with it', async () => {
      jest.spyOn(microsoftGraphService, 'testConnection').mockResolvedValue({ success: true, message: 'ok' } as any);
      jest.spyOn(microsoftSyncService, 'syncAll').mockResolvedValue({ success: true } as any);
      const createClient = jest.spyOn(microsoftGraphService as any, 'createClient').mockReturnValue({});

      // Twice: the first call inserts the row, the second updates it.
      expect((await request(app).post(`${M}/connect`).send({ ...body, microsoft_tenant_id: 'first' })).status).toBe(200);
      expect((await request(app).post(`${M}/connect`).send(body)).status).toBe(200);
      const stored = await db.query('SELECT microsoft_tenant_id FROM ms_credentials WHERE organization_id = $1', [org]);
      expect(stored.rows).toEqual([{ microsoft_tenant_id: body.microsoft_tenant_id }]);

      createClient.mockClear();
      expect(await microsoftGraphService.initialize(org)).toBe(true);
      expect(createClient).toHaveBeenCalledWith({ microsoftTenantId: body.microsoft_tenant_id, clientId: 'app', clientSecret: 'secret' });
    });
  });

  describe('Microsoft users', () => {
    it('the sync writes the copy, a change updates it, and every list shows it', async () => {
      expect(await syncMicrosoft([graphUser('ms-ana', 'ana', 'Analyst')])).toMatchObject({ created: 1 });
      expect(await msRow('ms-ana')).toMatchObject({
        upn: mail('ana'), given_name: 'ana', job_title_name: 'Analyst', department: 'Operations', office_location: 'Room 4',
        mobile_phone: '+1 555 0100', business_phones: ['+1 555 0101'], is_account_enabled: true,
      });
      expect(await syncMicrosoft([graphUser('ms-ana', 'ana', 'Lead Analyst')])).toMatchObject({ updated: 1 });

      const list = await request(app).get(`${M}/users`);
      expect(list.status).toBe(200);
      expect(list.body.data).toEqual([expect.objectContaining({ upn: mail('ana'), job_title_name: 'Lead Analyst' })]);
      hasNoOldName(list.body);
      const one = await request(app).get(`${M}/users/${list.body.data[0].id}`);
      expect(one.status).toBe(200);
      expect(one.body.data.job_title_name).toBe('Lead Analyst');
      // raw_data is Microsoft's own object, as Graph sent it.
      hasNoOldName({ ...one.body.data, raw_data: null });
    });

    it('a group shows its members with their titles', async () => {
      const group = (await db.query(
        `INSERT INTO ms_synced_groups (organization_id, ms_id, display_name) VALUES ($1, 'ms-team', 'Team') RETURNING id`, [org],
      )).rows[0].id;
      await db.query('INSERT INTO ms_group_memberships (organization_id, group_id, user_id) VALUES ($1, $2, $3)', [org, group, (await msRow('ms-ana'))['id']]);
      const res = await request(app).get(`${M}/groups/${group}`);
      expect(res.status).toBe(200);
      expect(res.body.data.members).toEqual([expect.objectContaining({ email: mail('ana'), job_title_name: 'Lead Analyst' })]);
      hasNoOldName(res.body);
    });

    it('filing the accounts into the directory carries the title to the person', async () => {
      expect(await userSyncService.reconcileMicrosoftUsersToOrgUsers(org)).toMatchObject({ created: 1 });
      const person = await db.query('SELECT job_title_name, mobile_phone FROM person_directory WHERE organization_id = $1 AND microsoft_365_id = $2', [org, 'ms-ana']);
      expect(person.rows).toEqual([{ job_title_name: 'Lead Analyst', mobile_phone: '+1 555 0100' }]);
    });

    it('a guest account is recorded as one, a member account is not', async () => {
      const guest = { ...graphUser('ms-gus', 'gus', 'Advisor'), userType: 'Guest' }; // vocabulary-allow: Microsoft Graph user field
      await syncMicrosoft([graphUser('ms-ana', 'ana', 'Lead Analyst'), guest]);
      await userSyncService.reconcileMicrosoftUsersToOrgUsers(org);
      const accounts = await db.query(
        `SELECT external_id, is_guest_account FROM platform_accounts
          WHERE organization_id = $1 AND source = 'microsoft_365' ORDER BY external_id`,
        [org],
      );
      expect(accounts.rows).toEqual([
        { external_id: 'ms-ana', is_guest_account: false },
        { external_id: 'ms-gus', is_guest_account: true },
      ]);
    });

    it('the relay writes the copy when a user is made, changed and listed, signing in with the stored tenant ID', async () => {
      graphCall.mockResolvedValueOnce({ status: 201, headers: {}, data: graphUser(BEN, 'ben', 'Engineer') });
      const made = await request(app).post(`${GRAPH}/users`).send({ displayName: 'ben Test' });
      expect([made.status, made.body.error]).toEqual([201, undefined]);
      expect(graphPost.mock.calls[0]?.[0]).toBe(`https://login.microsoftonline.com/tenant-${tag}/oauth2/v2.0/token`);
      await expectSoon(() => msRow(BEN), { job_title_name: 'Engineer', mobile_phone: '+1 555 0100' });

      // The account is not linked to anyone, so it is read before it is changed.
      graphCall.mockResolvedValueOnce({ status: 200, headers: {}, data: graphUser(BEN, 'ben', 'Engineer') });
      graphCall.mockResolvedValueOnce({ status: 200, headers: {}, data: graphUser(BEN, 'ben', 'Staff Engineer') });
      expect((await request(app).patch(`${GRAPH}/users/${BEN}`).send({ department: 'Operations' })).status).toBe(200);
      await expectSoon(() => msRow(BEN), { job_title_name: 'Staff Engineer' });

      graphCall.mockResolvedValueOnce({ status: 200, headers: {}, data: { value: [graphUser(BEN, 'ben', 'Principal Engineer')] } });
      expect((await request(app).get(`${GRAPH}/users`)).status).toBe(200);
      await expectSoon(() => msRow(BEN), { job_title_name: 'Principal Engineer' });
    });

    it("the assistant's Microsoft user query reads the copy", async () => {
      const found = await executeDataQueryTool('query_ms365_users', org, { search: 'ben' });
      expect(found).toContain(mail('ben'));
      expect(found).not.toContain(mail('ana'));
      expect(found).toContain('**Showing 1 of 1 users:**');
      expect(await executeDataQueryTool('query_ms365_users', org, { filter: 'disabled' })).toMatch(/No .*users/i);
      expect(await executeDataQueryTool('query_ms365_users', org, { countOnly: true })).toMatch(/Active[^0-9]*3/i);
    });
  });

  describe('Google users', () => {
    it('the sync writes the copy, a change updates it, and every list shows it', async () => {
      await syncGoogle([googleUser('g-cat', 'cat', 'Buyer')]);
      expect(await gwRow('g-cat')).toMatchObject({ job_title_name: 'Buyer', department: 'Finance' });
      await syncGoogle([googleUser('g-cat', 'cat', 'Head Buyer')]);
      expect(await gwRow('g-cat')).toMatchObject({ job_title_name: 'Head Buyer' });

      for (const path of [
        '/api/v1/modules/google-workspace/users',
        `/api/v1/google-workspace/cached-users/${org}`,
        '/api/v1/organization/users/google-only',
      ]) {
        const res = await request(app).get(path);
        expect([path, res.status]).toEqual([path, 200]);
        expect(res.body.data).toEqual([expect.objectContaining({ email: mail('cat'), job_title_name: 'Head Buyer' })]);
        hasNoOldName(res.body);
      }
    });

    it("a person's Google details show the title from the copy", async () => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email) VALUES ($1, $2, 'staff', 'Cat', 'Test', $3)`,
        [id, org, mail('cat')],
      );
      const res = await request(app).get('/api/v1/organization/users/details?limit=100');
      expect(res.status).toBe(200);
      const cat = res.body.data.find((p: Row) => p['id'] === id);
      expect(cat.google).toMatchObject({ google_id: 'g-cat', job_title_name: 'Head Buyer' });
    });
  });

  /** The relay answers before it writes the copy, so look again for a moment. */
  async function expectSoon(read: () => Promise<Row>, wanted: Row): Promise<void> {
    for (let i = 0; i < 40; i++) {
      const row = (await read()) ?? {};
      if (Object.entries(wanted).every(([k, v]) => row[k] === v)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await read()).toMatchObject(wanted);
  }
});
