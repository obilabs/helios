/**
 * The API as index.ts mounts it, called by request.
 *
 * The app here is built the way index.ts builds it around the API: body
 * parsing, cookies, CSRF and the request id, then the real mountApi(). The
 * database, the sign-in library's session lookup and the logger are stubbed;
 * the routers, the API key middleware, the setup check, the audit middleware,
 * the CSRF check and both proxies are the real ones, in the real order.
 *
 * It holds to:
 *   - every API route is under /api/v1; an old unversioned path, and its
 *     case, double-slash and encoded-slash variants, answers 404;
 *   - the proxies need a credential, and a cookie session needs the CSRF
 *     token;
 *   - the proxies sit after API key authentication and the audit middleware;
 *   - the Microsoft Graph proxy takes a session, never an API key;
 *   - every path whose request body the audit log never stores is served.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { type Express } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { createHash } from 'crypto';
import { errorReply } from '@obilabs/core';

type QueryResult = { rows: any[]; rowCount?: number };

const ADMIN_KEY = `helios_dev_${'A'.repeat(43)}`;
const MEMBER_KEY = `helios_dev_${'M'.repeat(43)}`;
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

/** Permissions per session cookie value. */
const SESSIONS: Record<string, string[]> = { admin: ['admin:full'], member: ['ai:write'] };

const keyRow = (id: string, permissions: string[]): Record<string, unknown> => ({
  id, organization_id: 'org-1', name: id, type: 'service', permissions, scopes: permissions, relay_patterns: [], expires_at: null,
  is_active: true, vendor_config: null, service_config: null, ip_whitelist: null,
});

const queries: Array<{ text: string; params?: unknown[] }> = [];
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>(async (text, params) => {
  const sql = String(text);
  queries.push({ text: sql, params });
  if (sql.includes('AS account_status')) {
    const role = String(params?.[0] ?? '').replace(/-id$/, '');
    return { rows: [{
      account_status: 'active', person_deleted_at: null, must_change_password: false, is_contact: false,
      permissions: SESSIONS[role] ?? [], is_owner: false,
    }] };
  }
  if (sql.includes('key_hash')) {
    const hash = String(params?.[0]);
    if (hash === hashOf(ADMIN_KEY)) return { rows: [keyRow('admin-key', ['admin:full'])] };
    if (hash === hashOf(MEMBER_KEY)) return { rows: [keyRow('member-key', ['people:read'])] };
    return { rows: [] };
  }
  // Every audit row (helios_audit_write) gets an id, as the database gives one.
  if (/helios_audit_write/i.test(sql)) return { rows: [{ id: `audit-${queries.length}` }], rowCount: 1 };
  return { rows: [], rowCount: 0 };
});
let hashOf: (key: string) => string = sha256;

