/**
 * The shared refusals: who is refused, with which status, and in which shape.
 *
 * Every guard that refuses on behalf of many routes is driven through the
 * real middleware (and, for the target rule and the role checks, the real
 * organization router), with the database and the sign-in library mocked:
 *
 *   - requirePermission for a session and for an API key;
 *   - the session check (no session, an account that may no longer have
 *     one, a password that must be changed) and requireEmployee;
 *   - the target rule, as guardTarget and guardKnownTarget;
 *   - the role checks inline in the organization router;
 *   - CSRF;
 *   - API keys (format, unknown, revoked, expired, outdated names, address,
 *     vendor actor, a pairing key off the MTP surface, key with session);
 *   - the API proxies' administrator gate.
 *
 * 1. The statuses are pinned in one table. The table passes on the code
 *    before the refusals moved to core's shape and after: nobody is refused
 *    differently, and nobody who was let through is refused now.
 * 2. Every refusal's body is core's error shape (`errorReply`), with the
 *    stable code listed beside its status.
 * 3. The MTP surface keeps its frozen bodies.
 *
 * With REFUSAL_STATUS_OUT set, the observed statuses are written there as
 * JSON, so two checkouts can be compared.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import express, { Express, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { errorReply } from '@obilabs/core';

// ---------------------------------------------------------------------------
// People, keys and targets
// ---------------------------------------------------------------------------

const ORG = '00000000-0000-4000-8000-0000000000aa';
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Accounts: what the per-request account check reads for each. */
const ADMIN = id(1);
const TECH = id(2); // people and roles, no admin:full
const READER = id(3);
const CONTACT = id(4); // an outside administrator: not an employee
const MUST_CHANGE = id(5);
const SUSPENDED = id(6);

const ACCOUNTS: Record<string, Record<string, unknown>> = {
  [ADMIN]: { permissions: ['admin:full'] },
  [TECH]: { permissions: ['people:read', 'people:write', 'people:delete', 'roles:read', 'roles:write'] },
  [READER]: { permissions: ['people:read'] },
  [CONTACT]: { permissions: ['admin:full'], is_contact: true },
  [MUST_CHANGE]: { permissions: ['admin:full'], must_change_password: true },
  [SUSPENDED]: { permissions: ['admin:full'], account_status: 'suspended' },
};

/** Targets of the target rule: the facts the rule's query answers for each. */
const T_OWNER = id(101);
const T_ADMIN = id(102);
const T_OTHER = id(103);
const T_LAST_OWNER = id(104);
const T_LAST_ADMIN = id(105);
const T_MISSING = id(106);
const T_BROKEN = id(107);

const FACTS: Record<string, Record<string, boolean> | null> = {
  [T_OWNER]: { may_act: false, target_is_owner: true, target_is_admin: true },
  [T_ADMIN]: { may_act: false, target_is_owner: false, target_is_admin: true },
  [T_OTHER]: { may_act: false, target_is_owner: false, target_is_admin: false },
  [T_LAST_OWNER]: { may_act: true, target_is_owner: true, target_is_admin: true, no_other_owner: true, no_other_admin: true },
  [T_LAST_ADMIN]: { may_act: true, target_is_owner: false, target_is_admin: true, no_other_owner: false, no_other_admin: true },
  [T_MISSING]: null,
};

