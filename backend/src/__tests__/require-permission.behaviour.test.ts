/**
 * The one permission guard, driven through the real routers.
 *
 * Every route guarded by requirePermission(...) is found in the route files
 * (not listed by hand), mounted on its real router with the real guard and
 * the real session checks, and called as:
 *
 *   - a member session (role `user`) and a `manager` session: 403;
 *   - no session at all: 401;
 *   - an API key holding `admin:full` but no session: 401 (a key never stands
 *     in for a session on a session route);
 *   - an administrator session: passes the guard (neither 401 nor 403).
 *
 * The routes reachable by an API key (training contract) and by an MTP
 * pairing key (offboard) are checked the other way round: a key or pairing
 * without the permission is refused, a session cannot stand in for the key.
 *
 * Services and the database are mocked; only the guard's answer is checked.
 */
import { jest, describe, it, expect } from '@jest/globals';
import express, { Express, NextFunction, Request, Response, Router } from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>(async (text, params) => {
  const sql = String(text);
  // The per-request account check (lib/session-gate.ts): every caller is an
  // active person whose stored role is the one in the session.
  if (sql.includes('AS account_status')) {
    const id = String(params?.[0] ?? '');
    const role = id.replace(/-id$/, '');
    return { rows: [{
      account_status: 'active', person_deleted_at: null, must_change_password: false, is_contact: false,
      permissions: (role === 'admin' || role === 'super_admin') ? ['admin:full'] : ['ai:write'], is_owner: false,
    }] };
  }
  return { rows: [], rowCount: 0 };
});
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

// A session is a cookie naming the role: `session=user`, `session=admin`.
jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const role = /session=(\w+)/.exec(headers.get('cookie') ?? '')?.[1];
        if (!role) return null;
        return {
          user: { id: `${role}-id`, email: `${role}@corp.test`, role, organizationId: 'org-1' },
          session: { token: `${role}-token` },
        };
      },
    },
  },
}));

const here = path.dirname(fileURLToPath(import.meta.url));
const routesDir = path.join(here, '..', 'routes');

/** Every `router.METHOD('path', ..., requirePermission('name'...)` in a route file. */
function guardedRoutes(file: string): Array<{ method: string; path: string; permission: string; from?: string }> {
  const text = fs.readFileSync(path.join(routesDir, file), 'utf8');
  const out: Array<{ method: string; path: string; permission: string; from?: string }> = [];
  // The middleware between the path and the handler, never reaching into the next route.
  const re = /router\.(get|post|put|patch|delete)\(\s*'([^']*)'((?:(?!router\.)[\s\S])*?)(?:async\s*)?\(\s*_?req\b/g;
  for (const m of text.matchAll(re)) {
    const guard = /requirePermission\(\s*'([^']+)'(?:\s*,\s*\{\s*from:\s*'(\w+)'\s*\})?\s*\)/.exec(m[3]);
    if (guard) out.push({ method: m[1], path: m[2], permission: guard[1], from: guard[2] });
  }
  return out;
}

const fill = (p: string) => p.replace(/:(\w+)/g, (_m, name: string) =>
  /email/i.test(name) ? 'person%40corp.test' : /slug/i.test(name) ? 'google-workspace' : '3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b');

const SESSION_ROUTERS = [
  'feature-flags.routes.ts',
  'initial-passwords.routes.ts',
  'modules.routes.ts',
  'signature-assignments.routes.ts',
  'signature-campaigns.routes.ts',
  'signature-sync.routes.ts',
  'signatures.routes.ts',
];

/** Lets a test attach an API key or MTP pairing to the request, as the real middleware would. */
function withCaller(req: Request, _res: Response, next: NextFunction) {
  const key = req.get('x-test-api-key');
  if (key) {
    req.apiKey = { id: 'key-1', name: 'k', type: 'service', organizationId: 'org-1', permissions: key.split(',') };
    req.organizationId = 'org-1';
  }
  const pairing = req.get('x-test-pairing');
  if (pairing !== undefined) {
    req.mtpPairing = {
      id: 'pair-1', name: 'p', organizationId: 'org-1', scopes: pairing ? pairing.split(',') : [],
      pairedAt: req.get('x-test-unpaired') ? null : new Date(),
      pairingWindowExpiresAt: null, revokedAt: null, keyHash: 'h',
    } as any;
  }
  next();
}

async function appFor(file: string): Promise<Express> {
  const { default: router } = (await import(`../routes/${file.replace(/\.ts$/, '.js')}`)) as { default: Router };
  const app = express();
  app.use(express.json());
  app.use(withCaller);
  app.use('/r', router);
  return app;
}

