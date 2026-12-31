/**
 * The person routes of /organization/users (7b-4b) in @obilabs/core's reply
 * shapes, against a real database (CI "Seed Schema Contract" job). Skipped
 * unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Core endpoints served (Helios path -> core endpoint):
 *   GET    /organization/users                  people.list
 *   GET    /organization/users/:id              people.get
 *   POST   /organization/users                  people.create
 *   PUT    /organization/users/:id              people.update
 *   DELETE /organization/users/:id              people.delete
 *   PATCH  /organization/users/:id/restore      people.restore
 * Helios's own fields: GET /users/details, GET /users/:id/details; Google
 * accounts no person holds: GET /users/google-only.
 *
 * Google Workspace is stubbed (spies on the one service object), so the
 * routes' success paths run too. No reply, success or error, for an owner, a
 * technician or a reader, carries a stored secret or what Google answered.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';
import { errorReply, parseCoreReply } from '@obilabs/core';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const org = randomUUID();
const otherOrg = randomUUID();
const tag = org.slice(0, 8);
let googleAccounts = 0;
/** A Google account id: digits, never the same twice. */
const googleId = () => `4${Date.now()}${String(++googleAccounts).padStart(7, '0')}`;
const linkedGoogleId = googleId();
const domain = `people-${tag}.example`;

jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  googleSignInActive: () => false,
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
        if (!id) return null;
        return { user: { id, email: `${id}@${domain}`, organizationId: org }, session: { token: `t-${id}` } };
      },
    },
  },
}));
// No mail leaves the test.
jest.unstable_mockModule('../../services/password-setup.service.js', () => ({
  PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'queued', queueId: 'q-1', reason: 'not_configured' })) },
}));

const { db } = await import('../../database/connection.js');
const { googleWorkspaceService } = await import('../../services/google-workspace.service.js');
const { userSnapshotService } = await import('../../services/user-snapshot.service.js');

/** Stored secrets planted for this organization; none may appear in a reply. */
const SECRETS = {
  serviceAccountKey: `{"type":"service_account","fixture":"sak-${tag}"}`,
  clientSecret: `ms-client-secret-${tag}`,
  accessToken: `ms-access-token-${tag}`,
  emailEnvelope: `email-envelope-fixture-${tag}`,
  setupToken: `setup-token-fixture-${tag}`,
  setupTokenHash: `${tag}${'b'.repeat(54)}`,
  /** What the Google stub answers when it refuses: never shown to a caller. */
  googleText: `google-said-${tag}`,
  /** A password sent to create: never echoed. */
  password: `Pw-${tag}-secret!`,
};
const SECRET_FIELDS = /service_account_key|client_secret|access_token|config_envelope|private_key|token_hash|password_hash|secret_envelope|"password"/i;

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Row = Record<string, unknown>;