const keyOf = (c: string) => `helios_dev_${c.repeat(43)}`;
const hash = (key: string) => createHash('sha256').update(key).digest('hex');
const KEY = {
  reader: keyOf('R'),
  revoked: keyOf('V'),
  expired: keyOf('E'),
  outdated: keyOf('O'),
  addressBound: keyOf('A'),
  vendor: keyOf('D'),
  vendorListed: keyOf('L'),
  vendorNoActor: keyOf('N'),
  vendorOldNames: keyOf('M'),
  vendorUnknownName: keyOf('K'),
  vendorNotAList: keyOf('J'),
  serviceOldNames: keyOf('S'),
  rateNotUsable: keyOf('T'),
  pairing: keyOf('P'),
  unknown: keyOf('U'),
};
const keyRow = (over: Record<string, unknown>): Record<string, unknown> => ({
  id: id(900), organization_id: ORG, name: 'test key', type: 'service',
  permissions: ['people:read'], scopes: ['people:read'], relay_patterns: [] as string[],
  expires_at: null as string | null, is_active: true, vendor_config: null as unknown, service_config: null as unknown, rate_limit_config: null as unknown, ip_whitelist: null as string[] | null,
  ...over,
});
const KEY_ROWS: Record<string, Record<string, unknown>> = {
  [hash(KEY.reader)]: keyRow({}),
  [hash(KEY.revoked)]: keyRow({ is_active: false }),
  [hash(KEY.expired)]: keyRow({ expires_at: '2020-01-01T00:00:00.000Z' }),
  [hash(KEY.outdated)]: keyRow({ permissions: ['users:read'], scopes: ['users:read'] }), // vocabulary-allow: the retired name, quoted to refuse it
  [hash(KEY.addressBound)]: keyRow({ ip_whitelist: ['203.0.113.9'] }),
  [hash(KEY.vendor)]: keyRow({ type: 'vendor', vendor_config: {} }),
  [hash(KEY.vendorListed)]: keyRow({ type: 'vendor', vendor_config: { allowed_actors: ['listed@vendor.test'] } }),
  [hash(KEY.vendorOldNames)]: keyRow({ type: 'vendor', vendor_config: { allowedActors: ['listed@vendor.test'] } }),
  [hash(KEY.vendorUnknownName)]: keyRow({ type: 'vendor', vendor_config: { Allowed_Actors: ['listed@vendor.test'] } }),
  [hash(KEY.vendorNotAList)]: keyRow({ type: 'vendor', vendor_config: { allowed_actors: 'listed@vendor.test' } }),
  [hash(KEY.serviceOldNames)]: keyRow({ service_config: { systemName: 'HR' } }),
  [hash(KEY.rateNotUsable)]: keyRow({ rate_limit_config: { requests_per_minute: 0 } }),
  [hash(KEY.vendorNoActor)]: keyRow({ type: 'vendor', vendor_config: { requires_actor: false } }),
  [hash(KEY.pairing)]: keyRow({ type: 'helios-mtp-pairing' }),
};

// ---------------------------------------------------------------------------
// Mocks: the database and the sign-in library
// ---------------------------------------------------------------------------

type Rows = { rows: unknown[]; rowCount: number };
const rows = (r: unknown[]): Rows => ({ rows: r, rowCount: r.length });
const mockQuery = jest.fn(async (text: string, params: unknown[] = []): Promise<Rows> => {
  const sql = String(text);
  if (sql.includes('AS account_status')) {
    const account = ACCOUNTS[String(params[0])];
    if (!account) return rows([]);
    return rows([{
      account_status: 'active', person_deleted_at: null, must_change_password: false, is_contact: false, is_owner: false,
      ...account,
    }]);
  }
  if (sql.includes('core_may_act_on_person')) {
    const target = String(params[1]);
    if (target === T_BROKEN) throw new Error('database unavailable');
    const facts = target in FACTS ? FACTS[target] : { may_act: true, target_is_owner: false, target_is_admin: false };
    if (!facts) return rows([]);
    return rows([{ person_id: target, no_other_owner: false, no_other_admin: false, ...facts }]);
  }
  if (sql.includes('key_hash = $1')) {
    // Only the columns the statement asks for, as the database answers.
    const row = KEY_ROWS[String(params[0])];
    const asked = new Set(sql.slice(0, sql.indexOf('FROM')).match(/\w+/g));
    return rows(row ? [Object.fromEntries(Object.entries(row).filter(([column]) => asked.has(column)))] : []);
  }
  return rows([]);
});
const dbMock = {
  query: mockQuery,
  inTransaction: async (work: () => Promise<unknown>) => work(),
  getClient: async () => ({ query: mockQuery, release: (): void => undefined }),
  transaction: async (work: (c: unknown) => Promise<unknown>) => work({ query: mockQuery }),
};
jest.unstable_mockModule('../database/connection.js', () => ({ db: dbMock, default: dbMock }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../services/cache.service.js', () => ({
  cacheService: {
    get: async (): Promise<null> => null,
    set: async (): Promise<void> => undefined,
    del: async (): Promise<void> => undefined,
    invalidateDirectory: async (): Promise<void> => undefined,
  },
}));
// A session is the cookie `helios.session_token=<account id>`.
jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const account = /helios\.session_token=([0-9a-f-]+)/.exec(headers.get('cookie') ?? '')?.[1];
        if (!account) return null;
        return { user: { id: account, email: `${account}@corp.test`, organizationId: ORG }, session: { token: `t-${account}` } };
      },
    },
  },
}));

