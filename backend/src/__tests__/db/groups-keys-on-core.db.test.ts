/**
 * Groups and API keys in @obilabs/core's reply shapes, against a real database
 * (CI "Seed Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_*
 * name that database.
 *
 * Every served core endpoint strict-parses with core's parseCoreReply (unknown
 * keys fail); every refusal a handler sends parses with core's errorReply;
 * every list walks its pages with `limit` and `cursor`. API key scopes are core
 * permission names: any other name is refused with 400 at create and update,
 * and a stored one grants nothing (the key is refused, and the core item does
 * not list it).
 *
 * Served core endpoints (Helios path -> core endpoint):
 *   /organization/groups                 groups.list/.get/.create/.update/.delete
 *   /organization/groups/:id/members     groups.members.list/.add/.remove
 *   /organization/groups/:id/rules       groups.rules.list/.create/.update/.delete
 *   /organization/api-keys                      api_keys.list/.get/.create/.update/.revoke
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';
import { errorReply, parseCoreReply, type CoreEndpoint } from '@obilabs/core';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `groupskeys-${tag}.example`;

jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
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

type Row = Record<string, unknown>;
const GROUPS = '/api/v1/organization/groups';
const KEYS = '/api/v1/organization/api-keys';
const MISSING = randomUUID();

run('Groups and API keys on core reply shapes (real database)', () => {
  const ids = { owner: '', tech: '', member: '', second: '' };
  let app: Express;
  const as = (who: string) => ({ Cookie: `session=${who}` });
  const code = (body: unknown) => errorReply.parse(body).error.code;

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

  async function walk(endpoint: CoreEndpoint, path: string, key = 'id'): Promise<string[]> {
    const seen: string[] = [];
    const sep = path.includes('?') ? '&' : '?';
    let qs = `${sep}limit=2`;
    for (let page = 0; page < 50; page++) {
      const res = await request(app).get(`${path}${qs}`).set(as(ids.owner));
      expect(res.status).toBe(200);
      const body = parseCoreReply(endpoint, res.body) as { data: Row[]; next_cursor: string | null };
      expect(body.data.length).toBeLessThanOrEqual(2);
      seen.push(...body.data.map((r) => String(r[key])));
      if (!body.next_cursor) return seen;
      qs = `${sep}limit=2&cursor=${encodeURIComponent(body.next_cursor)}`;
    }
    throw new Error('list did not end');
  }

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Groups and keys test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.tech = await person('tech');
    await setBuiltInRole(ids.tech, 'technician', ids.owner);
    ids.member = await person('member');
    ids.second = await person('second');

    const load = async (file: string) => ((await import(`../../routes/${file}.routes.js`)) as { default: Router }).default;
    app = express();
    app.use(express.json());
    app.use(GROUPS, await load('access-groups'));
    app.use(KEYS, await load('api-keys'));
  });

  afterAll(async () => {
    await db.close();
  });

  describe('groups', () => {
    it('create, get, list by cursor, details, update, delete', async () => {
      const made: string[] = [];
      for (let n = 1; n <= 5; n++) {
        const res = await request(app).post(GROUPS).set(as(ids.owner)).send({ name: `Group ${n} ${tag}` });
        expect(res.status).toBe(201);
        made.push(String(parseCoreReply('groups.create', res.body).data.id));
      }

      const taken = await request(app).post(GROUPS).set(as(ids.owner)).send({ name: `Group 1 ${tag}` });
      expect([taken.status, code(taken.body)]).toEqual([409, 'conflict']);
      const noName = await request(app).post(GROUPS).set(as(ids.owner)).send({});
      expect([noName.status, code(noName.body)]).toEqual([400, 'invalid_request']);

      const listed = await walk('groups.list', GROUPS);
      expect(listed).toEqual(expect.arrayContaining(made));
      expect(new Set(listed).size).toBe(listed.length);

      for (const qs of ['?limit=0', '?limit=501', '?cursor=nope']) {
        const bad = await request(app).get(`${GROUPS}${qs}`).set(as(ids.owner));
        expect([qs, bad.status, code(bad.body)]).toEqual([qs, 400, 'invalid_request']);
      }

      const got = await request(app).get(`${GROUPS}/${made[0]}`).set(as(ids.owner));
      expect(parseCoreReply('groups.get', got.body).data).toMatchObject({ id: made[0], member_count: 0, membership_type: 'assigned' });
      const missing = await request(app).get(`${GROUPS}/${MISSING}`).set(as(ids.owner));
      expect([missing.status, code(missing.body)]).toEqual([404, 'not_found']);

      const details = await request(app).get(`${GROUPS}/details`).set(as(ids.owner));
      expect(details.status).toBe(200);
      expect((details.body.data as Row[]).map((d) => d.id)).toEqual(expect.arrayContaining(made));

      const changed = await request(app).put(`${GROUPS}/${made[0]}`).set(as(ids.owner)).send({ description: 'Renamed' });
      expect(parseCoreReply('groups.update', changed.body).data).toMatchObject({ id: made[0], description: 'Renamed' });

      const typed = await request(app).put(`${GROUPS}/${made[1]}/membership-type`).set(as(ids.owner))
        .send({ membershipType: 'dynamic', ruleLogic: 'or', refreshIntervalMinutes: 0 });
      expect(parseCoreReply('groups.update', typed.body).data).toMatchObject({ membership_type: 'dynamic', rule_logic: 'or', refresh_interval_minutes: null });

      const removed = await request(app).delete(`${GROUPS}/${made[4]}`).set(as(ids.owner));
      expect([removed.status, removed.text]).toEqual([204, '']);
      parseCoreReply('groups.delete', undefined);
      const gone = await request(app).delete(`${GROUPS}/${made[4]}`).set(as(ids.owner));
      expect([gone.status, code(gone.body)]).toEqual([404, 'not_found']);
    });

    it('members: add, list by cursor, details, remove; the target rule still holds', async () => {
      const g = String(parseCoreReply('groups.create',
        (await request(app).post(GROUPS).set(as(ids.owner)).send({ name: `Members ${tag}` })).body).data.id);

      for (const who of [ids.member, ids.second, ids.tech]) {
        const res = await request(app).post(`${GROUPS}/${g}/members`).set(as(ids.owner)).send({ userId: who });
        expect(res.status).toBe(201);
        expect(parseCoreReply('groups.members.add', res.body).data).toMatchObject({ group_id: g, person_id: who, membership_source: 'assigned' });
      }
      const again = await request(app).post(`${GROUPS}/${g}/members`).set(as(ids.owner)).send({ userId: ids.member });
      expect(again.status).toBe(200);
      parseCoreReply('groups.members.add', again.body);

      // The target rule: a technician cannot add the owner (same refusal as before).
      const owner = await request(app).post(`${GROUPS}/${g}/members`).set(as(ids.tech)).send({ userId: ids.owner });
      expect([owner.status, owner.body.error?.code]).toEqual([403, 'owner_only']);

      const members = await walk('groups.members.list', `${GROUPS}/${g}/members`, 'person_id');
      expect(members.sort()).toEqual([ids.member, ids.second, ids.tech].sort());
      const details = await request(app).get(`${GROUPS}/${g}/members/details`).set(as(ids.owner));
      expect(details.body.data).toEqual(expect.arrayContaining([{ person_id: ids.member, email: `member@${domain}`, role: 'member' }]));

      const out = await request(app).delete(`${GROUPS}/${g}/members/${ids.second}`).set(as(ids.owner));
      expect([out.status, out.text]).toEqual([204, '']);
      const notIn = await request(app).delete(`${GROUPS}/${g}/members/${ids.second}`).set(as(ids.owner));
      expect([notIn.status, code(notIn.body)]).toEqual([404, 'not_found']);
      const missing = await request(app).get(`${GROUPS}/${MISSING}/members`).set(as(ids.owner));
      expect([missing.status, code(missing.body)]).toEqual([404, 'not_found']);
    });

    it('rules: create, list by cursor, update, delete', async () => {
      const g = String(parseCoreReply('groups.create',
        (await request(app).post(GROUPS).set(as(ids.owner)).send({ name: `Rules ${tag}` })).body).data.id);
      const made: string[] = [];
      for (const title of ['Engineer', 'Designer', 'Analyst']) {
        const res = await request(app).post(`${GROUPS}/${g}/rules`).set(as(ids.owner))
          .send({ field: 'job_title', operator: 'equals', value: title });
        expect(res.status).toBe(201);
        made.push(String(parseCoreReply('groups.rules.create', res.body).data.id));
      }
      const bad = await request(app).post(`${GROUPS}/${g}/rules`).set(as(ids.owner)).send({ field: 'password', operator: 'equals', value: 'x' });
      expect([bad.status, code(bad.body)]).toEqual([400, 'invalid_request']);

      expect(await walk('groups.rules.list', `${GROUPS}/${g}/rules`)).toEqual(made);

      const changed = await request(app).put(`${GROUPS}/${g}/rules/${made[0]}`).set(as(ids.owner)).send({ value: 'Lead' });
      expect(parseCoreReply('groups.rules.update', changed.body).data).toMatchObject({ id: made[0], value: 'Lead' });

      const removed = await request(app).delete(`${GROUPS}/${g}/rules/${made[2]}`).set(as(ids.owner));
      expect([removed.status, removed.text]).toEqual([204, '']);
      const gone = await request(app).delete(`${GROUPS}/${g}/rules/${made[2]}`).set(as(ids.owner));
      expect([gone.status, code(gone.body)]).toEqual([404, 'not_found']);
    });

    it('a session without the permission is refused as before', async () => {
      const res = await request(app).post(GROUPS).set(as(ids.member)).send({ name: `Nope ${tag}` });
      expect([res.status, res.body.error?.details?.permission]).toEqual([403, 'groups:write']);
      const read = await request(app).get(`${GROUPS}/details`).set(as(ids.member));
      expect([read.status, read.body.error?.details?.permission]).toEqual([403, 'groups:read']);
    });
  });

  describe('API keys', () => {
    const create = (body: Row) => request(app).post(KEYS).set(as(ids.owner)).send({ key_type: 'service', ...body });

    it('create, get, list by cursor, details, update, revoke', async () => {
      const made: string[] = [];
      for (let n = 1; n <= 5; n++) {
        const res = await create({ name: `Key ${n} ${tag}`, scopes: ['people:read', 'admin.directory.users:GET'], allowed_ips: ['10.0.0.0/8', '192.0.2.7'] });
        expect(res.status).toBe(201);
        const key = parseCoreReply('api_keys.create', res.body).data;
        expect(key).toMatchObject({ key_type: 'service', scopes: ['people:read'], allowed_ips: ['10.0.0.0/8', '192.0.2.7'] });
        expect(key.key.length).toBeGreaterThan(20);
        made.push(key.id);
      }

      const listed = await walk('api_keys.list', KEYS);
      expect(listed).toEqual([...made].reverse());

      const got = await request(app).get(`${KEYS}/${made[0]}`).set(as(ids.owner));
      expect(JSON.stringify(got.body)).not.toMatch(/key_hash/);
      expect(parseCoreReply('api_keys.get', got.body).data).toMatchObject({ id: made[0] });
      const missing = await request(app).get(`${KEYS}/${MISSING}`).set(as(ids.owner));
      expect([missing.status, code(missing.body)]).toEqual([404, 'not_found']);

      const details = await request(app).get(`${KEYS}/details`).set(as(ids.owner));
      expect((details.body.data as Row[]).find((d) => d.id === made[0])).toMatchObject({
        key_type: 'service', status: 'active', outdated_permissions: [], outdated_configuration: [], relay_patterns: ['admin.directory.users:GET'],
      });

      const changed = await request(app).patch(`${KEYS}/${made[0]}`).set(as(ids.owner)).send({ scopes: ['people:read', 'groups:read'] });
      expect(parseCoreReply('api_keys.update', changed.body).data.scopes).toEqual(['people:read', 'groups:read']);

      const revoked = await request(app).delete(`${KEYS}/${made[1]}`).set(as(ids.owner));
      expect(revoked.status).toBe(200);
      expect(parseCoreReply('api_keys.revoke', revoked.body).data.revoked_at).not.toBeNull();

      const usage = await request(app).get(`${KEYS}/${made[0]}/usage?limit=5`).set(as(ids.owner));
      expect(usage.body).toEqual({ data: [], next_cursor: null });
    });

    it('a scope that is not a core permission name is refused with 400 at create and update', async () => {
      const before = (await db.query('SELECT count(*)::int AS n FROM api_keys WHERE organization_id = $1', [org])).rows[0].n;
      const res = await create({ name: `Old ${tag}`, scopes: ['people:read', 'users:read'] }); // vocabulary-allow: the retired name, quoted to refuse it
      expect([res.status, code(res.body)]).toEqual([400, 'invalid_scope']);
      expect(errorReply.parse(res.body).error.details).toEqual({ invalid_permissions: ['users:read'] }); // vocabulary-allow: the retired name, quoted to refuse it
      expect((await db.query('SELECT count(*)::int AS n FROM api_keys WHERE organization_id = $1', [org])).rows[0].n).toBe(before);

      const key = parseCoreReply('api_keys.create', (await create({ name: `Good ${tag}`, scopes: ['people:read'] })).body).data;
      const upd = await request(app).patch(`${KEYS}/${key.id}`).set(as(ids.owner)).send({ scopes: ['user:read'] });
      expect([upd.status, code(upd.body)]).toEqual([400, 'invalid_scope']);
      const row = await db.query('SELECT scopes FROM api_keys WHERE id = $1', [key.id]);
      expect(row.rows[0].scopes).toEqual(['people:read']);
    });

    it('a stored configuration that is not read: the key is refused, listed and not renewed', async () => {
      const sent = { vendor_name: 'Example', allowed_actors: ['ann@example.test'] };
      const key = parseCoreReply('api_keys.create', (await create({ name: `Vendor ${tag}`, key_type: 'vendor', scopes: ['people:read'], vendor_config: sent })).body).data;
      const { authenticateApiKey } = await import('../../middleware/api-key-auth.js');
      const keyed = express();
      keyed.use(authenticateApiKey);
      keyed.get('/x', (_req, res) => res.json({ data: true }));
      const use = (email: string) => request(keyed).get('/x').set('X-API-Key', key.key).set('X-Actor-Name', 'Ann').set('X-Actor-Email', email);
      expect((await use('ann@example.test')).status).toBe(200);
      expect(code((await use('bob@example.test')).body)).toBe('actor_not_allowed');

      await db.query(`UPDATE helios_api_key_details SET vendor_config = '{"allowedActors":["ann@example.test"]}' WHERE api_key_id = $1`, [key.id]);
      for (const email of ['ann@example.test', 'bob@example.test']) {
        const res = await use(email);
        expect([res.status, code(res.body)]).toEqual([403, 'outdated_configuration']);
      }
      const details = await request(app).get(`${KEYS}/details`).set(as(ids.owner));
      expect((details.body.data as Row[]).find((d) => d.id === key.id)).toMatchObject({ outdated_configuration: ['vendor_config.allowedActors'] });
      const renewed = await request(app).post(`${KEYS}/${key.id}/renew`).set(as(ids.owner)).send({});
      expect([renewed.status, code(renewed.body)]).toEqual([409, 'outdated_configuration']);
    });

    it('a stored name that is not a permission grants nothing: the key is refused and the item does not list it', async () => {
      const key = parseCoreReply('api_keys.create', (await create({ name: `Stored ${tag}`, scopes: ['people:read'] })).body).data;
      // As a key made before the move to core's names would hold it.
      await db.query(`UPDATE api_keys SET scopes = ARRAY['people:read', 'users:read'] WHERE id = $1`, [key.id]); // vocabulary-allow: the retired name, quoted to refuse it

      const { authenticateApiKey } = await import('../../middleware/api-key-auth.js');
      const keyed = express();
      keyed.use(authenticateApiKey);
      keyed.get('/x', (req, res) => res.json({ permissions: req.apiKey?.permissions ?? null }));
      const res = await request(keyed).get('/x').set('X-API-Key', key.key);
      expect([res.status, res.body.error?.code]).toEqual([403, 'outdated_permissions']);

      const item = await request(app).get(`${KEYS}/${key.id}`).set(as(ids.owner));
      expect(parseCoreReply('api_keys.get', item.body).data.scopes).toEqual(['people:read']);
      const details = await request(app).get(`${KEYS}/details`).set(as(ids.owner));
      expect((details.body.data as Row[]).find((d) => d.id === key.id)).toMatchObject({ outdated_permissions: ['users:read'] }); // vocabulary-allow: the retired name, quoted to refuse it
      const renew = await request(app).post(`${KEYS}/${key.id}/renew`).set(as(ids.owner)).send({});
      expect([renew.status, code(renew.body)]).toEqual([409, 'outdated_permissions']);
    });

    it('a session without the permission is refused as before', async () => {
      const res = await create({ name: `Tech ${tag}`, scopes: ['people:read'] }).set(as(ids.tech));
      expect([res.status, res.body.error?.details?.permission]).toEqual([403, 'admin:full']);
      const read = await request(app).get(`${KEYS}/details`).set(as(ids.member));
      expect([read.status, read.body.error?.details?.permission]).toEqual([403, 'api_keys:read']);
    });
  });
});