run('/organization/users person routes on core reply shapes (real database)', () => {
  const ids = { owner: '', tech: '', reader: '', ana: '', ben: '', cleo: '', linked: '', elsewhere: '' };
  const refs = { job_title_id: '', department: '' };
  let app: Express;
  const as = (who: string) => ({ Cookie: `session=${who}` });
  const BASE = '/api/v1/organization';
  const seen: string[] = [];
  const google = { refuse: false };

  async function call(method: Method, path: string, who: string, body?: object) {
    const r = request(app)[method](`${BASE}${path}`).set(as(who));
    const res = body === undefined ? await r : await r.send(body);
    seen.push(res.text ?? JSON.stringify(res.body));
    return res;
  }
  const code = (body: unknown) => errorReply.parse(body).error.code;

  async function person(name: string, o: { orgId?: string; account?: boolean; extra?: Row } = {}): Promise<string> {
    const id = randomUUID();
    const orgId = o.orgId ?? org;
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email, job_title_id, department_id, reports_to_id)
       VALUES ($1, $2, 'staff', $3, 'Test', $4, $5, $6, $7)`,
      [id, orgId, name, `${name}@${domain}`, o.extra?.job_title_id ?? null, o.extra?.department_id ?? null, o.extra?.reports_to_id ?? null],
    );
    if (o.account !== false) {
      const { createAccount } = await import('../../lib/accounts.js');
      await createAccount({ personId: id, organizationId: orgId, email: `${name}@${domain}`, status: 'active' });
    }
    return id;
  }

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    const { upsertPlatformAccount, updatePerson } = await import('../../lib/person-store.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'People test', $2)`, [org, domain]);
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Another org', $2)`, [otherOrg, `other-${domain}`]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    await db.query(
      `INSERT INTO organization_modules (organization_id, module_id, is_enabled)
       SELECT $1, id, true FROM modules WHERE slug = 'google_workspace'`,
      [org],
    );
    refs.job_title_id = (await db.query(`INSERT INTO job_titles (organization_id, name) VALUES ($1, 'Engineer') RETURNING id`, [org])).rows[0].id;
    refs.department = (await db.query(`INSERT INTO departments (organization_id, name) VALUES ($1, 'Platform') RETURNING id`, [org])).rows[0].id;

    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.tech = await person('tech');
    await setBuiltInRole(ids.tech, 'technician', ids.owner);
    ids.reader = await person('reader');
    await setBuiltInRole(ids.reader, 'reader', ids.owner);
    ids.ana = await person('ana', { extra: { job_title_id: refs.job_title_id, department_id: refs.department } });
    ids.ben = await person('ben', { extra: { reports_to_id: ids.ana } });
    ids.cleo = await person('cleo', { account: false });
    await updatePerson(ids.ana, { alternate_email: `ana.home@other-${domain}` } as any);
    ids.linked = await person('linked');
    await upsertPlatformAccount({
      organization_id: org, source: 'google_workspace', external_id: linkedGoogleId, person_id: ids.linked, email: `linked@${domain}`,
    });
    ids.elsewhere = await person('elsewhere', { orgId: otherOrg });

    // Google accounts in the directory cache: one held by "linked", one by nobody.
    await db.query(
      `INSERT INTO gw_synced_users (organization_id, google_id, email, given_name, family_name, full_name, is_suspended, org_unit_path)
       VALUES ($1, $2, $3, 'Linked', 'Test', 'Linked Test', false, '/Staff/Platform'),
              ($1, $4, $5, 'Shared', 'Box', 'Shared Box', false, '/Shared')`,
      [org, linkedGoogleId, `linked@${domain}`, `g-only-${tag}`, `shared@${domain}`],
    );

    // Secrets.
    await db.query(
      `INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain, sync_status)
       VALUES ($1, $2, $3, $4, 'completed')`,
      [org, SECRETS.serviceAccountKey, `owner@${domain}`, domain],
    );
    await db.query(
      `INSERT INTO ms_credentials (organization_id, microsoft_tenant_id, client_id, client_secret_encrypted, access_token_encrypted)
       VALUES ($1, 'tenant', 'client', $2, $3)`,
      [org, SECRETS.clientSecret, SECRETS.accessToken],
    );
    await db.query(
      `INSERT INTO email_settings (organization_id, provider, config_envelope, from_address)
       VALUES ($1, 'smtp', $2, $3)`,
      [org, SECRETS.emailEnvelope, `helios@${domain}`],
    );
    for (const [n, who] of [ids.ana, ids.ben].entries()) {
      await db.query(
        `INSERT INTO password_setup_tokens (account_id, token, token_hash, expires_at)
         VALUES ($1, $2, $3, now() + interval '1 day')`,
        // token_hash is 64 characters and unique: the fixture's 62 plus the row's number.
        [who, `${SECRETS.setupToken}-${who}`, `${SECRETS.setupTokenHash}0${n}`],
      );
    }

    // Google Workspace, stubbed: success unless told to refuse, and a refusal
    // carries text that must never reach a caller.
    const refusal = () => ({ success: false, error: SECRETS.googleText });
    jest.spyOn(googleWorkspaceService, 'createUser').mockImplementation(async () =>
      (google.refuse ? refusal() : { success: true, userId: googleId() }) as any);
    jest.spyOn(googleWorkspaceService, 'assignGoogleLicense').mockImplementation(async () =>
      (google.refuse ? refusal() : { success: true }) as any);
    jest.spyOn(googleWorkspaceService, 'updateUser').mockImplementation(async () =>
      (google.refuse ? refusal() : { success: true }) as any);
    jest.spyOn(googleWorkspaceService, 'suspendUser').mockImplementation(async () =>
      (google.refuse ? refusal() : { success: true }) as any);
    jest.spyOn(googleWorkspaceService, 'deleteUser').mockImplementation(async () =>
      (google.refuse ? refusal() : { success: true }) as any);
    jest.spyOn(googleWorkspaceService, 'undeleteUser').mockImplementation(async () =>
      (google.refuse ? { ...refusal(), pastWindow: false } : { success: true }) as any);
    jest.spyOn(googleWorkspaceService, 'findLiveAccount').mockImplementation(async () => ({ answer: 'unknown' }) as any);
    jest.spyOn(googleWorkspaceService, 'getUserByGoogleId').mockImplementation(async () => ({ suspended: false }) as any);
    jest.spyOn(userSnapshotService, 'capture').mockImplementation(async () => ({ success: true }) as any);

    const { default: router } = (await import('../../routes/organization.routes.js')) as { default: Router };
    app = express();
    app.use(express.json());
    app.use(BASE, router);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await db.close();
  });

  it('list: core people.list, walked by cursor, this organization only; filters and bounds hold', async () => {
    const all: Row[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const res = await call('get', `/users?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, ids.owner);
      expect(res.status).toBe(200);
      const body = parseCoreReply('people.list', res.body) as { data: Row[]; next_cursor: string | null };
      expect(body.data.length).toBeLessThanOrEqual(2);
      all.push(...body.data);
      cursor = body.next_cursor;
      if (!cursor) break;
    }
    const got = all.map((p) => p.id);
    expect(new Set(got).size).toBe(got.length);
    for (const id of [ids.owner, ids.tech, ids.reader, ids.ana, ids.ben, ids.cleo, ids.linked]) expect(got).toContain(id);
    expect(got).not.toContain(ids.elsewhere);
    // A Google account no person holds is not a person.
    expect(all.some((p) => p.email === `shared@${domain}`)).toBe(false);

    const ana = all.find((p) => p.id === ids.ana)!;
    expect(ana).toMatchObject({ job_title_name: 'Engineer', department_name: 'Platform', person_type: 'staff' });
    const ben = all.find((p) => p.id === ids.ben)!;
    expect(ben).toMatchObject({ reports_to_id: ids.ana, reports_to_name: expect.stringContaining('ana') });

    const search = await call('get', `/users?search=${encodeURIComponent('cleo')}`, ids.owner);
    expect((parseCoreReply('people.list', search.body).data as Row[]).map((p) => p.id)).toEqual([ids.cleo]);

    const tooMany = await call('get', '/users?limit=501', ids.owner);
    expect([tooMany.status, code(tooMany.body)]).toEqual([400, 'invalid_request']);
    const forged = await call('get', '/users?cursor=bm90LWEtY3Vyc29y', ids.owner);
    expect(forged.status).toBe(400);
    const purpose = await call('get', '/users?purpose=nope', ids.owner);
    expect([purpose.status, code(purpose.body)]).toEqual([400, 'invalid_request']);
  });

  it('details: one row per listed person, same order and pages; Helios fields only', async () => {
    const list = parseCoreReply('people.list', (await call('get', '/users?limit=3', ids.owner)).body);
    const details = await call('get', '/users/details?limit=3', ids.owner);
    expect(details.status).toBe(200);
    expect(Object.keys(details.body).sort()).toEqual(['data', 'next_cursor']);
    expect(details.body.data.map((d: Row) => d.id)).toEqual((list.data as Row[]).map((p) => p.id));
    expect(details.body.next_cursor).toBe(list.next_cursor);

    const all = await call('get', '/users/details?limit=500', ids.owner);
    const linked = all.body.data.find((d: Row) => d.id === ids.linked);
    expect(linked).toMatchObject({
      platforms: ['google_workspace'], source: 'google_workspace', google_workspace_id: linkedGoogleId,
      google: expect.objectContaining({ org_unit_path: '/Staff/Platform', department: 'Platform' }),
    });
    const owner = all.body.data.find((d: Row) => d.id === ids.owner);
    expect(owner.role_names).toContain('owner');
    // The list's details never carry the personal address; one person's do.
    expect(all.body.data.every((d: Row) => !('alternate_email' in d))).toBe(true);

    const one = await call('get', `/users/${ids.ana}/details`, ids.owner);
    expect(one.status).toBe(200);
    expect(one.body.data).toMatchObject({ id: ids.ana, alternate_email: `ana.home@other-${domain}`, status: 'active' });
    const otherOrgs = await call('get', `/users/${ids.elsewhere}/details`, ids.owner);
    expect([otherOrgs.status, code(otherOrgs.body)]).toEqual([404, 'not_found']);

    const googleOnly = await call('get', '/users/google-only', ids.owner);
    expect(googleOnly.status).toBe(200);
    expect(googleOnly.body.data.map((g: Row) => g.email)).toEqual([`shared@${domain}`]);
    expect(googleOnly.body.next_cursor).toBeNull();
  });

  it('get: core people.get; unknown and other-organization people are a 404 error reply', async () => {
    const res = await call('get', `/users/${ids.ana}`, ids.reader);
    expect(res.status).toBe(200);
    expect(parseCoreReply('people.get', res.body).data).toMatchObject({ id: ids.ana, email: `ana@${domain}` });
    for (const id of [randomUUID(), ids.elsewhere]) {
      const missing = await call('get', `/users/${id}`, ids.owner);
      expect([missing.status, code(missing.body)]).toEqual([404, 'not_found']);
    }
  });

  it('create: core people.create; refusals are error replies, the role refusals too', async () => {
    const made = await call('post', '/users', ids.owner, {
      email: `dana@${domain}`, first_name: 'Dana', last_name: 'Test', password_setup_method: 'admin_set', password: SECRETS.password,
    });
    expect(made.status).toBe(201);
    expect(parseCoreReply('people.create', made.body).data).toMatchObject({ email: `dana@${domain}`, first_name: 'Dana', person_type: 'staff' });

    const again = await call('post', '/users', ids.owner, {
      email: `dana@${domain}`, first_name: 'Dana', last_name: 'Test', password_setup_method: 'admin_set', password: SECRETS.password,
    });
    expect([again.status, code(again.body)]).toEqual([409, 'conflict']);
    const bad = await call('post', '/users', ids.owner, { email: 'nope', first_name: 'A', last_name: 'B', password_setup_method: 'admin_set', password: SECRETS.password });
    expect([bad.status, code(bad.body)]).toEqual([400, 'invalid_request']);
    const admin = await call('post', '/users', ids.owner, {
      email: `eve@${domain}`, first_name: 'Eve', last_name: 'Test', role: 'admin', password_setup_method: 'admin_set', password: SECRETS.password,
    });
    expect(admin.status).toBe(400);
    expect(admin.body).toEqual({
      error: { code: 'role_not_allowed', message: 'An administrator cannot be created directly. Create the account as a user, then grant administrator access in Settings > Roles & Admins.' },
    });

    // A setup link waiting in the outgoing queue: created, 202.
    const queued = await call('post', '/users', ids.owner, {
      email: `fay@${domain}`, first_name: 'Fay', last_name: 'Test', password_setup_method: 'email_link', alternate_email: `fay.home@other-${domain}`,
    });
    expect(queued.status).toBe(202);
    expect(parseCoreReply('people.create', queued.body).data).toMatchObject({ email: `fay@${domain}` });
  });

  it('create in Google: core people.create; a refused step is partially_applied without what Google said', async () => {
    // The chosen licence is one the Google sync stored: by its id, or by productId/skuId.
    const { asLicenseSync } = await import('../../lib/platform-licenses.js');
    const licenseId = await asLicenseSync('google_workspace', async () => (await db.query(
      `INSERT INTO platform_licenses (organization_id, source, external_id, name, last_synced_at)
       VALUES ($1, 'google_workspace', 'Google-Apps/1010020027', 'A Google licence', now()) RETURNING id`, [org])).rows[0].id);
    const assign = jest.mocked(googleWorkspaceService.assignGoogleLicense);
    const ok = await call('post', '/users', ids.owner, {
      email: `gus@${domain}`, first_name: 'Gus', last_name: 'Test', password_setup_method: 'admin_set', password: SECRETS.password,
      create_in_google: true, license_id: licenseId,
    });
    expect(ok.status).toBe(201);
    expect(assign).toHaveBeenLastCalledWith(org, `gus@${domain}`, '1010020027', 'Google-Apps');
    const gus = parseCoreReply('people.create', ok.body).data as Row;
    const gusDetails = await call('get', `/users/${gus.id}/details`, ids.owner);
    expect(gusDetails.body.data.platforms).toContain('google_workspace');

    // Google accepts the account but refuses the licence.
    const licence = jest.spyOn(googleWorkspaceService, 'assignGoogleLicense').mockImplementationOnce(async () =>
      ({ success: false, error: SECRETS.googleText }) as any);
    const partial = await call('post', '/users', ids.owner, {
      email: `hal@${domain}`, first_name: 'Hal', last_name: 'Test', password_setup_method: 'admin_set', password: SECRETS.password,
      create_in_google: true, license_id: 'Google-Apps/1010020027',
    });
    expect(licence).toHaveBeenCalled();
    expect([partial.status, code(partial.body)]).toEqual([502, 'partially_applied']);
    expect(partial.body.error.details.failed_steps).toEqual(['google_licence']);
    // A licence the workspace does not have: said, never passed over.
    const unknown = await call('post', '/users', ids.owner, {
      email: `uma@${domain}`, first_name: 'Uma', last_name: 'Test', password_setup_method: 'admin_set', password: SECRETS.password,
      create_in_google: true, license_id: randomUUID(),
    });
    expect([unknown.status, unknown.body.error.details.failed_steps]).toEqual([502, ['google_licence']]);
    expect(licence).toHaveBeenCalledTimes(2);

    const hal = await call('get', `/users/${partial.body.error.details.person_id}`, ids.owner);
    expect(parseCoreReply('people.get', hal.body).data).toMatchObject({ email: `hal@${domain}` });
  });

  it('update: core people.update; a platform refusal is partially_applied; the field and role refusals are error replies', async () => {
    const res = await call('put', `/users/${ids.ana}`, ids.owner, { first_name: 'Anna' });
    expect(res.status).toBe(200);
    expect(parseCoreReply('people.update', res.body).data).toMatchObject({ id: ids.ana, first_name: 'Anna' });

    google.refuse = true;
    const partial = await call('put', `/users/${ids.linked}`, ids.owner, { last_name: 'Changed' });
    google.refuse = false;
    expect([partial.status, code(partial.body)]).toEqual([502, 'partially_applied']);
    expect(partial.body.error.details).toMatchObject({ person_id: ids.linked, warnings: ['Google Workspace refused the change'] });

    const synced = await call('put', `/users/${ids.linked}`, ids.owner, { last_name: 'Again' });
    expect(parseCoreReply('people.update', synced.body).data).toMatchObject({ last_name: 'Again' });

    const field = await call('put', `/users/${ids.ana}`, ids.tech, { google_workspace_id: 'g-x' });
    expect(field.status).toBe(403);
    expect(field.body).toEqual({ error: { code: 'forbidden', message: 'You do not have permission to change this field.', details: { permission: 'admin:full' } } });
    const grant = await call('put', `/users/${ids.ana}`, ids.owner, { role: 'admin' });
    expect(grant.body).toEqual({ error: { code: 'role_not_allowed', message: 'Administrator access cannot be granted by editing a user. Grant it in Settings > Roles & Admins.' } });
    const loop = await call('put', `/users/${ids.ana}`, ids.owner, { reports_to_id: ids.ben });
    expect([loop.status, code(loop.body)]).toEqual([400, 'invalid_request']);
    const missing = await call('put', `/users/${randomUUID()}`, ids.owner, { first_name: 'X' });
    expect(missing.status).toBe(404);
  });

  it('delete and restore: core people.delete and people.restore; refusals are error replies', async () => {
    const self = await call('delete', `/users/${ids.owner}`, ids.owner, {});
    // The target rule answers first (the last owner is kept), in its own body.
    expect(self.status).toBe(409);
    expect(self.body.error).toMatchObject({ code: 'last_owner' });
    const withReports = await call('delete', `/users/${ids.ana}`, ids.owner, {});
    expect([withReports.status, code(withReports.body)]).toEqual([409, 'has_direct_reports']);
    expect(withReports.body.error.details.orphans.map((o: Row) => o.id)).toEqual([ids.ben]);

    google.refuse = true;
    const refused = await call('delete', `/users/${ids.linked}`, ids.owner, { google_action: 'suspend' });
    google.refuse = false;
    expect([refused.status, code(refused.body)]).toEqual([502, 'upstream_error']);

    const gone = await call('delete', `/users/${ids.linked}`, ids.owner, { google_action: 'suspend', reason: 'left' });
    expect(gone.status).toBe(200);
    expect(parseCoreReply('people.delete', gone.body).data).toMatchObject({ id: ids.linked, deleted_reason: 'left' });
    expect((parseCoreReply('people.delete', gone.body).data as Row).deleted_at).not.toBeNull();

    const notDeleted = await call('patch', `/users/${ids.cleo}/restore`, ids.owner, {});
    expect([notDeleted.status, code(notDeleted.body)]).toEqual([400, 'not_deleted']);

    google.refuse = true;
    const restoreRefused = await call('patch', `/users/${ids.linked}/restore`, ids.owner, {});
    google.refuse = false;
    expect([restoreRefused.status, code(restoreRefused.body)]).toEqual([409, 'google_refused']);

    const back = await call('patch', `/users/${ids.linked}/restore`, ids.owner, {});
    expect(back.status).toBe(200);
    const restored = parseCoreReply('people.restore', back.body).data as Row;
    expect(restored).toMatchObject({ id: ids.linked, deleted_at: null });
    expect(restored.restored_at).not.toBeNull();
  });

  it('notices: what create, delete and restore left for the admin is on /details, without a password or what Google said', async () => {
    type Notice = { action: string; code: string; message: string };
    const notices = async (id: string, who = ids.owner): Promise<Notice[]> =>
      (await call('get', `/users/${id}/details`, who)).body.data.notices;

    // Created in Google with a setup link: the first Google password is kept for one reveal.
    const createUser = googleWorkspaceService.createUser as unknown as jest.Mock;
    const made = await call('post', '/users', ids.owner, {
      email: `ivy@${domain}`, first_name: 'Ivy', last_name: 'Test', password_setup_method: 'email_link',
      alternate_email: `ivy.home@other-${domain}`, create_in_google: true,
    });
    expect([201, 202]).toContain(made.status);
    const ivy = (parseCoreReply('people.create', made.body).data as Row).id as string;
    const googlePassword = String((createUser.mock.calls.at(-1)![1] as Row).password);
    const created = await notices(ivy);
    expect(created.map((n) => [n.action, n.code])).toEqual([['create', 'initial_password_available']]);
    expect(created[0].message).toMatch(/Show initial password/);
    // Said only to a caller who may reveal it; the password is in no reply.
    expect(await notices(ivy, ids.reader)).toEqual([]);
    expect(seen.some((t) => t.includes(googlePassword))).toBe(false);

    // Deleted without a snapshot: said, without the snapshot service's words.
    jest.spyOn(userSnapshotService, 'capture').mockImplementationOnce(async () => ({ success: false, error: SECRETS.googleText }) as any);
    expect((await call('delete', `/users/${ivy}`, ids.owner, { google_action: 'suspend' })).status).toBe(200);
    expect((await notices(ivy)).filter((n) => n.action === 'delete').map((n) => n.code)).toEqual(['snapshot_not_taken']);

    // Restored while Google still has the account: Helios record only, and the delete note is gone.
    const ivysAccount = (await call('get', `/users/${ivy}/details`, ids.owner)).body.data.google_workspace_id;
    jest.spyOn(googleWorkspaceService, 'undeleteUser').mockImplementationOnce(async () =>
      ({ success: false, error: 'No deleted user', pastWindow: true }) as any);
    jest.spyOn(googleWorkspaceService, 'findLiveAccount').mockImplementationOnce(async () =>
      ({ answer: 'present', googleId: ivysAccount, suspended: false }) as any);
    expect((await call('patch', `/users/${ivy}/restore`, ids.owner, {})).status).toBe(200);
    const restored = (await notices(ivy)).filter((n) => n.action !== 'create');
    expect(restored.map((n) => [n.action, n.code])).toEqual([['restore', 'restored_helios_only']]);
    expect(restored[0].message).toBe(`ivy@${domain} is restored in Helios. Their Google account was not deleted, so nothing was changed in Google.`);

    // Created with a password the admin set: nothing to reveal, so no hint.
    const set = await call('post', '/users', ids.owner, {
      email: `jo@${domain}`, first_name: 'Jo', last_name: 'Test', password_setup_method: 'admin_set', password: SECRETS.password, create_in_google: true,
    });
    expect(await notices((parseCoreReply('people.create', set.body).data as Row).id as string)).toEqual([]);
  });

  it('no reply in this section carries a stored secret or what Google said, for an owner, a technician or a reader', async () => {
    const cases: Array<[Method, string, object?]> = [
      ['get', '/users?limit=500'],
      ['get', '/users/details?limit=500'],
      ['get', '/users/google-only'],
      ['get', `/users/${ids.ana}`],
      ['get', `/users/${ids.ana}/details`],
      ['get', `/users/${ids.ben}/details`],
      ['put', `/users/${ids.ben}`, { job_title_name: 'Engineer' }],
      ['post', '/users', { email: `sweep-${randomUUID().slice(0, 6)}@${domain}`, first_name: 'S', last_name: 'W', password_setup_method: 'admin_set', password: SECRETS.password }],
      ['delete', `/users/${randomUUID()}`, {}],
      ['patch', `/users/${randomUUID()}/restore`, {}],
    ];
    for (const who of [ids.owner, ids.tech, ids.reader]) {
      for (const [method, path, body] of cases) {
        const sentBody = method === 'post' && body ? { ...body, email: `sweep-${randomUUID().slice(0, 6)}@${domain}` } : body;
        const res = await call(method, path, who, sentBody);
        expect([who, path, res.status < 500]).toEqual([who, path, true]);
      }
    }
    // A reader still reads people.
    const read = await call('get', `/users/${ids.ana}`, ids.reader);
    expect(read.status).toBe(200);

    for (const text of seen) {
      for (const secret of Object.values(SECRETS)) expect([secret, text.includes(secret)]).toEqual([secret, false]);
      expect(SECRET_FIELDS.test(text)).toBe(false);
    }
  });
});