const { requirePermission } = await import('../middleware/require-permission.js');
const { authenticateToken, requireEmployee } = await import('../middleware/auth.js');
const { guardTarget, guardKnownTarget } = await import('../lib/account-guard.js');
const { csrfProtection } = await import('../middleware/csrf.js');
const { authenticateApiKey } = await import('../middleware/api-key-auth.js');
const { requireProxyAdmin } = await import('../middleware/proxy-admin-gate.js');
const organization = (await import('../routes/organization.routes.js')).default;

const passed = (_req: Request, res: Response) => res.status(200).json({ data: { passed: true } });

function app(): Express {
  const a = express();
  a.set('trust proxy', false);
  a.use(express.json());
  a.use(cookieParser());
  a.use(csrfProtection);
  a.use('/api/v1', authenticateApiKey);
  a.get('/api/v1/t/permission', requirePermission('people:read'), passed);
  a.post('/api/v1/t/permission', requirePermission('people:write'), passed);
  a.get('/api/v1/t/key', requirePermission('people:read', { from: 'api_key' }), passed);
  a.get('/api/v1/t/key-write', requirePermission('people:write', { from: 'api_key' }), passed);
  a.put('/api/v1/t/target/:userId', requirePermission('people:write'), guardTarget('userId', { removesAccess: true }), passed);
  a.put('/api/v1/t/known/:userId', requirePermission('people:write'), guardKnownTarget((req) => req.params.userId), passed);
  a.get('/api/v1/t/employee', authenticateToken, requireEmployee, passed);
  a.get('/api/v1/t/proxy', authenticateToken, requireProxyAdmin({ source: 'test-proxy', recordRefusal: async () => undefined }), passed);
  a.get('/api/v1/mtp/poll', passed);
  a.get('/api/v1/mtpfoo', passed);
  a.use('/api/v1/organization', organization);
  return a;
}

const CSRF = 'c'.repeat(64);
const as = (account: string) => `helios.session_token=${account}; helios_csrf=${CSRF}`;

type Call = () => request.Test;
interface Case {
  name: string;
  status: number;
  /** The stable code of the refusal (core's error.code). */
  code?: string;
  call: Call;
}

let api: Express;
const http = () => request(api);

