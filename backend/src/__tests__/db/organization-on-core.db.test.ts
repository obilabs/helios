/**
 * The organization and settings routes in @obilabs/core's reply shapes,
 * against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Core endpoints served (Helios path -> core endpoint):
 *   GET /organization/current     organization.get (signed in)
 *   PUT /organization/settings    organization.update
 * The section's other routes are Helios's own and reply `{ data }`; every
 * refusal a handler sends parses with core's errorReply. No reply carries a
 * stored secret: the Google service account key, the Microsoft client secret
 * and token, or the email settings envelope.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';
import { errorReply, parseCoreReply } from '@obilabs/core';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `orgsettings-${tag}.example`;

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

const { db } = await import('../../database/connection.js');

/** Stored secrets planted for this organization; none may appear in a reply. */
const SECRETS = {
  serviceAccountKey: `{"type":"service_account","fixture":"sak-${tag}"}`,
  clientSecret: `ms-client-secret-${tag}`,
  accessToken: `ms-access-token-${tag}`,
};

run('Organization and settings routes on core reply shapes (real database)', () => {
  const ids = { owner: '', member: '', second: '' };
  let app: Express;
  const as = (who: string) => ({ Cookie: `session=${who}` });
  const code = (body: unknown) => errorReply.parse(body).error.code;
  const BASE = '/api/v1/organization';

  async function person(name: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, `${name}@${domain}`],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId: org, email: `${name}@${domain}`, status: 'active' });
    return id;
  }

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Org settings test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.member = await person('member');
    ids.second = await person('second');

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

    const { default: router } = (await import('../../routes/organization.routes.js')) as { default: Router };
    app = express();
    app.use(express.json());
    app.use(BASE, router);
  });

  afterAll(async () => {
    await db.close();
  });

  it('organization.get: core item when signed in, the name only without a session', async () => {
    const res = await request(app).get(`${BASE}/current`).set(as(ids.owner));
    expect(res.status).toBe(200);
    expect(parseCoreReply('organization.get', res.body).data).toMatchObject({ id: org, name: 'Org settings test', domain });

    const anonymous = await request(app).get(`${BASE}/current`);
    expect(anonymous.status).toBe(200);
    expect(Object.keys(anonymous.body)).toEqual(['data']);
    expect(Object.keys(anonymous.body.data)).toEqual(['name']);
  });

  it('organization.update replies with core\'s item; refusals are error replies', async () => {
    const res = await request(app).put(`${BASE}/settings`).set(as(ids.owner)).send({ name: `Renamed ${tag}` });
    expect(res.status).toBe(200);
    expect(parseCoreReply('organization.update', res.body).data).toMatchObject({ id: org, name: `Renamed ${tag}` });

    const empty = await request(app).put(`${BASE}/settings`).set(as(ids.owner)).send({});
    expect([empty.status, code(empty.body)]).toEqual([400, 'invalid_request']);
    const denied = await request(app).put(`${BASE}/settings`).set(as(ids.member)).send({ name: 'x' });
    expect([denied.status, denied.body.error?.details?.permission]).toEqual([403, 'organization:write']);
  });

  it('setup: status is { data }, and a second setup is a 409 error reply', async () => {
    const status = await request(app).get(`${BASE}/setup/status`);
    expect(status.body).toEqual({ data: expect.objectContaining({ has_organization: true }) });
    const again = await request(app).post(`${BASE}/setup`).send({});
    expect([again.status, code(again.body)]).toEqual([409, 'conflict']);
  });

  it.each([
    ['field-drift'], ['sync-settings'], ['sync-status'], ['stats'], ['admins'], ['license-limits'],
  ])('GET %s replies { data } only', async (path) => {
    const res = await request(app).get(`${BASE}/${path}`).set(as(ids.owner));
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['data']);
  });

  it('settings writes reply { data }; refusals are error replies', async () => {
    const limits = await request(app).put(`${BASE}/license-limits`).set(as(ids.owner)).send({ google: 25, microsoft: '' });
    expect(limits.body).toEqual({ data: { google: 25, microsoft: null } });

    const bad = await request(app).put(`${BASE}/sync-settings`).set(as(ids.owner)).send({ interval_seconds: 'often' });
    expect([bad.status, code(bad.body)]).toEqual([400, 'invalid_request']);

    const keep = await request(app).post(`${BASE}/field-drift/${randomUUID()}/resolve`).set(as(ids.owner)).send({ keep: 'nobody' });
    expect([keep.status, code(keep.body)]).toEqual([400, 'invalid_request']);

    const missing = await request(app).post(`${BASE}/delegations`).set(as(ids.owner)).send({});
    expect([missing.status, code(missing.body)]).toEqual([400, 'invalid_request']);
  });

  it('promote and demote reply { data }; an unknown person is a 404 error reply; own role is refused', async () => {
    const up = await request(app).post(`${BASE}/admins/promote/${ids.second}`).set(as(ids.owner));
    expect(up.status).toBe(200);
    expect(up.body.data).toMatchObject({ id: ids.second, role: 'admin' });
    expect(Object.keys(up.body)).toEqual(['data']);

    const down = await request(app).post(`${BASE}/admins/demote/${ids.second}`).set(as(ids.owner));
    expect(down.status).toBe(200);
    expect(down.body.data).toMatchObject({ id: ids.second });

    const self = await request(app).post(`${BASE}/admins/promote/${ids.owner}`).set(as(ids.owner));
    expect(self.status).toBe(400);
    expect(self.body).toEqual({ error: { code: 'own_role', message: 'You cannot change your own role' } });
  });

  it('no reply carries a stored secret', async () => {
    const gets = ['current', 'setup/status', 'field-drift', 'sync-settings', 'sync-status', 'stats', 'admins', 'license-limits'];
    const bodies: string[] = [];
    for (const path of gets) bodies.push(JSON.stringify((await request(app).get(`${BASE}/${path}`).set(as(ids.owner))).body));
    bodies.push(JSON.stringify((await request(app).put(`${BASE}/settings`).set(as(ids.owner)).send({ domain })).body));
    const all = bodies.join('\n');
    for (const secret of Object.values(SECRETS)) expect(all.includes(secret)).toBe(false);
    expect(all).not.toMatch(/service_account_key|client_secret|access_token|config_envelope|private_key|password/i);
  });
});
