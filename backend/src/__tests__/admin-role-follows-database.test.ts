/**
 * A person who is no longer an administrator does not act as one on a session
 * that was already open.
 *
 * A session cookie is trusted from its own cache for five minutes. The role is
 * never taken from it: the auth middleware reads the account's roles in the
 * database (core account_roles, lib/session-gate.ts) on every request.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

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
const { authenticateToken, optionalAuth } = await import('../middleware/auth.js');
const { requirePermission } = await import('../middleware/require-permission.js');
const requireAdmin = requirePermission('admin:full');

const USER = '33333333-3333-4333-8333-333333333333';

/** Whether the account holds the owner or admin role in the database now. */
let isAdmin: boolean;

beforeEach(() => {
  jest.clearAllMocks();
  gate.clearRequestAccessCacheForTests();
  isAdmin = true;
  getSession.mockResolvedValue(null);
  mockQuery.mockImplementation(async (text: string) =>
    text.includes('FROM accounts a JOIN people p')
      ? { rows: [{ account_status: 'active', person_deleted_at: null, must_change_password: false, permissions: (isAdmin) ? ['admin:full'] : ['ai:write'], is_owner: false, is_contact: false }] }
      : { rows: [], rowCount: 0 });
});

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

describe('a session of an administrator', () => {
  it('keeps admin routes while the account holds the role', async () => {
    cookieSession('admin');
    expect((await request(app()).get('/admin')).status).toBe(200);
    expect((await request(app()).get('/permission')).body).toEqual({ role: 'admin', isAdmin: true });
  });

  it('is refused admin routes once the role is revoked', async () => {
    cookieSession('admin');
    const call = (path: string) => request(app()).get(path);
    isAdmin = false;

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

    isAdmin = false;
    // Without this the answer kept for up to 30 seconds would still say admin.
    gate.forgetRequestAccess(USER);
    expect((await request(app()).get('/admin')).status).toBe(403);
  });
});

describe('the role a cookie carries is never used', () => {
  it('a cookie that says admin gets nothing the database does not give', async () => {
    cookieSession('admin');
    isAdmin = false;
    expect((await request(app()).get('/admin')).status).toBe(403);
  });

  it('a role granted in the database applies to a session opened before the grant', async () => {
    cookieSession('user');
    isAdmin = true;
    expect((await request(app()).get('/admin')).status).toBe(200);
    expect((await request(app()).get('/plain')).body).toEqual({ role: 'admin', isAdmin: true });
  });
});
