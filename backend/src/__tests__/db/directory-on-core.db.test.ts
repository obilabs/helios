/**
 * The directory lists, feature flags and email settings in @obilabs/core's
 * reply shapes, against a real database (CI "Seed Schema Contract" job).
 * Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * The unit contract test (core-shapes-directory.test.ts) answers SQL from a
 * stand-in; this one sends the routes' own SQL to the fresh-install schema:
 * every list walks its pages with `limit` and `cursor`, and every reply
 * strict-parses with core's parseCoreReply (unknown keys fail).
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
const domain = `directory-${tag}.example`;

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

run('Directory lists, features and email settings on core (real database)', () => {
  const ids = { owner: '', member: '' };
  let app: Express;
  const as = (who: string) => ({ Cookie: `session=${who}` });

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
    let qs = '?limit=2';
    for (let page = 0; page < 50; page++) {
      const res = await request(app).get(`${path}${qs}`).set(as(ids.owner));
      expect(res.status).toBe(200);
      const body = parseCoreReply(endpoint, res.body) as { data: Row[]; next_cursor: string | null };
      expect(body.data.length).toBeLessThanOrEqual(2);
      seen.push(...body.data.map((r) => String(r[key])));
      if (!body.next_cursor) return seen;
      qs = `?limit=2&cursor=${encodeURIComponent(body.next_cursor)}`;
    }
    throw new Error('list did not end');
  }

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Directory test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.member = await person('member');

    const load = async (file: string) => ((await import(`../../routes/${file}.routes.js`)) as { default: Router }).default;
    app = express();
    app.use(express.json());
    app.use('/api/v1/organization/departments', await load('departments'));
    app.use('/api/v1/organization/locations', await load('locations'));
    app.use('/api/v1/organization/cost-centers', await load('cost-centers'));
    app.use('/api/v1/organization/job-titles', await load('job-titles'));
    app.use('/api/v1/organization/feature-flags', await load('feature-flags'));
    app.use('/api/v1/settings/email', await load('email-settings'));
  });

  afterAll(async () => {
    await db.close();
  });

  const lists: Array<[string, string, (n: number) => Row, Row]> = [
    ['job_titles', 'job-titles', (n) => ({ name: `Title ${n} ${tag}` }), { description: 'Renamed' }],
    ['cost_centers', 'cost-centers', (n) => ({ code: `CC${n}-${tag}`, name: `Centre ${n}` }), { name: 'Renamed' }],
    ['departments', 'departments', (n) => ({ name: `Dept ${n} ${tag}` }), { name: `Renamed ${tag}` }],
    ['locations', 'locations', (n) => ({ name: `Site ${n} ${tag}`, type: 'office', city: 'Ottawa', address_line1: '1 Main St' }), { name: `Renamed ${tag}` }],
  ];

  it.each(lists)('%s: create, get, list by cursor, details, update, delete', async (name, segment, make, change) => {
    const path = `/api/v1/organization/${segment}`;
    const ep = (verb: string) => `${name}.${verb}` as CoreEndpoint;

    const made: string[] = [];
    for (let n = 1; n <= 5; n++) {
      const res = await request(app).post(path).set(as(ids.owner)).send(make(n));
      expect(res.status).toBe(201);
      made.push(String((parseCoreReply(ep('create'), res.body).data as Row).id));
    }

    const seen = await walk(ep('list'), path);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining(made));

    const got = await request(app).get(`${path}/${made[0]}`).set(as(ids.owner));
    expect(parseCoreReply(ep('get'), got.body).data).toMatchObject({ id: made[0] });

    const details = await request(app).get(`${path}/details`).set(as(ids.owner));
    expect(details.status).toBe(200);
    expect(details.body.data.find((d: Row) => d.id === made[0])).toMatchObject({ person_count: 0 });

    const updated = await request(app).put(`${path}/${made[0]}`).set(as(ids.owner)).send({ ...make(1), ...change });
    expect(updated.status).toBe(200);
    expect(parseCoreReply(ep('update'), updated.body).data).toMatchObject({ id: made[0], ...('name' in change ? { name: change.name } : {}) });

    const refused = await request(app).get(path).set(as(ids.member));
    expect(refused.status).toBe(403);

    const removed = await request(app).delete(`${path}/${made[1]}`).set(as(ids.owner));
    expect(removed.status).toBe(204);
    const gone = await request(app).get(`${path}/${made[1]}`).set(as(ids.owner));
    expect(gone.status).toBe(404);
    expect(errorReply.parse(gone.body).error.code).toBe('not_found');
  });

  it('the fields that are not core\'s own are stored and answered under the same names', async () => {
    const O = '/api/v1/organization';
    const call = async (verb: 'get' | 'post' | 'put', path: string, body?: Row): Promise<any> => {
      const req = request(app)[verb](`${O}${path}`).set(as(ids.owner));
      const res = await (body ? req.send(body) : req);
      expect([path, res.status]).toEqual([path, verb === 'post' ? 201 : 200]);
      return res.body.data;
    };
    const entry = (rows: Row[], id: string) => rows.find((r) => r.id === id);

    const link = { org_unit_id: 'ou-1', org_unit_path: '/Linked', auto_sync_to_ou: true };
    const department = await call('post', '/departments', { name: `Linked ${tag}`, ...link });
    expect(entry(await call('get', '/departments/details'), department.id)).toMatchObject(link);
    const moved = { org_unit_id: 'ou-2', org_unit_path: '/Moved', auto_sync_to_ou: false };
    expect(await call('put', `/departments/${department.id}`, { ...moved, is_active: false })).toMatchObject({ is_active: false });
    expect(entry(await call('get', '/departments/details'), department.id)).toMatchObject(moved);

    // Core keeps a site out of another site, so the parent is a core region.
    const region = (await db.query(
      `INSERT INTO locations (organization_id, name, type) VALUES ($1, $2, 'region') RETURNING id`, [org, `East ${tag}`],
    )).rows[0].id;
    const address = { address_line1: '1 Main St', address_line2: 'Floor 2', postal_code: 'K1A 0A1' };
    const site = await call('post', '/locations', { name: `Tower ${tag}`, parent_id: region, ...address });
    expect(site).toMatchObject({ parent_id: region, ...address });
    const changed = { address_line1: '2 Main St', address_line2: 'Floor 3', postal_code: 'K1A 0A2', is_active: false };
    expect(await call('put', `/locations/${site.id}`, { ...changed, type: 'warehouse', city: 'Ottawa', latitude: 45.5 })).toMatchObject(changed);
    expect(entry(await call('get', '/locations/details'), site.id)).toMatchObject({ kind: 'warehouse', city: 'Ottawa', latitude: 45.5 });

    // A parent that is not sent stays; null clears it.
    const child = await call('post', '/departments', { name: `Child ${tag}`, parent_id: department.id });
    expect(await call('put', `/departments/${child.id}`, { description: 'x' })).toMatchObject({ parent_id: department.id });
    expect(await call('put', `/departments/${child.id}`, { parent_id: null })).toMatchObject({ parent_id: null });
    expect(await call('put', `/locations/${site.id}`, { code: 'T' })).toMatchObject({ parent_id: region });
    expect(await call('put', `/locations/${site.id}`, { parent_id: null })).toMatchObject({ parent_id: null });
    expect(await call('put', `/locations/${site.id}`, { parent_id: region })).toMatchObject({ parent_id: region });

    const centre = await call('post', '/cost-centers', { code: `U-${tag}`, name: `Used ${tag}` });
    expect(await call('put', `/cost-centers/${centre.id}`, { is_active: false })).toMatchObject({ is_active: false });
    const title = await call('post', '/job-titles', { name: `Lead ${tag}` });
    expect(await call('put', `/job-titles/${title.id}`, { is_active: false })).toMatchObject({ is_active: false });

    await db.query('UPDATE people SET location_id = $1, cost_center_id = $2 WHERE id = $3', [site.id, centre.id, ids.member]);
    const root = entry(await call('get', '/locations/tree'), region) as any;
    expect(root).toMatchObject({ parent_id: null, is_active: true, person_count: 0 });
    expect(root.children).toEqual([expect.objectContaining({ id: site.id, parent_id: region, is_active: false, person_count: 1 })]);
    for (const path of [`/locations/${site.id}/users`, `/cost-centers/${centre.id}/users`]) {
      const people = await call('get', path);
      expect(people).toEqual([expect.objectContaining({ id: ids.member, first_name: 'member', last_name: 'Test' })]);
      expect(Object.keys(people[0]).sort()).toEqual(['department', 'email', 'first_name', 'id', 'job_title_name', 'last_name', 'status']);
    }
    await db.query('UPDATE people SET location_id = NULL, cost_center_id = NULL WHERE id = $1', [ids.member]);
  });

  it('a department names its head and cost centre', async () => {
    const centre = await request(app).post('/api/v1/organization/cost-centers').set(as(ids.owner)).send({ code: `H-${tag}`, name: 'Head office' });
    const dept = await request(app).post('/api/v1/organization/departments').set(as(ids.owner)).send({ name: `Headed ${tag}` });
    const id = dept.body.data.id;
    await db.query('UPDATE departments SET head_id = $1, cost_center_id = $2 WHERE id = $3', [ids.owner, centre.body.data.id, id]);
    const got = await request(app).get(`/api/v1/organization/departments/${id}`).set(as(ids.owner));
    expect(parseCoreReply('departments.get', got.body).data).toMatchObject({
      head_id: ids.owner, head_name: 'owner Test', cost_center_id: centre.body.data.id, cost_center_name: 'Head office',
    });
  });

  it('features: the list walks by cursor and an update answers the core item', async () => {
    const keys = await walk('features.list', '/api/v1/organization/feature-flags', 'feature_key');
    expect(keys.length).toBeGreaterThan(0);
    const details = await request(app).get('/api/v1/organization/feature-flags/details').set(as(ids.owner));
    const changeable = details.body.data.find((f: Row) => !f.is_required && f.is_available);
    if (!changeable) return;
    const res = await request(app)
      .put(`/api/v1/organization/feature-flags/${changeable.feature_key}`)
      .set(as(ids.owner))
      .send({ is_enabled: !changeable.is_enabled });
    expect(res.status).toBe(200);
    expect(parseCoreReply('features.update', res.body).data).toMatchObject({ feature_key: changeable.feature_key, is_enabled: !changeable.is_enabled });
  });

  it('email settings: 404 before the first save, then the core item, never the credential', async () => {
    const before = await request(app).get('/api/v1/settings/email').set(as(ids.owner));
    expect(before.status).toBe(404);
    expect(errorReply.parse(before.body).error.code).toBe('not_found');

    const secret = `pw-${tag}`;
    const put = await request(app).put('/api/v1/settings/email').set(as(ids.owner)).send({
      provider: 'smtp',
      config: { host: '127.0.0.1', port: 1, secure: false, username: 'relay', password: secret },
      from_address: `helios@${domain}`,
      from_name: 'Helios',
    });
    expect(put.status).toBe(200);
    expect(JSON.stringify(put.body)).not.toContain(secret);
    expect(parseCoreReply('settings.email.update', put.body).data).toMatchObject({ provider: 'smtp', has_config: true });

    const get = await request(app).get('/api/v1/settings/email').set(as(ids.owner));
    expect(parseCoreReply('settings.email.get', get.body).data).toMatchObject({ from_address: `helios@${domain}`, from_name: 'Helios' });
    expect(JSON.stringify(get.body)).not.toContain(secret);
  });
});
