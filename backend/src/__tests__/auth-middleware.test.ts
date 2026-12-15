/**
 * Authentication middleware: the session cookie is the one sign-in.
 *
 * Pins the behaviour of authenticateToken, optionalAuth and requirePermission
 * for each session state. An Authorization header never signs anyone in
 * (one-sign-in-path.test.ts covers a real signed token).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const getSession = jest.fn<(...args: any[]) => Promise<any>>();

// Every signed-in request asks whether the person may still have a session
// (account-state-gate.test.ts pins that); here everyone is an active person.
// The role comes from the database, never the session: an id with "admin" in
// it holds the admin role, an id starting "ext" is an outside administrator.
jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    query: jest.fn(async (_sql: string, params?: unknown[]) => {
      const id = String(params?.[0] ?? '');
      return {
        rows: [{
          account_status: 'active', person_deleted_at: null, must_change_password: false,
          permissions: (/admin|^ext/.test(id)) ? ['admin:full'] : ['ai:write'], is_owner: false, is_contact: id.startsWith('ext'),
        }],
      };
    }),
  },
}));

jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: { api: { getSession } },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { authenticateToken, optionalAuth } = await import('../middleware/auth.js');
const { requirePermission } = await import('../middleware/require-permission.js');

const ORG = 'org-1';

const session = (id: string, role: string, extra: Record<string, unknown> = {}) => ({
  session: { id: `s-${id}`, token: `t-${id}` },
  user: { id, email: `${id}@corp.test`, role, organizationId: ORG, ...extra },
});
const SESSION = session('u-session', 'user');
const ADMIN_SESSION = session('u-admin', 'admin');

function run(mw: any, authorization?: string) {
  const req: any = { headers: authorization === undefined ? {} : { authorization } };
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
  };
  const next = jest.fn();
  return Promise.resolve(mw(req, res, next)).then(() => ({ req, res, next }));
}

beforeEach(() => {
  getSession.mockReset();
  getSession.mockResolvedValue(null);
});

describe('authenticateToken', () => {
  it.each([
    ['no header', undefined],
    ['a bearer header', 'Bearer anything'],
    ['a non-Bearer scheme', 'Basic abc'],
  ])('with %s and no session: 401, next not called', async (_label, header) => {
    const { res, next, req } = await run(authenticateToken, header);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it('uses a valid session', async () => {
    getSession.mockResolvedValue(SESSION);
    const { req, next } = await run(authenticateToken);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user).toMatchObject({ userId: 'u-session', role: 'user', organizationId: ORG, isAdmin: false, isEmployee: true });
  });

  it('marks an administrator session as admin', async () => {
    getSession.mockResolvedValue(ADMIN_SESSION);
    const { req } = await run(authenticateToken);
    expect(req.user).toMatchObject({ userId: 'u-admin', isAdmin: true });
  });

  it('marks external admins as non-employees', async () => {
    getSession.mockResolvedValue(session('ext', 'admin', { isExternalAdmin: true }));
    const { req } = await run(authenticateToken);
    expect(req.user.isEmployee).toBe(false);
  });

  it('a failed session lookup is no session (401)', async () => {
    getSession.mockRejectedValue(new Error('database down'));
    const { res, next } = await run(authenticateToken);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('optionalAuth', () => {
  it('continues anonymously with no session', async () => {
    const { req, next, res } = await run(optionalAuth, 'Bearer anything');
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(req.user).toBeUndefined();
  });

  it('attaches the session user', async () => {
    getSession.mockResolvedValue(SESSION);
    const { req, next } = await run(optionalAuth);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user.userId).toBe('u-session');
  });
});

describe("requirePermission('admin:full')", () => {
  const guard = requirePermission('admin:full');

  it('lets an admin session through', async () => {
    getSession.mockResolvedValue(ADMIN_SESSION);
    const { next } = await run(guard);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('refuses a non-admin session with 403', async () => {
    getSession.mockResolvedValue(SESSION);
    const { res, next } = await run(guard);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('401 without a session', async () => {
    const { res, next } = await run(guard);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });
});
