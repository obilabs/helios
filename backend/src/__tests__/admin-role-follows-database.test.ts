/**
 * A person who is no longer an administrator does not act as one on a session
 * that was already open.
 *
 * A session cookie is trusted from its own cache for five minutes and a bearer
 * token until it expires, and both carry the role the person had at sign-in.
 * The auth middleware already reads the person's row on every request; it now
 * takes the role from that row when the carried role is an administrator's and
 * the row's is not.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';

process.env['JWT_SECRET'] = process.env['JWT_SECRET'] || `test-${randomUUID()}-${randomUUID()}`;

type Row = Record<string, unknown>;
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount?: number }>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const getSession = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: { api: { getSession } },
  googleSignInActive: () => false,
}));

const gate = await import('../lib/session-gate.js');
const { authenticateToken, optionalAuth, requireAdmin } = await import('../middleware/auth.js');
const { requirePermission } = await import('../middleware/require-permission.js');
const { getJwtSecret } = await import('../config/secrets.js');

const USER = '33333333-3333-4333-8333-333333333333';
const ACTIVE: Row = { is_active: true, status: 'active', deleted_at: null, must_change_password: false };

/** The person's row as the database holds it now. */
let person: Row;

beforeEach(() => {
  jest.clearAllMocks();
  gate.clearRequestAccessCacheForTests();
  person = { ...ACTIVE, role: 'admin' };
  getSession.mockResolvedValue(null);
  mockQuery.mockImplementation(async (text: string) =>
    text.includes('FROM organization_users WHERE id = $1') ? { rows: [person] } : { rows: [], rowCount: 0 });
});

function bearer(role: string): string {
  const token = jwt.sign(
    { userId: USER, email: 'p@example.com', role, organizationId: 'org-1', type: 'access' },
    getJwtSecret(),
    { expiresIn: '24h' },
  );
  return `Bearer ${token}`;
}

/** A session cookie better-auth still accepts (its cache has not run out). */
function cookieSession(role: string): void {
  getSession.mockResolvedValue({
    session: { id: 's-1' },
    user: { id: USER, email: 'p@example.com', role, organizationId: 'org-1' },
  });
}

function app(): Express {
  const a = express();
  const who = (req: express.Request, res: express.Response) =>
    res.json({ role: req.user?.role ?? null, isAdmin: req.user?.isAdmin ?? null });
  a.get('/plain', authenticateToken, who);
  a.get('/admin', requireAdmin, who);
  a.get('/permission', requirePermission('admin:full'), who);
  a.get('/optional', optionalAuth, who);
  return a;
}

describe('roleForRequest', () => {
  it('lowers an administrator role the database no longer has', () => {
    expect(gate.roleForRequest('admin', { role: 'user' })).toBe('user');
    expect(gate.roleForRequest('super_admin', { role: 'manager' })).toBe('manager');
  });

  it('keeps the carried role in every other case', () => {
    expect(gate.roleForRequest('admin', { role: 'admin' })).toBe('admin');
    expect(gate.roleForRequest('admin', { role: 'super_admin' })).toBe('admin');
    expect(gate.roleForRequest('admin', { role: null })).toBe('admin');
    expect(gate.roleForRequest('user', { role: 'admin' })).toBe('user');
    expect(gate.roleForRequest('user', { role: 'manager' })).toBe('user');
  });
});

describe('a session opened as an administrator', () => {
  it('keeps admin routes while the person is still an administrator', async () => {
    cookieSession('admin');
    expect((await request(app()).get('/admin')).status).toBe(200);
    expect((await request(app()).get('/permission')).body).toEqual({ role: 'admin', isAdmin: true });
  });

  it.each([
    ['session cookie', () => { cookieSession('admin'); return undefined; }],
    ['bearer token', () => bearer('admin')],
  ] as Array<[string, () => string | undefined]>)('is refused admin routes once the person is no longer one (%s)', async (_name, signIn) => {
    const authorization = signIn();
    const call = (path: string) => {
      const r = request(app()).get(path);
      return authorization ? r.set('Authorization', authorization) : r;
    };
    person = { ...ACTIVE, role: 'user' };

    expect((await call('/admin')).status).toBe(403);
    expect((await call('/permission')).status).toBe(403);
    // Still signed in: only the administrator's rights are gone.
    const plain = await call('/plain');
    expect(plain.status).toBe(200);
    expect(plain.body).toEqual({ role: 'user', isAdmin: false });
    expect((await call('/optional')).body).toEqual({ role: 'user', isAdmin: false });
  });

  it('takes effect on the next request once the kept answer is dropped', async () => {
    cookieSession('admin');
    expect((await request(app()).get('/admin')).status).toBe(200);

    person = { ...ACTIVE, role: 'user' };
    // Without this the answer kept for up to 30 seconds would still say admin.
    gate.forgetRequestAccess(USER);
    expect((await request(app()).get('/admin')).status).toBe(403);
  });
});

describe('a session opened as a regular person', () => {
  it('does not gain admin routes from this check when the database says admin', async () => {
    cookieSession('user');
    person = { ...ACTIVE, role: 'admin' };
    expect((await request(app()).get('/admin')).status).toBe(403);
    expect((await request(app()).get('/plain')).body).toEqual({ role: 'user', isAdmin: false });
  });
});