function call(app: Express, method: string, url: string) {
  return (request(app) as any)[method](url).send({});
}

const sessionCases = SESSION_ROUTERS.flatMap((file) => guardedRoutes(file).map((r) => ({ file, ...r })));

describe('session routes guarded by requirePermission', () => {
  it('finds the routes it is meant to check', () => {
    // 60 routes across the seven routers, pinned per file so a guard moved
    // from one route to another is noticed.
    const perFile = Object.fromEntries(SESSION_ROUTERS.map((f) => [f, sessionCases.filter((c) => c.file === f).length]));
    expect(perFile).toEqual({
      'feature-flags.routes.ts': 3,
      'initial-passwords.routes.ts': 5,
      'modules.routes.ts': 6,
      'signature-assignments.routes.ts': 10,
      'signature-campaigns.routes.ts': 16,
      'signature-sync.routes.ts': 7,
      'signatures.routes.ts': 13,
    });
    // None of them is held by the member and manager sessions below, and none
    // is reachable by a key.
    expect(sessionCases.every((c) => c.permission !== 'ai:write' && !c.from)).toBe(true);
    expect(sessionCases).toContainEqual(expect.objectContaining({ file: 'initial-passwords.routes.ts', method: 'get', path: '/:email' }));
  });

  const apps = new Map<string, Promise<Express>>();
  const app = (file: string) => {
    if (!apps.has(file)) apps.set(file, appFor(file));
    return apps.get(file)!;
  };

  for (const c of sessionCases) {
    it(`${c.file} ${c.method.toUpperCase()} ${c.path}: member and manager 403, no session 401, admin key 401, admin passes`, async () => {
      const a = await app(c.file);
      const url = `/r${fill(c.path)}`;
      for (const role of ['user', 'manager']) {
        const res = await call(a, c.method, url).set('Cookie', `session=${role}`);
        expect(res.status).toBe(403);
      }
      expect((await call(a, c.method, url)).status).toBe(401);
      expect((await call(a, c.method, url).set('x-test-api-key', 'admin:full')).status).toBe(401);
      const admin = await call(a, c.method, url).set('Cookie', 'session=admin');
      expect([401, 403]).not.toContain(admin.status);
    });
  }
});

describe('API key routes guarded by requirePermission', () => {
  const cases = guardedRoutes('training-contract.routes.ts');

  it('finds the training contract routes', () => {
    expect(cases.map((c) => `${c.permission} ${c.from}`).sort()).toEqual(['training:read api_key', 'training:write api_key']);
  });

  for (const c of cases) {
    it(`training-contract ${c.method.toUpperCase()} ${c.path}: a key without ${c.permission} 403, no key 401, an admin session 401`, async () => {
      const a = await appFor('training-contract.routes.ts');
      const url = `/r${fill(c.path)}`;
      expect((await call(a, c.method, url).set('x-test-api-key', 'people:read')).status).toBe(403);
      // The 401s must come from the guard itself, not from a later check.
      for (const res of [
        await call(a, c.method, url),
        await call(a, c.method, url).set('Cookie', 'session=admin'),
      ]) {
        expect(res.status).toBe(401);
        expect(res.body).toMatchObject({ error: 'Authentication required', message: 'An API key is required' });
      }
    });
  }
});

describe('the MTP offboard action', () => {
  it('needs people:offboard on the pairing; mtp:read alone is refused with the contract shape', async () => {
    const { requirePermission } = await import('../middleware/require-permission.js');
    const app = express();
    app.use(withCaller);
    app.post('/offboard', requirePermission('people:offboard', { from: 'mtp_pairing' }), (_req, res) => res.json({ ok: true }));

    const refused = await request(app).post('/offboard').set('x-test-pairing', 'mtp:read');
    expect(refused.status).toBe(403);
    expect(refused.body.kind).toBe('insufficient_scope');

    expect((await request(app).post('/offboard').set('x-test-pairing', 'people:offboard')).status).toBe(200);
    expect((await request(app).post('/offboard').set('Cookie', 'session=admin')).status).toBe(401);
  });

  it('refuses a pairing that is not bound yet, without relying on requirePairedMtpKey', async () => {
    const { requirePermission } = await import('../middleware/require-permission.js');
    const app = express();
    app.use(withCaller);
    app.post('/offboard', requirePermission('people:offboard', { from: 'mtp_pairing' }), (_req, res) => res.json({ ok: true }));

    const res = await request(app).post('/offboard').set('x-test-pairing', 'people:offboard').set('x-test-unpaired', '1');
    expect(res.status).toBe(403);
    expect(res.body.kind).toBe('not_paired');
  });
});
