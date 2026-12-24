/**
 * The reference data routes (departments, locations, cost centers, job titles,
 * data quality, labels) take and send snake_case fields only: a field sent
 * under its new name reaches the database, one sent under its old name is
 * refused with 400 and the new name, and no reply has a camelCase key.
 *
 * The real routers and services run; the database is a stand-in that records
 * what it is sent. The same writes against a real database are in
 * db/directory-on-core.db.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { retiredName } from '../lib/retired-names.js';

type Row = Record<string, any>;

const ORG = '00000000-0000-4000-8000-000000000001';
const ID = '40000000-0000-4000-8000-000000000001';
const PARENT = '40000000-0000-4000-8000-000000000002';
const NOW = new Date('2026-12-01T10:00:00Z');

/** One row with every column these routes read. */
const ROW: Row = {
  id: ID, name: 'Ops', code: 'OPS', type: 'site', description: null, parent_id: null, parent_name: null,
  is_active: true, created_at: NOW, updated_at: NOW, depth: 0, count: '3', person_count: '3', slug: 'google_workspace',
  canonical_name: 'entity.user', label_singular: 'Person', label_plural: 'People',
};
const CHILD: Row = { ...ROW, id: PARENT, parent_id: ID, is_active: false, depth: 1, person_count: '2' };

const sent: Array<{ sql: string; params: any[] }> = [];
const query = async (text: string, params: any[] = []): Promise<{ rows: Row[] }> => {
  const sql = text.replace(/\s+/g, ' ').trim();
  sent.push({ sql, params });
  if (/LOWER\(/.test(sql)) return { rows: [] };
  if (/WITH RECURSIVE location_tree/.test(sql)) return { rows: [ROW, CHILD] };
  return { rows: [ROW] };
};
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query, inTransaction: async (work: () => Promise<unknown>) => work() },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
let permissions = ['admin:full'];
const session = (req: any, _res: any, next: any) => {
  req.user = { userId: ID, email: 'ada@example.test', organizationId: ORG, permissions };
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({ requireAuth: session, authenticateToken: session }));

const BASE = '/api/v1/organization';
const app = express();
app.use(express.json());
app.use(session);
for (const area of ['departments', 'locations', 'cost-centers', 'job-titles', 'data-quality', 'labels']) {
  app.use(`${BASE}/${area}`, (await import(`../routes/${area}.routes.js`)).default);
}

const send = (verb: 'get' | 'post' | 'put', path: string, body?: object) => {
  const call = request(app)[verb](`${BASE}${path}`);
  return body ? call.send(body) : call;
};
/** The parameters of the one statement that matches. */
function paramsOf(sql: RegExp): any[] {
  const hits = sent.filter((q) => sql.test(q.sql));
  expect(hits).toHaveLength(1);
  return hits[0].params;
}
const fieldsOf = (body: any): string[] => (body.error.details.fields ?? body.error.details).map((f: { field: string }) => f.field);

