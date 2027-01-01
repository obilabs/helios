/**
 * PR 7b-1: the directory lists, the audit log and the settings routes serve
 * @obilabs/core endpoints in core's reply shapes.
 *
 * Served core endpoints (Helios path -> core endpoint):
 *   /organization/job-titles      job_titles.list/.get/.create/.update/.delete
 *   /organization/cost-centers    cost_centers.list/.get/.create/.update/.delete
 *   /organization/departments     departments.list/.get/.create/.update/.delete
 *   /organization/locations       locations.list/.get/.create/.update/.delete
 *   /organization/audit-logs      audit_logs.list (GET /), audit_logs.verify (GET /integrity)
 *   /organization/feature-flags   features.list (GET /), features.update (PUT /:key)
 *   /settings/email               settings.email.get (GET /), settings.email.update (PUT /)
 *
 * Every reply of a served endpoint strict-parses with core's parseCoreReply;
 * every refusal a handler sends parses with core's errorReply; every list
 * honours `limit` and `cursor` (walked page by page). Helios's own figures
 * (people counts, org-unit links, location kinds) are on each router's
 * GET /details, in the `{ data }` shape.
 *
 * The real routers, reply helpers and requirePermission run; the database is
 * an in-memory fake, the session is a stub.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply, parseCoreReply, type CoreEndpoint } from '@obilabs/core';

type Row = Record<string, any>;
type QueryResult = { rows: Row[]; rowCount?: number };

const ORG = '00000000-0000-4000-8000-000000000001';
const ADMIN_ID = '20000000-0000-4000-8000-000000000001';
const T1 = new Date('2026-12-01T10:00:00Z');
const T2 = new Date('2026-12-02T10:00:00Z');
const MISSING = '99999999-0000-4000-8000-000000000000';

const uuid = (prefix: string, i: number) => `${prefix}-0000-4000-8000-${String(i).padStart(12, '0')}`;

function jobTitleRow(i: number): Row {
  return { id: uuid('40000000', i), name: `Title ${String(i).padStart(3, '0')}`, description: i % 2 ? null : 'Does things',
    is_active: true, created_at: T1, updated_at: T2 };
}
function costCenterRow(i: number): Row {
  return { id: uuid('41000000', i), code: `CC${String(i).padStart(3, '0')}`, name: `Center ${i}`, description: null,
    is_active: i % 3 !== 0, created_at: T1, updated_at: T2 };
}
function department(i: number): Row {
  return { id: uuid('42000000', i), parent_id: i > 1 ? uuid('42000000', 1) : null, name: `Dept ${String(i).padStart(3, '0')}`,
    code: null, description: 'A team', head_id: null, head_name: null, cost_center_id: null, cost_center_name: null,
    is_active: true, created_at: T1, updated_at: T2 };
}
function location(i: number): Row {
  return { id: uuid('43000000', i), parent_id: null, parent_name: null, name: `Site ${String(i).padStart(3, '0')}`,
    type: 'site', code: null, address_line1: '1 Main St', address_line2: null, postal_code: 'A1A 1A1', timezone: null,
    is_active: true, created_at: T1, updated_at: T2 };
}
function auditRow(i: number): Row {
  return { id: uuid('44000000', i), actor_type: 'account', actor_id: ADMIN_ID, actor_name: 'Ada Admin',
    actor_email: 'ada@example.test', actor_ip: '127.0.0.1', provider_name: null, action: 'department.create',
    action_category: 'admin', target_type: 'department', target_id: 'x', target_name: 'Ops',
    changes_before: null, changes_after: { name: 'Ops' }, changed_fields: null, outcome: 'success',
    created_at: T1, chain_seq: String(100 - i), previous_hash: i === 25 ? null : 'a'.repeat(64), record_hash: 'b'.repeat(64) };
}

const TABLES = ['job_titles', 'cost_centers', 'departments', 'locations'] as const;
type Table = (typeof TABLES)[number];
const MAKERS: Record<Table, (i: number) => Row> = {
  job_titles: jobTitleRow, cost_centers: costCenterRow, departments: department, locations: location,
};

const state = {
  tables: {} as Record<Table, Row[]>,
  audit: [] as Row[],
  duplicate: false,
  inUse: 0,
  overrides: {} as Record<string, boolean>,
  email: null as Row | null,
  writes: 0,
};

function norm(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

const mockQuery = jest.fn(async (text: string, params: any[] = []): Promise<QueryResult> => {
  const sql = norm(text);

  // Feature flag overrides.
  if (/FROM feature_flags/.test(sql)) {
    return { rows: Object.entries(state.overrides).map(([feature_key, is_enabled]) => ({ feature_key, is_enabled })) };
  }
  if (/INSERT INTO feature_flags/.test(sql)) {
    state.overrides[params[0]] = params[1];
    return { rows: [] };
  }

  // Email settings.
  if (/INSERT INTO email_settings/.test(sql)) {
    state.writes++;
    const [, provider, config_envelope, from_address, from_name, reply_to, updated_by] = params;
    state.email = {
      organization_id: ORG, provider, config_envelope, from_address, from_name: from_name ?? null,
      reply_to: reply_to ?? null, last_test_at: null, last_test_outcome: null, last_test_error: null,
      last_send_at: null, last_send_outcome: null, last_send_error: null, queue_paused_at: null,
      queue_paused_by: null, queue_rate_per_minute: 60, updated_at: T2, updated_by: updated_by ?? null,
    };
    return { rows: [] };
  }
  if (/FROM email_settings/.test(sql)) {
    if (!state.email) return { rows: [] };
    return { rows: [{ ...state.email, has_config: state.email.config_envelope != null }] };
  }

  // Audit log.
  if (/FROM helios_audit_entries/.test(sql)) {
    const [limit, offset] = params.slice(-2);
    return { rows: state.audit.slice(offset, offset + limit) };
  }

  // In-use checks: the people who are there, and the deleted ones.
  if (/^SELECT count\(\*\) FILTER .* FROM people WHERE/s.test(sql)) return { rows: [{ here: state.inUse, deleted: 0 }] };

  // People counts (details).
  if (/^SELECT COUNT\(\*\) as count FROM (people|locations)/i.test(sql)) {
    return { rows: [{ count: String(state.inUse) }] };
  }

  const table = (/(?:FROM|INTO|UPDATE) (job_titles|cost_centers|departments|locations)\b/.exec(sql)?.[1]) as Table | undefined;
  if (table) {
    const rows = state.tables[table];
    if (/^INSERT INTO/.test(sql)) {
      state.writes++;
      const row = MAKERS[table](rows.length + 1000);
      rows.push(row);
      return { rows: [row] };
    }
    if (/^UPDATE/.test(sql)) {
      state.writes++;
      const id = params.find((p) => rows.some((r) => r.id === p));
      return { rows: rows.filter((r) => r.id === id) };
    }
    if (/^DELETE/.test(sql)) {
      state.writes++;
      state.tables[table] = rows.filter((r) => r.id !== params[0]);
      return { rows: [] };
    }
    if (/LOWER\((name|code)\) = LOWER/.test(sql)) {
      return { rows: state.duplicate ? [{ id: rows[0].id }] : [] };
    }
    if (/\bid = \$1/.test(sql)) {
      return { rows: rows.filter((r) => r.id === params[0]) };
    }
    if (/person_count/.test(sql)) {
      return { rows: rows.map((r) => ({ ...r, kind: 'office', person_count: 2 })) };
    }
    if (/LIMIT \$2 OFFSET \$3/.test(sql)) {
      const [, limit, offset] = params;
      return { rows: rows.slice(offset, offset + limit) };
    }
    return { rows };
  }
  if (/INSERT INTO helios_(department|location)_details/.test(sql)) return { rows: [] };
  return { rows: [] };
});

jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: async (work: () => Promise<unknown>) => work() },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../services/cache.service.js', () => ({
  cacheService: {
    get: async (): Promise<null> => null,
    set: async (): Promise<void> => undefined,
    del: async (): Promise<void> => undefined,
  },
}));
jest.unstable_mockModule('../lib/audit-chain.js', () => ({
  verifyAuditChain: async (): Promise<Record<string, unknown>> => ({ ok: true, checked_rows: 25, first_break_id: null, first_break_seq: null, first_break_reason: null }),
}));

let currentUser: Record<string, unknown> | null;
const stubSession = (req: any, res: any, next: any) => {
  if (!currentUser) return res.status(401).json({ error: { code: 'unauthorized', message: 'Sign in to continue.' } });
  req.user = currentUser;
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({ requireAuth: stubSession, authenticateToken: stubSession }));

const routers = {
  '/api/v1/organization/job-titles': (await import('../routes/job-titles.routes.js')).default,
  '/api/v1/organization/cost-centers': (await import('../routes/cost-centers.routes.js')).default,
  '/api/v1/organization/departments': (await import('../routes/departments.routes.js')).default,
  '/api/v1/organization/locations': (await import('../routes/locations.routes.js')).default,
  '/api/v1/organization/audit-logs': (await import('../routes/audit-logs.routes.js')).default,
  '/api/v1/organization/feature-flags': (await import('../routes/feature-flags.routes.js')).default,
  '/api/v1/settings/email': (await import('../routes/email-settings.routes.js')).default,
};
const { FEATURE_REGISTRY } = await import('../config/feature-registry.js');

const ADMIN = { userId: ADMIN_ID, email: 'ada@example.test', organizationId: ORG, permissions: ['admin:full'] };

function app(): Express {
  const a = express();
  a.use(express.json());
  for (const [path, router] of Object.entries(routers)) a.use(path, router);
  return a;
}

/** The error body must be core's error shape; returns its code. */
function errorCode(body: unknown): string {
  return errorReply.parse(body).error.code;
}