const CASES: Case[] = [
  // requirePermission, session
  { name: 'session: no session', status: 401, code: 'unauthorized', call: () => http().get('/api/v1/t/permission') },
  { name: 'session: account may no longer sign in', status: 401, code: 'unauthorized', call: () => http().get('/api/v1/t/permission').set('Cookie', as(SUSPENDED)) },
  { name: 'session: password must be changed', status: 403, code: 'password_change_required', call: () => http().get('/api/v1/t/permission').set('Cookie', as(MUST_CHANGE)) },
  { name: 'session: missing permission', status: 403, code: 'forbidden', call: () => http().post('/api/v1/t/permission').set('Cookie', as(READER)).set('X-CSRF-Token', CSRF) },
  { name: 'session: holds the permission', status: 200, call: () => http().get('/api/v1/t/permission').set('Cookie', as(READER)) },
  { name: 'session: an API key cannot stand in', status: 401, code: 'unauthorized', call: () => http().get('/api/v1/t/permission').set('X-API-Key', KEY.reader) },
  // requireEmployee
  { name: 'employee: no session', status: 401, code: 'unauthorized', call: () => http().get('/api/v1/t/employee') },
  { name: 'employee: an outside administrator', status: 403, code: 'forbidden', call: () => http().get('/api/v1/t/employee').set('Cookie', as(CONTACT)) },
  { name: 'employee: staff', status: 200, call: () => http().get('/api/v1/t/employee').set('Cookie', as(READER)) },
  // the target rule (guardTarget, removesAccess)
  { name: 'target: owner', status: 403, code: 'owner_only', call: () => http().put(`/api/v1/t/target/${T_OWNER}`).set('Cookie', as(TECH)).set('X-CSRF-Token', CSRF) },
  { name: 'target: administrator', status: 403, code: 'admin_only', call: () => http().put(`/api/v1/t/target/${T_ADMIN}`).set('Cookie', as(TECH)).set('X-CSRF-Token', CSRF) },
  { name: 'target: refused', status: 403, code: 'target_refused', call: () => http().put(`/api/v1/t/target/${T_OTHER}`).set('Cookie', as(TECH)).set('X-CSRF-Token', CSRF) },
  { name: 'target: last owner', status: 409, code: 'last_owner', call: () => http().put(`/api/v1/t/target/${T_LAST_OWNER}`).set('Cookie', as(ADMIN)).set('X-CSRF-Token', CSRF) },
  { name: 'target: last administrator', status: 409, code: 'last_admin', call: () => http().put(`/api/v1/t/target/${T_LAST_ADMIN}`).set('Cookie', as(ADMIN)).set('X-CSRF-Token', CSRF) },
  { name: 'target: not found', status: 404, code: 'not_found', call: () => http().put(`/api/v1/t/target/${T_MISSING}`).set('Cookie', as(ADMIN)).set('X-CSRF-Token', CSRF) },
  { name: 'target: rule could not be checked', status: 500, code: 'internal_error', call: () => http().put(`/api/v1/t/target/${T_BROKEN}`).set('Cookie', as(ADMIN)).set('X-CSRF-Token', CSRF) },
  { name: 'target: allowed', status: 200, call: () => http().put(`/api/v1/t/target/${id(150)}`).set('Cookie', as(TECH)).set('X-CSRF-Token', CSRF) },
  { name: 'known target: owner', status: 403, code: 'owner_only', call: () => http().put(`/api/v1/t/known/${T_OWNER}`).set('Cookie', as(TECH)).set('X-CSRF-Token', CSRF) },
  { name: 'known target: unknown person passes', status: 200, call: () => http().put(`/api/v1/t/known/${T_MISSING}`).set('Cookie', as(TECH)).set('X-CSRF-Token', CSRF) },
  // role checks inline in the organization router
  { name: 'role: promote without admin:full', status: 403, code: 'forbidden', call: () => http().post(`/api/v1/organization/admins/promote/${id(150)}`).set('Cookie', as(TECH)).set('X-CSRF-Token', CSRF) },
  { name: 'role: demote without admin:full', status: 403, code: 'forbidden', call: () => http().post(`/api/v1/organization/admins/demote/${id(150)}`).set('Cookie', as(TECH)).set('X-CSRF-Token', CSRF) },
  { name: 'role: promote yourself', status: 400, code: 'own_role', call: () => http().post(`/api/v1/organization/admins/promote/${ADMIN}`).set('Cookie', as(ADMIN)).set('X-CSRF-Token', CSRF) },
  { name: 'role: grant without admin:full', status: 403, code: 'forbidden', call: () => http().put(`/api/v1/organization/users/${id(150)}/role`).set('Cookie', as(TECH)).set('X-CSRF-Token', CSRF).send({ role: 'reader' }) },
  { name: 'role: change your own role', status: 400, code: 'own_role', call: () => http().put(`/api/v1/organization/users/${ADMIN}/role`).set('Cookie', as(ADMIN)).set('X-CSRF-Token', CSRF).send({ role: 'reader' }) },
  { name: 'role: delete yourself', status: 400, code: 'self_delete', call: () => http().delete(`/api/v1/organization/users/${ADMIN}`).set('Cookie', as(ADMIN)).set('X-CSRF-Token', CSRF) },
  { name: 'role: create an administrator', status: 400, code: 'role_not_allowed', call: () => http().post('/api/v1/organization/users').set('Cookie', as(ADMIN)).set('X-CSRF-Token', CSRF).send({ email: 'new@corp.test', first_name: 'N', last_name: 'P', password: 'long-enough-1', role: 'admin' }) },
  { name: 'role: create with another role', status: 400, code: 'role_not_allowed', call: () => http().post('/api/v1/organization/users').set('Cookie', as(ADMIN)).set('X-CSRF-Token', CSRF).send({ email: 'new@corp.test', first_name: 'N', last_name: 'P', password: 'long-enough-1', role: 'reader' }) },
  // CSRF
  { name: 'csrf: no token', status: 403, code: 'csrf_failed', call: () => http().post('/api/v1/t/permission').set('Cookie', as(ADMIN)) },
  { name: 'csrf: wrong token', status: 403, code: 'csrf_failed', call: () => http().post('/api/v1/t/permission').set('Cookie', as(ADMIN)).set('X-CSRF-Token', 'd'.repeat(64)) },
  { name: 'csrf: token matches', status: 200, call: () => http().post('/api/v1/t/permission').set('Cookie', as(ADMIN)).set('X-CSRF-Token', CSRF) },
  // API keys
  { name: 'key: none on a key route', status: 401, code: 'unauthorized', call: () => http().get('/api/v1/t/key') },
  { name: 'key: a session cannot stand in', status: 401, code: 'unauthorized', call: () => http().get('/api/v1/t/key').set('Cookie', as(ADMIN)) },
  { name: 'key: missing permission', status: 403, code: 'forbidden', call: () => http().get('/api/v1/t/key-write').set('X-API-Key', KEY.reader) },
  { name: 'key: holds the permission', status: 200, call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.reader) },
  { name: 'key: sent with a session', status: 400, code: 'two_credentials', call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.reader).set('Cookie', as(ADMIN)) },
  { name: 'key: malformed', status: 401, code: 'api_key_invalid', call: () => http().get('/api/v1/t/key').set('X-API-Key', 'not-a-key') },
  { name: 'key: unknown', status: 401, code: 'api_key_invalid', call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.unknown) },
  { name: 'key: revoked', status: 401, code: 'api_key_revoked', call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.revoked) }, // vocabulary-allow: an error code
  { name: 'key: expired', status: 401, code: 'api_key_expired', call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.expired) },
  { name: 'key: outdated permission names', status: 403, code: 'outdated_permissions', call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.outdated) },
  { name: 'key: address not allowed', status: 403, code: 'address_not_allowed', call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.addressBound) },
  { name: 'key: vendor without actor headers', status: 400, code: 'actor_required', call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.vendor) },
  ...(['vendorOldNames', 'vendorUnknownName', 'vendorNotAList', 'serviceOldNames', 'rateNotUsable'] as const).map((name): Case => ({
    name: `key: stored configuration not read (${name})`, status: 403, code: 'outdated_configuration',
    call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY[name]).set('X-Actor-Name', 'Ann').set('X-Actor-Email', 'listed@vendor.test'),
  })),
  { name: 'key: vendor that need not name an actor', status: 200, call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.vendorNoActor) },
  { name: 'key: vendor actor not approved', status: 403, code: 'actor_not_allowed', call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.vendorListed).set('X-Actor-Name', 'Ann').set('X-Actor-Email', 'other@vendor.test') },
  { name: 'key: vendor actor approved', status: 200, call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.vendorListed).set('X-Actor-Name', 'Ann').set('X-Actor-Email', 'listed@vendor.test') },
  { name: 'key: pairing key off the MTP surface', status: 403, code: 'wrong_key_type', call: () => http().get('/api/v1/t/key').set('X-API-Key', KEY.pairing) },
  // the API proxies' administrator gate
  { name: 'proxy: not an administrator', status: 403, code: 'forbidden', call: () => http().get('/api/v1/t/proxy').set('Cookie', as(READER)) },
  { name: 'proxy: administrator', status: 200, call: () => http().get('/api/v1/t/proxy').set('Cookie', as(ADMIN)) },
];