const dbMock = {
  query: mockQuery,
  inTransaction: async (fn: () => Promise<unknown>): Promise<unknown> => fn(),
  getClient: async (): Promise<unknown> => ({ query: mockQuery, release: (): void => undefined }),
  transaction: async (fn: (c: unknown) => Promise<unknown>): Promise<unknown> => fn({ query: mockQuery }),
};
jest.unstable_mockModule('../database/connection.js', () => ({ db: dbMock, default: dbMock }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockAuth = {
  api: {
    getSession: async ({ headers }: { headers: Headers }) => {
      const role = /helios\.session_token=(\w+)/.exec(headers.get('cookie') ?? '')?.[1];
      if (!role || !SESSIONS[role]) return null;
      return {
        user: { id: `${role}-id`, email: `${role}@corp.test`, role: 'user', organizationId: 'org-1' },
        session: { token: `${role}-token` },
      };
    },
  },
};
// Setup is complete: the setup check lets API calls through.
jest.unstable_mockModule('../database/init.js', () => ({
  dbInitializer: { isPlatformSetupComplete: async () => true },
}));
jest.unstable_mockModule('../lib/auth.js', () => ({
  reloadAuth: jest.fn(), auth: mockAuth, googleSignInActive: () => false,
  signInRefused: () => new Error('refused'),
}));
jest.unstable_mockModule('../lib/auth-handler.js', () => ({
  auth: mockAuth,
  // Stands in for the sign-in library: says it was reached.
  authHandler: (_req: unknown, res: any) => { res.statusCode = 200; res.setHeader('Content-Type', 'application/json'); res.end('{"library":true}'); },
}));

const { mountApi } = await import('../api-mount.js');
const { csrfProtection, CSRF_COOKIE, CSRF_HEADER } = await import('../middleware/csrf.js');
const { requestIdMiddleware } = await import('../middleware/request-id.js');
const { authenticateApiKey } = await import('../middleware/api-key-auth.js');
const { auditMiddleware, SENSITIVE_BODY_ROUTES } = await import('../middleware/audit.middleware.js');
const { default: googleProxy, googleApiPathOf } = await import('../middleware/transparent-proxy.js');
const { default: graphProxy, GRAPH_KEY_REFUSED, graphApiPathOf } = await import('../middleware/microsoft-transparent-proxy.js');
const { readRelayed } = await import('../middleware/relay-reading.js');
const { hashApiKey } = await import('../utils/apiKey.js');
hashOf = hashApiKey;

/** The app around mountApi, in index.ts's order. */
function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(csrfProtection);
  app.use(requestIdMiddleware);
  mountApi(app);
  return app;
}

const TOKEN = 'c'.repeat(64);
const session = (role: string) => `helios.session_token=${role}; ${CSRF_COOKIE}=${TOKEN}`;

function expectCoreError(res: request.Response, status: number, code?: string) {
  expect(res.status).toBe(status);
  const body = errorReply.parse(res.body);
  if (code) expect(body.error.code).toBe(code);
}

const auditWrites = () => queries.filter((q) => /helios_audit_write|audit_logs/i.test(q.text));

beforeEach(() => {
  queries.length = 0;
});

describe('old unversioned paths answer 404', () => {
  const app = buildApp();
  it.each([
    ['GET', '/api/users'],
    ['GET', '/api/organization/users'],
    ['POST', '/api/organization/settings'],
    ['GET', '/api/google/admin/directory/v1/users'],
    ['GET', '/api/microsoft/graph/v1.0/users'],
    ['GET', '/api/docs'],
    ['GET', '/api/openapi.json'],
    ['GET', '/api/mtp/poll'],
    ['GET', '/Api/Users'],
    ['GET', '/API/GOOGLE/admin/directory/v1/users'],
    ['GET', '/api//v1/users'],
    ['GET', '/api//v1/google/admin/directory/v1/users'],
    ['GET', '/api/v1//google/admin/directory/v1/users'],
    ['GET', '/api/v1%2Forganization%2Fusers'],
    ['GET', '/api/v1/google%2Fadmin%2Fdirectory%2Fv1%2Fusers'],
    ['GET', '/api/v1/microsoft%2Fgraph%2Fv1.0%2Fusers'],
  ])('%s %s', async (method, path) => {
    const res = await (request(app) as any)[method.toLowerCase()](path).set('Cookie', session('admin')).set(CSRF_HEADER, TOKEN);
    expectCoreError(res, 404, 'not_found');
  });

  it('an encoded slash after /api is not the /api segment at all: still 404', async () => {
    const res = await request(app).get('/api%2Fv1/organization/users').set('Cookie', session('admin'));
    expect(res.status).toBe(404);
  });

  it('the same paths under /api/v1 are served', async () => {
    const res = await request(app).get('/api/v1/organization/users').set('Cookie', session('member'));
    expect(res.status).not.toBe(404);
  });

  it("the groups API's earlier address says where it went", async () => {
    const at = async (path: string) => request(app).get(path).set('Cookie', session('admin'));
    expect((await at('/api/v1/organization/groups')).status).not.toBe(404);
    expectCoreError(await request(app).get('/api/v1/organization/access-groups'), 401);
    for (const path of ['/api/v1/organization/access-groups', '/api/v1/organization/access-groups/x/members']) {
      const res = await at(path);
      expectCoreError(res, 404, 'not_found');
      expect(res.body.error.message).toBe('The groups API is at /api/v1/organization/groups.');
    }
  });

  it('sign-in, the tracking pixel and the asset proxy stay outside /api/v1', async () => {
    const signIn = await request(app).post('/api/auth/sign-in/email').set(CSRF_HEADER, TOKEN).send({});
    expect(signIn.body).toEqual({ library: true });
    const pixel = await request(app).get('/api/t/health');
    expect(pixel.status).not.toBe(404);
  });
});

describe('the proxies need a credential, and a session needs the CSRF token', () => {
  const app = buildApp();
  const PROXIES = ['/api/v1/google/admin/directory/v1/users', '/api/v1/microsoft/graph/v1.0/users'];

  it.each(PROXIES)('%s with no credential is 401', async (path) => {
    expect((await request(app).get(path)).status).toBe(401);
    expect((await request(app).post(path).send({})).status).toBe(401);
  });

  it.each(PROXIES)('%s: a session change without the CSRF token is 403', async (path) => {
    const res = await request(app).post(path).set('Cookie', session('admin')).send({});
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toMatch(/CSRF/);
  });

  it.each(PROXIES)('%s: a session without admin:full is refused', async (path) => {
    const res = await request(app).get(path).set('Cookie', session('member'));
    expect(res.status).toBe(403);
  });

  it.each(PROXIES)('%s: an admin session with the token gets past every guard', async (path) => {
    const res = await request(app).post(path).set('Cookie', session('admin')).set(CSRF_HEADER, TOKEN).send({});
    // Neither provider is connected here, so the proxy says so; no guard refused it.
    expect([401, 403, 404]).not.toContain(res.status);
  });

  it('an unknown key is refused before the Google proxy (key middleware runs first)', async () => {
    const res = await request(app).get(PROXIES[0]).set('X-API-Key', `helios_dev_${'U'.repeat(43)}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('api_key_invalid');
  });

  it('a key sent with a session cookie is refused before either proxy', async () => {
    for (const path of PROXIES) {
      const res = await request(app).get(path).set('Cookie', session('admin')).set('X-API-Key', ADMIN_KEY);
      expect(res.status).toBe(400);
    }
  });

  it('an admin key reaches the Google proxy', async () => {
    const res = await request(app).get(PROXIES[0]).set('X-API-Key', ADMIN_KEY);
    expect([401, 403, 404]).not.toContain(res.status);
  });

  it('a key without admin:full is refused by the Google proxy', async () => {
    const res = await request(app).get(PROXIES[0]).set('X-API-Key', MEMBER_KEY);
    expect(res.status).toBe(403);
  });
});

describe('the Microsoft Graph proxy takes a session, never an API key', () => {
  const app = buildApp();
  const GRAPH = '/api/v1/microsoft/graph/v1.0/users';

  it.each([['admin key', ADMIN_KEY], ['member key', MEMBER_KEY]])('%s is refused (403, core error shape) and audited', async (_l, key) => {
    for (const method of ['get', 'post', 'delete'] as const) {
      queries.length = 0;
      const res = await (request(app) as any)[method](method === 'delete' ? `${GRAPH}/x` : GRAPH).set('X-API-Key', key).send(method === 'post' ? {} : undefined);
      expectCoreError(res, 403, 'forbidden');
      expect(res.body.error.message).toBe(GRAPH_KEY_REFUSED);
      expect(auditWrites().length).toBeGreaterThan(0);
    }
  });

  it('a mixed-case path is refused for a key too', async () => {
    const res = await request(app).get('/API/V1/Microsoft/Graph/v1.0/users').set('X-API-Key', ADMIN_KEY);
    expectCoreError(res, 403, 'forbidden');
  });

  it('an admin session still works', async () => {
    const res = await request(app).get(GRAPH).set('Cookie', session('admin'));
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/Microsoft 365 not configured/);
  });
});

describe('mount order', () => {
  const app = buildApp();
  const stack: any[] = (app as any)._router.stack;
  const at = (pred: (layer: any) => boolean) => stack.findIndex(pred);

  const keyAuth = at((l) => l.handle === authenticateApiKey);
  const audit = at((l) => l.handle === auditMiddleware);
  const csrf = at((l) => l.handle === csrfProtection);
  const google = at((l) => l.handle === googleProxy);
  const graph = at((l) => l.handle === graphProxy);
  const apiRouter = at((l) => l.name === 'router' && l.regexp.test('/api/v1/organization') && l.handle !== googleProxy && l.handle !== graphProxy);

  it('finds every layer', () => {
    for (const i of [keyAuth, audit, csrf, google, graph, apiRouter]) expect(i).toBeGreaterThan(-1);
  });

  it('API key auth, then the audit middleware, then the proxies, then the API router', () => {
    expect(csrf).toBeLessThan(keyAuth);
    expect(keyAuth).toBeLessThan(audit);
    expect(audit).toBeLessThan(google);
    expect(audit).toBeLessThan(graph);
    expect(graph).toBeLessThan(apiRouter);
  });

  it('API key auth and the API router are mounted once each, at /api/v1', () => {
    expect(stack.filter((l) => l.handle === authenticateApiKey)).toHaveLength(1);
    expect(stack[keyAuth].regexp.test('/api/v1/x')).toBe(true);
    expect(stack[keyAuth].regexp.test('/api/x')).toBe(false);
    // Routers with a mount path (the proxies are mounted without one and
    // carry their full /api/v1 paths themselves).
    const mounted = stack.filter((l) => l.name === 'router' && !l.regexp.test('/x'));
    expect(mounted.length).toBeGreaterThan(0);
    expect(mounted.filter((l) => l.regexp.test('/api/organization'))).toEqual([]);
    expect(mounted.filter((l) => l.regexp.test('/api/v1/organization'))).toHaveLength(1);
  });

  it('a proxied change writes an audit row', async () => {
    await request(app).post('/api/v1/google/admin/directory/v1/users').set('Cookie', session('admin')).set(CSRF_HEADER, TOKEN).send({});
    await new Promise((r) => setTimeout(r, 50));
    expect(auditWrites().length).toBeGreaterThan(0);
  });
});

describe('every path whose body the audit log never stores is served', () => {
  const app = buildApp();
  it.each(SENSITIVE_BODY_ROUTES.map((p: string) => [p]))('%s', async (prefix: string) => {
    // A served route refuses a caller with no credential; an unknown path is 404.
    const path = prefix.endsWith('/') ? `${prefix}configure` : prefix;
    const statuses = [(await request(app).post(path).send({})).status, (await request(app).put(path).send({})).status];
    expect(statuses.some((st) => st !== 404)).toBe(true);
  });
});

describe('the proxies read the provider path whatever the case of the prefix', () => {
  it.each([
    '/api/v1/google/admin/directory/v1/users/ana%40corp.test',
    '/API/V1/GOOGLE/admin/directory/v1/users/ana%40corp.test',
    '/Api/V1/Google/admin/directory/v1/users/ana%40corp.test',
  ])('Google: %s', (path) => {
    const rest = googleApiPathOf({ path } as any);
    expect(rest).toBe('admin/directory/v1/users/ana%40corp.test');
    // So the target rule sees the person the call acts on.
    expect(readRelayed({ provider: 'google', method: 'DELETE', path: rest })).toMatchObject({ accounts: [{ key: 'ana@corp.test' }] });
  });

  it.each([
    '/api/v1/microsoft/graph/v1.0/users/ana%40corp.test',
    '/API/V1/MICROSOFT/GRAPH/v1.0/users/ana%40corp.test',
  ])('Microsoft Graph: %s', (path) => {
    const rest = graphApiPathOf({ path } as any);
    expect(rest).toBe('v1.0/users/ana%40corp.test');
    expect(readRelayed({ provider: 'microsoft', method: 'PATCH', path: rest })).toMatchObject({ accounts: [{ key: 'ana@corp.test' }] });
  });

  it('a mixed-case Google path reaches the proxy with the prefix taken off', async () => {
    const app = buildApp();
    const res = await request(app).post('/API/V1/Google/admin/directory/v1/users')
      .set('Cookie', session('admin')).set(CSRF_HEADER, TOKEN).send({});
    expect([401, 403, 404]).not.toContain(res.status);
    const audited = queries.filter((q) => /helios_audit_write/i.test(q.text)).map((q) => JSON.stringify(q.params));
    expect(audited.some((p) => p.includes('admin/directory/v1/users'))).toBe(true);
  });
});
