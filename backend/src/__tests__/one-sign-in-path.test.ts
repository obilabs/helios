/**
 * One sign-in path: the Better Auth session cookie.
 *
 * The old access-token path (POST /auth/login, GET /auth/verify, a bearer
 * token on every request, a token on the socket) is gone. A token signed with
 * the install's own secret, with every claim the old path issued, must open
 * nothing: every guard answers as if no one were signed in.
 *
 * API keys are not part of this: they travel in X-API-Key and are checked by
 * their own middleware (api-key-auth.ts, require-permission.ts).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const getSession = jest.fn<(...args: any[]) => Promise<any>>();
// The access lookup: every account is active; only u-admin holds the admin role.
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>(async (_text, params) => ({
  rows: [{
    account_status: 'active', person_deleted_at: null, must_change_password: false,
    permissions: (params?.[0] === 'u-admin') ? ['admin:full'] : ['ai:write'], is_owner: false, is_contact: false,
  }],
}));

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: { api: { getSession } },
  googleSignInActive: () => false,
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const SECRET = 'one-sign-in-path-test-secret-0123456789abcdef';
process.env['JWT_SECRET'] = SECRET;

const { authenticateToken, requireAuth, requireEmployee, optionalAuth } = await import('../middleware/auth.js');
const { requirePermission } = await import('../middleware/require-permission.js');
const { authenticateSocketHandshake } = await import('../middleware/socket-auth.js');
const { default: authRouter } = await import('../routes/auth.routes.js');
const { clearRequestAccessCacheForTests } = await import('../lib/session-gate.js');

/** A token exactly like the ones POST /auth/login used to issue, signed with the install's secret. */
const ADMIN_TOKEN = jwt.sign(
  { userId: 'u-admin', email: 'admin@corp.test', role: 'admin', organizationId: 'org-1', isExternalAdmin: false, type: 'access' },
  SECRET,
  { expiresIn: '1h' },
);

beforeEach(() => {
  getSession.mockReset();
  getSession.mockResolvedValue(null);
  clearRequestAccessCacheForTests();
});

function appWith(...guards: express.RequestHandler[]) {
  const app = express();
  app.get('/x', ...guards, (req, res) => res.json({ reached: true, user: req.user ?? null }));
  return app;
}

describe('a bearer access token opens nothing', () => {
  const guarded: Array<[string, express.RequestHandler[]]> = [
    ['authenticateToken', [authenticateToken]],
    ['requireAuth', [requireAuth]],
    ['authenticateToken + requireEmployee', [authenticateToken, requireEmployee]],
    ["requirePermission('admin:full')", [requirePermission('admin:full')]],
  ];

  it.each(guarded)('%s answers 401 to an admin bearer token', async (_name, guards) => {
    const res = await request(appWith(...guards)).get('/x').set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(res.status).toBe(401);
    expect(res.body.reached).toBeUndefined();
  });

  it('optionalAuth attaches no one for a bearer token', async () => {
    const res = await request(appWith(optionalAuth)).get('/x').set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body.user).toBeNull();
  });

  it('the session cookie still signs in (the bearer header is ignored, not preferred)', async () => {
    getSession.mockResolvedValue({
      session: { token: 't' },
      user: { id: 'u-member', email: 'm@corp.test', role: 'user', organizationId: 'org-1' },
    });
    const res = await request(appWith(authenticateToken))
      .get('/x')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .set('Cookie', 'helios.session_token=opaque');
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ userId: 'u-member', role: 'user', isAdmin: false });
  });
});

describe('the token endpoints are gone', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/auth', authRouter);

  it.each([
    ['post', '/api/v1/auth/login'],
    ['get', '/api/v1/auth/verify'],
    ['post', '/api/v1/auth/refresh'],
  ])('%s %s answers 404', async (method, url) => {
    const res = await (request(app) as any)[method](url)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({ email: 'admin@corp.test', password: 'whatever-password' });
    expect(res.status).toBe(404);
  });

  it('sign-in methods are still answered', async () => {
    const res = await request(app).get('/api/v1/auth/methods');
    expect(res.status).toBe(200);
  });
});

describe('sockets', () => {
  it('refuse a handshake that presents an access token and no session', async () => {
    const user = await authenticateSocketHandshake({ auth: { token: ADMIN_TOKEN }, headers: {} });
    expect(user).toBeNull();
  });

  it('refuse a handshake with no session at all', async () => {
    expect(await authenticateSocketHandshake({ auth: {}, headers: {} })).toBeNull();
  });
});

describe('no code path issues, verifies or stores an access token', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const backendSrc = path.join(here, '..');
  const frontendSrc = path.join(here, '..', '..', '..', 'frontend', 'src');

  function sourceFiles(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : sourceFiles(p);
      return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
    });
  }

  it('the backend never verifies a JWT (Google service-account signing is the only use of the library)', () => {
    const offenders = sourceFiles(backendSrc)
      .filter((f) => /jwt\.verify\(|getJwtSecret\(\)|generateAccessToken|generateRefreshToken/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(backendSrc, f));
    expect(offenders).toEqual([]);
  });

  it('the frontend never stores or sends an access token', () => {
    const offenders = sourceFiles(frontendSrc)
      .filter((f) => /helios_token|getItem\(['"]token['"]\)|Bearer \$\{/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(frontendSrc, f));
    expect(offenders).toEqual([]);
  });
});