const observed: Record<string, { status: number; body: unknown }> = {};

beforeAll(async () => {
  api = app();
  for (const c of CASES) {
    const res = await c.call();
    observed[c.name] = { status: res.status, body: res.body };
  }
});

afterAll(() => {
  const out = process.env['REFUSAL_STATUS_OUT'];
  if (out) {
    const statuses = Object.fromEntries(CASES.map((c) => [c.name, observed[c.name]?.status]));
    writeFileSync(out, `${JSON.stringify(statuses, null, 2)}\n`);
  }
});

describe('shared refusals: statuses (unchanged)', () => {
  it.each(CASES.map((c) => [c.name, c.status] as const))('%s answers %i', (name, status) => {
    expect(observed[name]?.status).toBe(status);
  });
});

describe('shared refusals: core error shape', () => {
  const refusals = CASES.filter((c) => c.code);

  it.each(refusals.map((c) => [c.name, c.code!] as const))('%s answers error.code %s', (name, code) => {
    const body = observed[name]?.body;
    const parsed = errorReply.safeParse(body);
    expect(parsed.success).toBe(true);
    expect((body as { error: { code: string } }).error.code).toBe(code);
    expect(Object.keys(body as object)).toEqual(['error']);
  });

  it('a missing permission names it in details', () => {
    expect((observed['session: missing permission']?.body as any).error.details).toEqual({ permission: 'people:write' });
    expect((observed['key: missing permission']?.body as any).error.details).toEqual({ permission: 'people:write' });
  });

  it('outdated key permissions and an expiry are in details, in snake_case', () => {
    expect((observed['key: outdated permission names']?.body as any).error.details).toEqual({ outdated_permissions: ['users:read'] }); // vocabulary-allow: the retired name, quoted to refuse it
    expect((observed['key: expired']?.body as any).error.details).toEqual({ expires_at: '2020-01-01T00:00:00.000Z' });
  });

  it('a stored configuration that is not read: the code and the message only', () => {
    for (const name of ['vendorOldNames', 'vendorUnknownName', 'vendorNotAList', 'serviceOldNames', 'rateNotUsable']) {
      expect(observed[`key: stored configuration not read (${name})`]?.body).toEqual({
        error: { code: 'outdated_configuration', message: 'This API key holds configuration fields Helios does not read. Revoke it and issue a new key.' },
      });
    }
  });

  it('no refusal carries the caught error text', () => {
    expect(JSON.stringify(observed['target: rule could not be checked']?.body)).not.toContain('database unavailable');
  });
});