beforeEach(() => {
  for (const t of TABLES) state.tables[t] = Array.from({ length: 25 }, (_, i) => MAKERS[t](i + 1));
  state.audit = Array.from({ length: 25 }, (_, i) => auditRow(i + 1));
  state.duplicate = false;
  state.inUse = 0;
  state.overrides = {};
  state.email = null;
  state.writes = 0;
  currentUser = ADMIN;
  mockQuery.mockClear();
});

/** Walks a list with `limit` 10, parsing every page; returns every id (or key) seen. */
async function walk(endpoint: CoreEndpoint, path: string, key = 'id'): Promise<string[]> {
  const seen: string[] = [];
  let qs = '?limit=10';
  for (let page = 0; page < 20; page++) {
    const res = await request(app()).get(`${path}${qs}`);
    expect(res.status).toBe(200);
    const body = parseCoreReply(endpoint, res.body) as { data: Row[]; next_cursor: string | null };
    expect(body.data.length).toBeLessThanOrEqual(10);
    seen.push(...body.data.map((r) => r[key]));
    if (!body.next_cursor) return seen;
    qs = `?limit=10&cursor=${encodeURIComponent(body.next_cursor)}`;
  }
  throw new Error('list did not end');
}

// ---------------------------------------------------------------------------
// The controlled lists
// ---------------------------------------------------------------------------