/** Every key in a reply, however deep. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
}

beforeEach(() => {
  sent.length = 0;
  permissions = ['admin:full'];
});

describe('a field under its new name is read', () => {
  // Padded, because a validator under the wrong name would leave the spaces in.
  const department = { org_unit_id: ' ou-1 ', org_unit_path: ' /Ops ', auto_sync_to_ou: true };
  const location = { parent_id: PARENT, address_line1: ' 1 Main St ', address_line2: ' Floor 2 ', postal_code: ' K1A 0A1 ' };

  it('departments', async () => {
    expect((await send('post', '/departments', { name: 'Ops', ...department })).status).toBe(201);
    expect(paramsOf(/INSERT INTO helios_department_details/)).toEqual([ID, 'ou-1', '/Ops', true]);

    sent.length = 0;
    expect((await send('put', `/departments/${ID}`, { ...department, is_active: false })).status).toBe(200);
    expect(paramsOf(/INSERT INTO helios_department_details/)).toEqual([ID, 'ou-1', '/Ops', true]);
    expect(paramsOf(/^UPDATE departments/)[3]).toBe(false);
  });

  it('locations', async () => {
    expect((await send('post', '/locations', { name: 'HQ', ...location })).status).toBe(201);
    expect(paramsOf(/^INSERT INTO locations/).slice(3, 7)).toEqual([PARENT, '1 Main St', 'Floor 2', 'K1A 0A1']);

    sent.length = 0;
    const details = { type: 'warehouse', description: 'Stock', city: 'Ottawa', country: 'CA', latitude: 45.4, longitude: -75.7 };
    expect((await send('put', `/locations/${ID}`, { ...location, ...details, is_active: false })).status).toBe(200);
    expect(paramsOf(/^UPDATE locations/)).toEqual([undefined, undefined, PARENT, '1 Main St', 'Floor 2', 'K1A 0A1', undefined, false, ID, ORG, true]);
    expect(paramsOf(/INSERT INTO helios_location_details/)).toEqual([ID, 'warehouse', 'Stock', 'Ottawa', null, 'CA', 45.4, -75.7]);
  });

  it('cost centers and job titles', async () => {
    expect((await send('put', `/cost-centers/${ID}`, { is_active: false })).status).toBe(200);
    expect(paramsOf(/^UPDATE cost_centers/)[3]).toBe(false);
    expect((await send('put', `/job-titles/${ID}`, { is_active: false })).status).toBe(200);
    expect(paramsOf(/^UPDATE job_titles/)[2]).toBe(false);
  });

  it('data quality', async () => {
    const resolved = await send('post', '/data-quality/resolve-orphan', { entity_type: 'department', orphaned_value: 'Sales', resolution: 'map', target_id: ID });
    expect([resolved.status, resolved.body]).toEqual([200, { data: { affected: 0 } }]);
    expect((await send('post', '/data-quality/resolve-orphan', { entity_type: 'department', orphaned_value: 'Sales', resolution: 'create' })).status).toBe(200);
    expect(sent.some((q) => q.params.includes('Sales'))).toBe(true);
    const imported = await send('post', '/data-quality/auto-import', { entity_type: 'locations' });
    expect([imported.status, imported.body]).toEqual([200, { data: { imported: 0 } }]);
    const untargeted = await send('post', '/data-quality/resolve-orphan', { entity_type: 'department', orphaned_value: 'Sales', resolution: 'map' });
    expect([untargeted.status, fieldsOf(untargeted.body)]).toEqual([400, ['target_id']]);
  });
});

describe('the Master Data forms are accepted as the screen sends them', () => {
  // The same bodies as in the front end's MasterDataSection.test.tsx: an empty field is null.
  const department = { name: 'Engineering', description: null as null, parent_id: null as null, org_unit_path: '/Engineering', auto_sync_to_ou: true };
  const location = {
    name: 'Tower', code: null as null, type: 'office', description: null as null, parent_id: PARENT, address_line1: '1 Main St',
    city: 'Ottawa', stateProvince: 'ON', postal_code: 'K1A 0A1', country: null as null, timezone: null as null,
  };
  const topLocation = { ...location, parent_id: null as null };
  const costCenter = { code: 'CC-1', name: 'Operations', description: null as null, department_id: null as null, is_active: true };
  const jobTitle = { name: 'Lead', department_id: null as null };

  it.each<[string, object]>([
    ['departments', department], ['locations', location], ['locations', topLocation], ['cost-centers', costCenter], ['job-titles', jobTitle],
  ])('%s: create and update', async (area, body) => {
    const made = await send('post', `/${area}`, body);
    expect([made.status, made.body.error]).toEqual([201, undefined]);
    const changed = await send('put', `/${area}/${ID}`, body);
    expect([changed.status, changed.body.error]).toEqual([200, undefined]);
  });

  it('on update a null parent clears it, and a parent that is not sent is kept', async () => {
    for (const area of ['departments', 'locations']) {
      const update = new RegExp(`^UPDATE ${area} .*parent_id = CASE WHEN \\$(\\d+)::boolean THEN \\$3::uuid ELSE parent_id END`);
      const updates: Array<[{ name?: string; parent_id?: string | null }, boolean]> = [
        [{ parent_id: null }, true], [{ parent_id: PARENT }, true], [{ name: 'Same' }, false],
      ];
      for (const [body, replaces] of updates) {
        sent.length = 0;
        expect((await send('put', `/${area}/${ID}`, body)).status).toBe(200);
        const params = paramsOf(update);
        const flag = Number(update.exec(sent.find((q) => update.test(q.sql))!.sql)![1]);
        expect([params[2] ?? null, params[flag - 1]]).toEqual([body.parent_id ?? null, replaces]);
      }
    }
  });
});

describe('a refused value names the field as it is sent', () => {
  const cases: Array<['post' | 'put', string, object]> = [
    ['post', '/departments', { name: 'Ops', auto_sync_to_ou: 'maybe' }],
    ['put', `/departments/${ID}`, { auto_sync_to_ou: 'maybe', is_active: 'maybe' }],
    ['post', '/locations', { name: 'HQ', parent_id: 'x' }],
    ['put', `/locations/${ID}`, { parent_id: 'x', is_active: 'maybe' }],
    ['post', '/cost-centers', { code: 'A', name: 'A', budget_amount: 'x', budget_currency: 'x', fiscal_year: 'x' }],
    ['put', `/cost-centers/${ID}`, { budget_amount: 'x', budget_currency: 'x', fiscal_year: 'x', is_active: 'maybe' }],
    ['put', `/job-titles/${ID}`, { is_active: 'maybe' }],
    ['post', '/data-quality/resolve-orphan', { entity_type: 'x', orphaned_value: ' ', target_id: 'x' }],
    ['post', '/data-quality/auto-import', { entity_type: 'x' }],
  ];
  it.each(cases)('%s %s', async (verb, path, body) => {
    const res = await send(verb, path, body);
    expect(res.status).toBe(400);
    expect(fieldsOf(res.body)).toEqual(expect.arrayContaining(Object.keys(body).filter((k) => k.includes('_'))));
  });
});

describe('a field under its old name is refused, and nothing is written', () => {
  const departments = { orgUnitId: 'org_unit_id', orgUnitPath: 'org_unit_path', autoSyncToOu: 'auto_sync_to_ou', isActive: 'is_active' };
  const locations = {
    parentId: 'parent_id', addressLine1: 'address_line1', addressLine2: 'address_line2', postalCode: 'postal_code', isActive: 'is_active',
  };
  const costCenters = { budgetAmount: 'budget_amount', budgetCurrency: 'budget_currency', fiscalYear: 'fiscal_year', isActive: 'is_active' };
  const quality = { entityType: 'entity_type', orphanedValue: 'orphaned_value', targetId: 'target_id' };
  const routes: Array<['post' | 'put', string, Record<string, string>]> = [
    ['post', '/departments', departments], ['put', `/departments/${ID}`, departments],
    ['post', '/locations', locations], ['put', `/locations/${ID}`, locations],
    ['post', '/cost-centers', costCenters], ['put', `/cost-centers/${ID}`, costCenters],
    ['post', '/job-titles', { isActive: 'is_active' }], ['put', `/job-titles/${ID}`, { isActive: 'is_active' }],
    ['post', '/data-quality/resolve-orphan', quality], ['post', '/data-quality/auto-import', quality],
  ];
  const cases = routes.flatMap(([verb, path, names]) =>
    Object.entries(names).map(([old, now]): ['post' | 'put', string, string, string] => [verb, path, old, now]));

  it.each(cases)('%s %s: %s -> %s', async (verb, path, old, now) => {
    const res = await send(verb, path, { code: 'A', name: 'A', [old]: 'x' });
    expect([res.status, res.body]).toEqual([400, { error: { code: 'invalid_request', message: `${old} is no longer accepted; use ${now}.` } }]);
    expect(sent).toEqual([]);
  });

  it.each(cases)('%s %s: %s without the permission is a plain 403', async (verb, path, old, now) => {
    permissions = [];
    const res = await send(verb, path, { [old]: 'x' });
    expect([res.status, res.body.error.code]).toEqual([403, 'forbidden']);
    expect(JSON.stringify(res.body)).not.toContain(old);
    expect(JSON.stringify(res.body)).not.toContain(now);
  });

  it('an old name in the query string is refused too', async () => {
    const res = await send('put', `/departments/${ID}?isActive=false`, {});
    expect([res.status, res.body.error.message]).toEqual([400, 'isActive is no longer accepted; use is_active.']);
    expect(sent).toEqual([]);
  });

  it('only an object has fields to refuse', () => {
    const retired = { isActive: 'is_active' };
    expect(retiredName({ isActive: null }, retired)).toBe('isActive');
    expect(retiredName(Object.assign([], { isActive: true }), retired)).toBeNull();
    expect(retiredName([{ isActive: true }], retired)).toBeNull();
    for (const source of [undefined, null, 'isActive', { is_active: true }]) expect(retiredName(source, retired)).toBeNull();
  });
});

describe('replies', () => {
  it('the location tree', async () => {
    const res = await send('get', '/locations/tree');
    const node = { id: ID, name: 'Ops', code: 'OPS', type: 'site', description: null as null, parent_id: null as null, is_active: true, person_count: 3, depth: 0 };
    expect(res.body).toEqual({
      data: [{ ...node, children: [{ ...node, id: PARENT, parent_id: ID, is_active: false, person_count: 2, depth: 1, children: [] }] }],
    });
  });

  it('labels say what provides an entity in provided_by', async () => {
    const provided = { available: true, provided_by: ['google_workspace'] };
    expect((await send('get', '/labels/with-availability')).body.data.availability['entity.access_group']).toEqual(provided);
    expect((await send('get', '/labels/available-entities/detailed')).body.data['entity.access_group']).toEqual(provided);
  });

  it('the OpenAPI Department schema names the fields a department has', async () => {
    const { swaggerSpec } = await import('../config/swagger.js');
    const schema = (swaggerSpec as any).components.schemas.Department;
    const department = (await send('get', `/departments/${ID}`)).body.data;
    expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(department).sort());
  });

  it('the OpenAPI document has both data quality writes, with the new names', async () => {
    const { swaggerSpec } = await import('../config/swagger.js');
    const required = (path: string) => (swaggerSpec as any).paths[`/api/v1/organization/data-quality/${path}`]?.post
      .requestBody.content['application/json'].schema.required;
    expect(required('auto-import')).toEqual(['entity_type']);
    expect(required('resolve-orphan')).toEqual(['entity_type', 'orphaned_value', 'resolution']);
  });

  it('the data quality report', async () => {
    expect(Object.keys((await send('get', '/data-quality/report')).body.data).sort())
      .toEqual(['cost_centers', 'departments', 'locations', 'managers', 'timestamp']);
  });

  it('the people of a location and a cost center are read with the column names', async () => {
    for (const path of [`/locations/${ID}/users`, `/cost-centers/${ID}/users`]) {
      sent.length = 0;
      expect((await send('get', path)).status).toBe(200);
      expect(sent[0].sql).toContain('u.first_name, u.last_name, u.job_title_name');
    }
  });

  it('no reply of a GET route has a camelCase key', async () => {
    const lists = ['departments', 'locations', 'cost-centers', 'job-titles'].flatMap((l) => [`/${l}`, `/${l}/details`, `/${l}/${ID}`]);
    const others = ['/locations/tree', '/labels', '/labels/with-availability', '/labels/available-entities', '/labels/available-entities/detailed',
      ...['orphans', 'report', 'departments', 'locations', 'cost-centers', 'managers'].map((q) => `/data-quality/${q}`)];
    for (const path of [...lists, ...others]) {
      const res = await send('get', path);
      expect([path, res.status]).toEqual([path, 200]);
      expect([path, keysOf(res.body).filter((k) => /[a-z][A-Z]/.test(k))]).toEqual([path, []]);
    }
  });
});