describe('the MTP surface keeps its frozen bodies', () => {
  it('a key sent with a session on /mtp is refused with the old body', async () => {
    const res = await http().get('/api/v1/mtp/poll').set('X-API-Key', KEY.reader).set('Cookie', as(ADMIN));
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, kind: 'two_credentials' });
  });

  it('an unknown key on /mtp is refused with the old body', async () => {
    const res = await http().get('/api/v1/mtp/poll').set('X-API-Key', KEY.unknown);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, error: 'Invalid API key', message: 'The provided API key is invalid' });
  });
  it('a key whose stored configuration is not read, on /mtp', async () => {
    const res = await http().get('/api/v1/mtp/poll').set('X-API-Key', KEY.vendorOldNames);
    expect([res.status, res.body]).toEqual([403, {
      success: false, error: 'API key must be re-issued', kind: 'outdated_configuration',
      message: 'This API key holds configuration fields Helios does not read. Revoke it and issue a new key.',
    }]);
  });

  it('an unknown key on an upper-case /MTP path is refused with the old body (Express routes it to the MTP router)', async () => {
    const res = await http().get('/api/v1/MTP/poll').set('X-API-Key', KEY.unknown);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, error: 'Invalid API key', message: 'The provided API key is invalid' });
  });

  it('a pairing key on an upper-case /MTP path is left to the MTP middleware', async () => {
    const res = await http().get('/api/v1/MTP/poll').set('X-API-Key', KEY.pairing);
    expect(res.status).toBe(200);
  });

  it('a pairing key on a path that only starts with "mtp" is refused: it is not the MTP surface', async () => {
    const res = await http().get('/api/v1/mtpfoo').set('X-API-Key', KEY.pairing);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('wrong_key_type');
  });

  it('there is one definition of the MTP surface', async () => {
    const { onMtpSurface } = await import('../middleware/api-key-auth.js');
    for (const path of ['/mtp', '/mtp/poll', '/MTP/poll', '/Mtp', '/v1/mtp/poll', '/V1/MTP/x']) {
      expect([path, onMtpSurface({ path } as any)]).toEqual([path, true]);
    }
    for (const path of ['/mtpfoo', '/t/key', '/v1mtp', '', '/organization/mtp']) {
      expect([path, onMtpSurface({ path } as any)]).toEqual([path, false]);
    }
    const src = readFileSync(fileURLToPath(new URL('../lib/mtp-surface.ts', import.meta.url)), 'utf8');
    expect(src.match(/startsWith\('\/mtp/g)?.length).toBe(1);
    const keyAuth = readFileSync(fileURLToPath(new URL('../middleware/api-key-auth.ts', import.meta.url)), 'utf8');
    expect(keyAuth.match(/startsWith\('\/mtp/g)).toBeNull();
  });
});