type ListCase = [CoreList, string, Table, Record<string, unknown>, Record<string, unknown>];
type CoreList = 'job_titles' | 'cost_centers' | 'departments' | 'locations';
const LISTS: ListCase[] = [
  ['job_titles', 'job-titles', 'job_titles', { name: 'Engineer' }, { name: 'Senior Engineer', is_active: false }],
  ['cost_centers', 'cost-centers', 'cost_centers', { code: 'CC900', name: 'Research' }, { name: 'R&D' }],
  ['departments', 'departments', 'departments', { name: 'Ops', org_unit_path: '/Ops' }, { description: 'Runs things' }],
  ['locations', 'locations', 'locations', { name: 'Head office', type: 'headquarters', city: 'Ottawa' }, { code: 'HQ' }],
];

describe.each(LISTS)('%s', (name, segment, table, createBody, updateBody) => {
  const path = `/api/v1/organization/${segment}`;
  const ep = (verb: string) => `${name}.${verb}` as CoreEndpoint;

  it(`${name}.list replies in the core shape and honours limit and cursor`, async () => {
    const ids = await walk(ep('list'), path);
    expect(ids).toEqual(state.tables[table].map((r) => r.id));
  });

  it(`${name}.list without limit is one page of up to 100`, async () => {
    const res = await request(app()).get(path);
    const body = parseCoreReply(ep('list'), res.body) as { data: Row[]; next_cursor: string | null };
    expect(body.data).toHaveLength(25);
    expect(body.next_cursor).toBeNull();
  });

  it.each([['?limit=0'], ['?limit=501'], ['?limit=ten'], ['?limit=1&limit=2'], ['?cursor=not-a-cursor']])(
    `${name}.list refuses %s with a 400 error reply`,
    async (qs) => {
      const res = await request(app()).get(`${path}${qs}`);
      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('invalid_request');
    },
  );

  it(`${name}.get replies in the core shape; an unknown id is a 404 error reply`, async () => {
    const id = state.tables[table][3].id;
    const res = await request(app()).get(`${path}/${id}`);
    expect(res.status).toBe(200);
    expect(parseCoreReply(ep('get'), res.body).data).toMatchObject({ id });

    const missing = await request(app()).get(`${path}/${MISSING}`);
    expect(missing.status).toBe(404);
    expect(errorCode(missing.body)).toBe('not_found');
  });

  it(`${name}.create replies 201 in the core shape`, async () => {
    const res = await request(app()).post(path).send(createBody);
    expect(res.status).toBe(201);
    parseCoreReply(ep('create'), res.body);
  });

  it(`${name}.create refusals are error replies and write nothing`, async () => {
    const invalid = await request(app()).post(path).send({ description: 'no name' });
    expect(invalid.status).toBe(400);
    expect(errorCode(invalid.body)).toBe('invalid_request');
    expect(errorReply.parse(invalid.body).error.details).toBeDefined();

    state.duplicate = true;
    const taken = await request(app()).post(path).send(createBody);
    expect(taken.status).toBe(409);
    expect(errorCode(taken.body)).toBe('conflict');
    expect(state.writes).toBe(0);
  });

  it(`${name}.update replies in the core shape; an unknown id is a 404 error reply`, async () => {
    const id = state.tables[table][0].id;
    const res = await request(app()).put(`${path}/${id}`).send(updateBody);
    expect(res.status).toBe(200);
    expect(parseCoreReply(ep('update'), res.body).data).toMatchObject({ id });

    const missing = await request(app()).put(`${path}/${MISSING}`).send(updateBody);
    expect(missing.status).toBe(404);
    expect(errorCode(missing.body)).toBe('not_found');
  });

  it(`${name}.delete answers 204 with no body; refusals are error replies`, async () => {
    const id = state.tables[table][24].id;
    const res = await request(app()).delete(`${path}/${id}`);
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    parseCoreReply(ep('delete'), undefined);

    const missing = await request(app()).delete(`${path}/${MISSING}`);
    expect(missing.status).toBe(404);
    expect(errorCode(missing.body)).toBe('not_found');

    state.inUse = 3;
    const held = await request(app()).delete(`${path}/${state.tables[table][0].id}`);
    expect(held.status).toBeGreaterThanOrEqual(400);
    expect(held.status).toBeLessThan(500);
    errorCode(held.body);
  });

  it('GET /details gives the Helios figures per id in the { data } shape', async () => {
    const res = await request(app()).get(`${path}/details`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['data']);
    expect(res.body.data).toHaveLength(25);
    expect(res.body.data[0]).toMatchObject({ id: state.tables[table][0].id, person_count: 2 });
  });

  it('a session without the read permission is refused before the database is read', async () => {
    currentUser = { ...ADMIN, permissions: [] };
    const res = await request(app()).get(path);
    expect(res.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('locations: Helios kind and address details', () => {
  it('the core item keeps the core type; the Helios kind is on /details', async () => {
    const list = await request(app()).get('/api/v1/organization/locations');
    expect(parseCoreReply('locations.list', list.body).data[0].type).toBe('site');
    const details = await request(app()).get('/api/v1/organization/locations/details');
    expect(details.body.data[0]).toEqual({
      id: state.tables.locations[0].id, kind: 'office', description: null, city: null, state_province: null,
      country: null, latitude: null, longitude: null, person_count: 2,
    });
  });

  it('the tree is in the { data } shape', async () => {
    const res = await request(app()).get('/api/v1/organization/locations/tree');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['data']);
  });
});

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

describe('audit log', () => {
  const path = '/api/v1/organization/audit-logs';

  it('audit_logs.list replies in the core shape and honours limit and cursor', async () => {
    expect(await walk('audit_logs.list', path)).toEqual(state.audit.map((r) => r.id));
  });

  it('audit_logs.list refuses a bad limit, cursor or filter with an error reply', async () => {
    for (const qs of ['?limit=1000', '?cursor=zzz', '?startDate=not-a-date']) {
      const res = await request(app()).get(`${path}${qs}`);
      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('invalid_request');
    }
  });

  it('audit_logs.verify (GET /integrity) replies in the core shape', async () => {
    const res = await request(app()).get(`${path}/integrity`);
    expect(res.status).toBe(200);
    expect(parseCoreReply('audit_logs.verify', res.body).data.ok).toBe(true);
  });

  it('the review routes answer in the { data } and error shapes', async () => {
    const reviews = await request(app()).get(`${path}/reviews`);
    expect(Object.keys(reviews.body)).toEqual(['data']);
    const bad = await request(app()).patch(`${path}/${state.audit[0].id}/review`).send({ flagged: 'yes' });
    expect(bad.status).toBe(400);
    errorCode(bad.body);
    const missing = await request(app()).patch(`${path}/not-a-uuid/review`).send({ flagged: true });
    expect(missing.status).toBe(404);
    errorCode(missing.body);
  });

  it('a console log without a command is an error reply', async () => {
    const res = await request(app()).post(`${path}/console`).send({});
    expect(res.status).toBe(400);
    errorCode(res.body);
  });
});

// ---------------------------------------------------------------------------
// Feature flags
// ---------------------------------------------------------------------------

describe('features', () => {
  const path = '/api/v1/organization/feature-flags';

  it('features.list replies in the core shape and honours limit and cursor', async () => {
    const keys = await walk('features.list', path, 'feature_key');
    expect(keys).toEqual(FEATURE_REGISTRY.map((f) => f.key));
  });

  it('features.list refuses a bad limit with an error reply', async () => {
    const res = await request(app()).get(`${path}?limit=0`);
    expect(res.status).toBe(400);
    errorCode(res.body);
  });

  it('features.update (PUT /:key) replies in the core shape', async () => {
    const { featureFlagsService } = await import('../services/feature-flags.service.js');
    const changeable = (await featureFlagsService.getAllFlags()).find((f) => f.is_available && !f.is_required);
    expect(changeable).toBeDefined();
    const res = await request(app()).put(`${path}/${changeable!.feature_key}`).send({ is_enabled: !changeable!.is_enabled });
    expect(res.status).toBe(200);
    expect(parseCoreReply('features.update', res.body).data).toMatchObject({
      feature_key: changeable!.feature_key,
      is_enabled: !changeable!.is_enabled,
    });
  });

  it('features.update refusals are error replies', async () => {
    const unknown = await request(app()).put(`${path}/no.such.flag`).send({ is_enabled: true });
    expect(unknown.status).toBe(404);
    expect(errorCode(unknown.body)).toBe('not_found');
    const bad = await request(app()).put(`${path}/${FEATURE_REGISTRY[0].key}`).send({ is_enabled: 'yes' });
    expect(bad.status).toBe(400);
    expect(errorCode(bad.body)).toBe('invalid_request');
  });

  it('GET /details keeps the admin fields in the { data } shape', async () => {
    const res = await request(app()).get(`${path}/details`);
    expect(Object.keys(res.body)).toEqual(['data']);
    expect(res.body.data[0]).toHaveProperty('is_overridden');
  });
});

// ---------------------------------------------------------------------------
// Email settings
// ---------------------------------------------------------------------------

describe('email settings', () => {
  const path = '/api/v1/settings/email';
  const SECRET = 'smtp-password-never-returned';
  const SMTP_BODY = {
    provider: 'smtp',
    config: { host: '127.0.0.1', port: 1, secure: false, username: 'relay', password: SECRET },
    from_address: 'helios@example.com',
    from_name: 'Helios',
  };

  it('settings.email.get is a 404 error reply before the first save', async () => {
    const res = await request(app()).get(path);
    expect(res.status).toBe(404);
    expect(errorCode(res.body)).toBe('not_found');
  });

  it('settings.email.update (PUT) and settings.email.get reply in the core shape, without the config', async () => {
    const saved = await request(app()).put(path).send(SMTP_BODY);
    expect(saved.status).toBe(200);
    expect(parseCoreReply('settings.email.update', saved.body).data).toMatchObject({
      provider: 'smtp', has_config: true, from_address: 'helios@example.com',
    });
    expect(JSON.stringify(saved.body)).not.toContain(SECRET);

    const read = await request(app()).get(path);
    expect(read.status).toBe(200);
    parseCoreReply('settings.email.get', read.body);
    expect(JSON.stringify(read.body)).not.toContain(SECRET);
  });

  it('settings.email.update refuses invalid input with an error reply and writes nothing', async () => {
    const res = await request(app()).put(path).send({ provider: 'smtp', from_address: 'not an address' });
    expect(res.status).toBe(400);
    expect(errorCode(res.body)).toBe('invalid_request');
    expect(state.writes).toBe(0);
  });

  it('GET /config gives the form its fields and says which credentials are saved, never their values', async () => {
    await request(app()).put(path).send(SMTP_BODY);
    const res = await request(app()).get(`${path}/config`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      provider: 'smtp', configured: true, config_unreadable: false, secret_fields: { password: 'set' },
    });
    expect(res.body.data.config).toMatchObject({ host: '127.0.0.1', username: 'relay' });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
  });

  it('a test send that cannot be made is an error reply with a snake_case code', async () => {
    const res = await request(app()).post(`${path}/test`).send({});
    expect(res.status).toBe(400);
    expect(errorCode(res.body)).toMatch(/^[a-z][a-z0-9_]*$/);
  });
});
