/**
 * The /organization/users routes that are Helios's own (7b-4a) in
 * @obilabs/core's reply shapes, against a real database (CI "Seed Schema
 * Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 *   success  { data }                          count, stats, validate-delegate, status,
 *                                              reset-password, role, block, transfer,
 *                                              reassign-reports, email-settings, google-license
 *   list     { data, next_cursor }             snapshots, activity, groups (bounded limit,
 *                                              the caller's organization only)
 *   error    { error: { code, message } }      every refusal these handlers send
 *
 * Guard, target-rule and role refusals use the same error shape
 * (lib/refusals.ts; pinned in organization-route-permissions.test.ts and
 * shared-refusals.test.ts). No reply in this section, success
 * or error, for an owner, a technician or a reader, carries a stored secret:
 * the Google service account key, the Microsoft client secret and token, the
 * email settings envelope, or a password setup token.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const org = randomUUID();
const otherOrg = randomUUID();
const tag = org.slice(0, 8);
const domain = `orgusers-${tag}.example`;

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
  emailEnvelope: `email-envelope-fixture-${tag}`,
  setupToken: `setup-token-fixture-${tag}`,
  setupTokenHash: `${tag}${'a'.repeat(54)}`,
};
const SECRET_FIELDS = /service_account_key|client_secret|access_token|config_envelope|private_key|token_hash|password_hash|secret_envelope/i;

run('/organization/users (Helios routes) on core reply shapes (real database)', () => {
  const ids = { owner: '', tech: '', reader: '', second: '', report: '', third: '' };
  let app: Express;
  const as = (who: string) => ({ Cookie: `session=${who}` });
  const BASE = '/api/v1/organization';
  /** Every body this file sees, for the secrets check at the end. */
  const seen: string[] = [];

  async function call(method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, who: string, body?: object) {
    const r = request(app)[method](`${BASE}${path}`).set(as(who));
    const res = body === undefined ? await r : await r.send(body);
    seen.push(res.text ?? JSON.stringify(res.body));
    return res;
  }
  /** An error reply's code (and that the body is core's error reply). */
  const code = (body: unknown) => errorReply.parse(body).error.code;
  const keys = (body: object) => Object.keys(body).sort();
  /** guardTarget's refusal for a person Helios does not know: its own body, unchanged. */
  const TARGET_UNKNOWN = { error: { code: 'not_found', message: 'User not found' } };

  async function person(name: string, extra: { alternate?: string } = {}): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, `${name}@${domain}`],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId: org, email: `${name}@${domain}`, status: 'active' });
    if (extra.alternate) {
      const { updatePerson } = await import('../../lib/person-store.js');
      await updatePerson(id, { alternate_email: extra.alternate } as any);
    }
    return id;
  }

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Org users test', $2)`, [org, domain]);
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Another org', $2)`, [otherOrg, `other-${domain}`]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.tech = await person('tech');
    await setBuiltInRole(ids.tech, 'technician', ids.owner);
    ids.reader = await person('reader');
    await setBuiltInRole(ids.reader, 'reader', ids.owner);
    ids.second = await person('second', { alternate: `second.home@other-${domain}` });
    ids.report = await person('report');
    ids.third = await person('third');

    // Secrets: provider credentials, the email settings envelope, setup tokens.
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
    for (const [n, who] of [ids.second, ids.report].entries()) {
      await db.query(
        `INSERT INTO password_setup_tokens (account_id, token, token_hash, expires_at)
         VALUES ($1, $2, $3, now() + interval '1 day')`,
        // token_hash is 64 characters and unique: the fixture's 62 plus the row's number.
        [who, `${SECRETS.setupToken}-${who}`, `${SECRETS.setupTokenHash}0${n}`],
      );
    }

    // Activity: three events about "second", one in another organization.
    for (let i = 0; i < 3; i++) {
      await db.query(
        `INSERT INTO security_events (organization_id, user_id, event_type, title, created_at)
         VALUES ($1, $2, 'user_updated', $3, now() - ($4 || ' minutes')::interval)`,
        [org, ids.second, `Event ${i}`, String(i)],
      );
    }
    await db.query(
      `INSERT INTO security_events (organization_id, user_id, event_type, title) VALUES ($1, $2, 'user_updated', 'Elsewhere')`,
      [otherOrg, ids.second],
    );

    // Groups: "second" is in three.
    const { addGroupMember } = await import('../../lib/group-members.js');
    for (const name of ['Alpha', 'Bravo', 'Charlie']) {
      const g = await db.query(
        `INSERT INTO groups (organization_id, name) VALUES ($1, $2) RETURNING id`,
        [org, `${name} ${tag}`],
      );
      await addGroupMember({ groupId: g.rows[0].id, personId: ids.second, actorId: ids.owner });
    }

    // Snapshots: two of "second".
    for (const reason of ['suspend', 'manual']) {
      await db.query(
        `INSERT INTO user_google_snapshots (organization_id, user_id, primary_email, reason, snapshot)
         VALUES ($1, $2, $3, $4, '{"groups":[],"licenses":[]}'::jsonb)`,
        [org, ids.second, `second@${domain}`, reason],
      );
    }

    const { default: router } = (await import('../../routes/organization.routes.js')) as { default: Router };
    app = express();
    app.use(express.json());
    app.use(BASE, router);
  });

  afterAll(async () => {
    await db.close();
  });

  it('count and stats reply { data }', async () => {
    const count = await call('get', '/users/count?person_type=staff', ids.owner);
    expect(count.status).toBe(200);
    expect(keys(count.body)).toEqual(['data']);
    expect(count.body.data.count).toBeGreaterThanOrEqual(6);

    const stats = await call('get', '/users/stats', ids.owner);
    expect(stats.status).toBe(200);
    expect(keys(stats.body)).toEqual(['data']);
    expect(stats.body.data.by_role).toMatchObject({ owner: 1, technician: 1, reader: 1 });
  });

  it('export is still a file; validate-delegate without an email is an error reply', async () => {
    const file = await call('get', '/users/export?person_type=staff&format=json', ids.owner);
    expect(file.status).toBe(200);
    expect(file.headers['content-disposition']).toMatch(/attachment/);

    const missing = await call('get', '/users/validate-delegate', ids.owner);
    expect([missing.status, code(missing.body)]).toEqual([400, 'invalid_request']);
  });

  it('snapshots, activity and groups are paged lists of this organization only', async () => {
    const first = await call('get', `/users/${ids.second}/activity?limit=2`, ids.owner);
    expect(first.status).toBe(200);
    expect(keys(first.body)).toEqual(['data', 'next_cursor']);
    expect(first.body.data.map((e: any) => e.title)).toEqual(['Event 0', 'Event 1']);
    const rest = await call('get', `/users/${ids.second}/activity?limit=2&cursor=${first.body.next_cursor}`, ids.owner);
    expect(rest.body.data.map((e: any) => e.title)).toEqual(['Event 2']);
    expect(rest.body.next_cursor).toBeNull();

    const tooMany = await call('get', `/users/${ids.second}/activity?limit=501`, ids.owner);
    expect([tooMany.status, code(tooMany.body)]).toEqual([400, 'invalid_request']);
    const forged = await call('get', `/users/${ids.second}/groups?cursor=bm90LW91cnM`, ids.owner);
    expect([forged.status, code(forged.body)]).toEqual([400, 'invalid_request']);

    const groups = await call('get', `/users/${ids.second}/groups?limit=2`, ids.owner);
    expect(keys(groups.body)).toEqual(['data', 'next_cursor']);
    expect(groups.body.data).toHaveLength(2);
    const lastGroup = await call('get', `/users/${ids.second}/groups?limit=2&cursor=${groups.body.next_cursor}`, ids.owner);
    expect(lastGroup.body.data).toHaveLength(1);
    expect(lastGroup.body.next_cursor).toBeNull();

    const snaps = await call('get', `/users/${ids.second}/snapshots?limit=1`, ids.owner);
    expect(keys(snaps.body)).toEqual(['data', 'next_cursor']);
    expect(snaps.body.data).toHaveLength(1);
    expect(snaps.body.next_cursor).not.toBeNull();
  });

  it('role: { data } on success; refusals are error replies; the own-role refusal too', async () => {
    const ok = await call('put', `/users/${ids.third}/role`, ids.owner, { role: 'reader' });
    expect(ok.status).toBe(200);
    expect(keys(ok.body)).toEqual(['data']);
    expect(ok.body.data).toMatchObject({ id: ids.third });

    const bad = await call('put', `/users/${ids.third}/role`, ids.owner, { role: 'emperor' });
    expect([bad.status, code(bad.body)]).toEqual([400, 'invalid_request']);
    const unknown = await call('put', `/users/${randomUUID()}/role`, ids.owner, { role: 'reader' });
    expect([unknown.status, unknown.body]).toEqual([404, TARGET_UNKNOWN]);

    const self = await call('put', `/users/${ids.owner}/role`, ids.owner, { role: 'reader' });
    expect(self.status).toBe(400);
    expect(self.body).toEqual({ error: { code: 'own_role', message: 'You cannot change your own role' } });
  });

  it('status: { data }; a person with reports is a 409 naming them; a blocked account needs unblock', async () => {
    const { updatePerson } = await import('../../lib/person-store.js');
    await updatePerson(ids.report, { reports_to_id: ids.third });

    const invalid = await call('patch', `/users/${ids.third}/status`, ids.owner, { status: 'gone' });
    expect([invalid.status, code(invalid.body)]).toEqual([400, 'invalid_request']);

    const orphans = await call('patch', `/users/${ids.third}/status`, ids.owner, { status: 'suspended' });
    expect([orphans.status, code(orphans.body)]).toEqual([409, 'has_direct_reports']);
    expect(orphans.body.error.details.orphans.map((o: any) => o.id)).toEqual([ids.report]);

    const badReassign = await call('patch', `/users/${ids.third}/status`, ids.owner, { status: 'suspended', reassign_reports: { mode: 'sideways' } });
    expect([badReassign.status, code(badReassign.body)]).toEqual([400, 'invalid_request']);

    const suspended = await call('patch', `/users/${ids.third}/status`, ids.owner, {
      status: 'suspended', reassign_reports: { mode: 'all_to_one', target_manager_id: ids.owner },
    });
    expect(suspended.status).toBe(200);
    expect(keys(suspended.body)).toEqual(['data']);
    expect(suspended.body.data).toMatchObject({ person_id: ids.third, status: 'suspended', is_active: false });
    expect(suspended.body.data.reassigned).toMatchObject({ reassigned_count: 1 });

    const { suspendAccount } = await import('../../lib/accounts.js');
    await suspendAccount(ids.third, ids.owner, 'Security lockout', 'blocked');
    const blocked = await call('patch', `/users/${ids.third}/status`, ids.owner, { status: 'active' });
    expect([blocked.status, code(blocked.body)]).toEqual([409, 'account_blocked']);
    const unblocked = await call('patch', `/users/${ids.third}/status`, ids.owner, { status: 'active', unblock: true });
    expect(unblocked.status).toBe(200);
    expect(unblocked.body.data).toMatchObject({ status: 'active', is_active: true });

    const unknown = await call('patch', `/users/${randomUUID()}/status`, ids.owner, { status: 'active' });
    expect([unknown.status, unknown.body]).toEqual([404, TARGET_UNKNOWN]);
  });

  it('reassign-reports: { data } with the outcome; bad input is an error reply', async () => {
    const mode = await call('post', `/users/${ids.owner}/reassign-reports`, ids.owner, { mode: 'sideways' });
    expect([mode.status, code(mode.body)]).toEqual([400, 'invalid_request']);
    const self = await call('post', `/users/${ids.owner}/reassign-reports`, ids.owner, { mode: 'all_to_one', target_manager_id: ids.owner });
    expect([self.status, code(self.body)]).toEqual([400, 'invalid_request']);

    const moved = await call('post', `/users/${ids.owner}/reassign-reports`, ids.owner, { mode: 'all_to_one', target_manager_id: ids.third });
    expect(moved.status).toBe(200);
    expect(keys(moved.body)).toEqual(['data']);
    expect(moved.body.data).toMatchObject({ total_reports: 1, reassigned_count: 1 });
    expect(typeof moved.body.data.message).toBe('string');
  });

  it('reset-password: an error reply without a personal address; otherwise { data } or an error reply', async () => {
    const none = await call('post', `/users/${ids.report}/reset-password`, ids.owner);
    expect([none.status, code(none.body)]).toEqual([400, 'invalid_request']);

    const sent = await call('post', `/users/${ids.second}/reset-password`, ids.owner);
    if (sent.status < 300) {
      expect(keys(sent.body)).toEqual(['data']);
      expect(['sent', 'queued']).toContain(sent.body.data.email_state);
    } else {
      expect(code(sent.body)).toMatch(/^[a-z_]+$/);
    }
    const unknown = await call('post', `/users/${randomUUID()}/reset-password`, ids.owner);
    expect([unknown.status, unknown.body]).toEqual([404, TARGET_UNKNOWN]);
  });

  it('Google-only routes refuse a person without Google in the error shape', async () => {
    for (const [method, path] of [
      ['get', `/users/${ids.second}/google-license`],
      ['put', `/users/${ids.second}/google-license`],
      ['delete', `/users/${ids.second}/google-license?sku_id=1010020020`],
      ['post', `/users/${ids.second}/block`],
    ] as const) {
      const res = await call(method, path, ids.owner, method === 'get' || method === 'delete' ? undefined : {});
      expect([path, res.status, code(res.body)]).toEqual([path, 400, 'invalid_request']);
    }

    const transfer = await call('post', `/users/${ids.second}/transfer`, ids.owner, {});
    expect([transfer.status, code(transfer.body)]).toEqual([400, 'invalid_request']);
    const noSource = await call('post', `/users/${randomUUID()}/transfer`, ids.owner, { to_person_id: ids.owner, applications: ['drive'] });
    expect([noSource.status, noSource.body]).toEqual([404, TARGET_UNKNOWN]);

    const mail = await call('get', `/users/${ids.second}/email-settings`, ids.owner);
    expect(mail.status).toBeGreaterThanOrEqual(400);
    expect(code(mail.body)).toMatch(/^[a-z_]+$/);
    const noMailUser = await call('post', `/users/${randomUUID()}/email-settings`, ids.owner, {});
    expect([noMailUser.status, noMailUser.body]).toEqual([404, TARGET_UNKNOWN]);
    // Without guardTarget, the handler's own 404 is an error reply.
    const noLicenceUser = await call('get', `/users/${randomUUID()}/google-license`, ids.owner);
    expect([noLicenceUser.status, code(noLicenceUser.body)]).toEqual([404, 'not_found']);
  });

  it('no reply in this section carries a stored secret, for an owner, a technician or a reader', async () => {
    const sweep: Array<['get' | 'post' | 'put' | 'patch' | 'delete', string, object?]> = [
      ['get', '/users/count?person_type=staff'],
      ['get', '/users/stats'],
      ['get', '/users/export?person_type=staff&format=json'],
      ['get', '/users/export?person_type=staff&format=csv'],
      ['get', '/users/validate-delegate'],
      ['get', `/users/${ids.second}/snapshots`],
      ['get', `/users/${ids.second}/activity`],
      ['get', `/users/${ids.second}/groups`],
      ['get', `/users/${ids.second}/email-settings`],
      ['get', `/users/${ids.second}/google-license`],
      ['patch', `/users/${ids.second}/status`, { status: 'nope' }],
      ['post', `/users/${ids.report}/reset-password`, {}],
      ['put', `/users/${ids.second}/role`, { role: 'nope' }],
      ['post', `/users/${ids.second}/block`, {}],
      ['post', `/users/${ids.second}/transfer`, {}],
      ['post', `/users/${ids.second}/reassign-reports`, { mode: 'nope' }],
      ['post', `/users/${ids.second}/email-settings`, {}],
      ['put', `/users/${ids.second}/google-license`, {}],
      ['delete', `/users/${ids.second}/google-license`],
      // The routes moved in 7b-4b, read here too.
      ['get', '/users?status=all'],
      ['get', `/users/${ids.second}`],
    ];
    for (const who of [ids.owner, ids.tech, ids.reader]) {
      for (const [method, path, body] of sweep) await call(method, path, who, body);
    }
    const all = seen.join('\n');
    expect(seen.length).toBeGreaterThan(3 * sweep.length);
    for (const [name, secret] of Object.entries(SECRETS)) expect([name, all.includes(secret)]).toEqual([name, false]);
    expect(all).not.toMatch(SECRET_FIELDS);
  });
});
