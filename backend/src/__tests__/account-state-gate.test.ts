/**
 * A person who is suspended, deactivated or deleted after signing in is
 * refused on their next request.
 *
 * Only creating a session used to check the person's state. A session cookie
 * is trusted from its own cache for five minutes, so an open session kept
 * working after the person was suspended or deleted.
 * The auth middleware now asks on every request, in the lookup it already made
 * for the "must change password" flag.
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
jest.unstable_mockModule('../services/password-setup.service.js', () => ({ PasswordSetupService: {} }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: {} }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'a'), logAuth: jest.fn(async () => 'a') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../lib/last-login.js', () => ({ recordLastLogin: jest.fn(async () => undefined) }));

const gate = await import('../lib/session-gate.js');
const { authenticateToken, optionalAuth } = await import('../middleware/auth.js');
const { requirePermission } = await import('../middleware/require-permission.js');
const requireAdmin = requirePermission('admin:full');

const USER = '22222222-2222-4222-8222-222222222222';
/** The gate's row (lib/session-gate.ts): the account, its person, and its roles. */
const ACTIVE: Row = { account_status: 'active', person_deleted_at: null, must_change_password: false, permissions: ['admin:full'], is_owner: false, is_contact: false };
const STATES: Array<[string, Row]> = [
  ['suspended', { ...ACTIVE, account_status: 'suspended' }],
  ['locked', { ...ACTIVE, account_status: 'locked' }],
  ['deleted', { ...ACTIVE, person_deleted_at: new Date() }],
  ['an account that was deleted', { ...ACTIVE, account_status: 'deleted' }],
  ['no longer in the database', undefined as unknown as Row],
];

/** The person's row as the database holds it now; undefined means no row. */
let person: Row | undefined;
let lookups = 0;

beforeEach(() => {
  jest.clearAllMocks();
  gate.clearRequestAccessCacheForTests();
  person = { ...ACTIVE };
  lookups = 0;
  getSession.mockResolvedValue(null);
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('AS account_status') && text.includes('must_change_password')) {
      lookups += 1;
      return { rows: person ? [person] : [] };
    }
    return { rows: [], rowCount: 0 };
  });
});

/** A session cookie better-auth still accepts (its cache has not run out). */
function cookieSession(role = 'admin'): void {
  getSession.mockResolvedValue({
    session: { id: 's-1' },
    user: { id: USER, email: 'p@example.com', role, organizationId: 'org-1' },
  });
}

function app(): Express {
  const a = express();
  a.get('/plain', authenticateToken, (_req, res) => res.json({ ok: true }));
  a.get('/admin', requireAdmin, (_req, res) => res.json({ ok: true }));
  a.get('/permission', requirePermission('admin:full'), (_req, res) => res.json({ ok: true }));
  a.get('/optional', optionalAuth, (req, res) => res.json({ signedIn: Boolean(req.user) }));
  return a;
}

const SIGN_INS: Array<[string, (r: request.Test) => request.Test]> = [
  ['a session cookie', (r) => { cookieSession(); return r; }],
];

describe.each(SIGN_INS)('a request signed in with %s', (_label, signIn) => {
  it('passes for an active person', async () => {
    for (const path of ['/plain', '/admin', '/permission']) {
      const res = await signIn(request(app()).get(path));
      expect(res.status).toBe(200);
    }
    expect((await signIn(request(app()).get('/optional'))).body.signedIn).toBe(true);
  });

  it.each(STATES)('is refused with 401 when the person is %s', async (_state, row) => {
    person = row;
    for (const path of ['/plain', '/admin', '/permission']) {
      const res = await signIn(request(app()).get(path));
      expect(res.status).toBe(401);
      expect(res.body).toEqual({
        success: false,
        error: 'Authentication required',
        message: 'No valid authorization token or session provided',
      });
    }
  });

  it.each(STATES)('counts as signed out on an optional route when the person is %s', async (_state, row) => {
    person = row;
    const res = await signIn(request(app()).get('/optional'));
    expect(res.status).toBe(200);
    expect(res.body.signedIn).toBe(false);
  });

  it('is refused on the very next request once the person is signed out everywhere', async () => {
    expect((await signIn(request(app()).get('/plain'))).status).toBe(200);
    // Suspended a moment later: the kept answer must not let them through.
    person = { ...ACTIVE, account_status: 'suspended' };
    await gate.endSessions(USER);
    expect((await signIn(request(app()).get('/plain'))).status).toBe(401);
  });

  it('is not let through when the lookup fails', async () => {
    mockQuery.mockRejectedValue(new Error('connection refused'));
    const res = await signIn(request(app()).get('/plain'));
    expect(res.status).toBe(500);
    expect(res.body.ok).toBeUndefined();
    const permission = await signIn(request(app()).get('/permission'));
    expect(permission.status).toBe(500);
    expect((await signIn(request(app()).get('/optional'))).body.signedIn).toBe(false);
  });
});

describe('the per-request lookup', () => {
  it('is one query, shared with the password-change check, and kept briefly for an allowed person', async () => {
    cookieSession();
    await request(app()).get('/plain');
    await request(app()).get('/permission');
    expect(lookups).toBe(1);
    const queries = mockQuery.mock.calls.filter(([t]) => String(t).includes('AS account_status'));
    expect(queries).toHaveLength(1);
    expect(String(queries[0][0])).toMatch(/FROM accounts a JOIN people p ON p\.id = a\.person_id\s+WHERE a\.id = \$1/);
  });

  it('reads again after 30 seconds, so a change made elsewhere is picked up', async () => {
    const t0 = 1_000_000;
    expect((await gate.requestAccess(USER, t0)).allowed).toBe(true);
    person = { ...ACTIVE, account_status: 'suspended' };
    expect((await gate.requestAccess(USER, t0 + 29_000)).allowed).toBe(true);
    expect((await gate.requestAccess(USER, t0 + 30_000)).allowed).toBe(false);
  });

  it('never keeps a refusal: a restored person gets in at once', async () => {
    person = { ...ACTIVE, account_status: 'suspended' };
    expect((await (cookieSession(), request(app()).get('/plain'))).status).toBe(401);
    person = { ...ACTIVE };
    expect((await (cookieSession(), request(app()).get('/plain'))).status).toBe(200);
  });

  it('still refuses with the password-change code while a change is required', async () => {
    person = { ...ACTIVE, must_change_password: true };
    const res = await (cookieSession(), request(app()).get('/plain'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PASSWORD_CHANGE_REQUIRED');
  });

  it('refuses a suspended person before the password-change answer', async () => {
    person = { ...ACTIVE, account_status: 'suspended', must_change_password: true };
    const res = await (cookieSession(), request(app()).get('/plain'));
    expect(res.status).toBe(401);
  });
});

describe('endSessions', () => {
  it("ends the account's live sessions (core keeps them as history)", async () => {
    await gate.endSessions(USER);
    expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('core_end_sessions(core_live_session_ids($1::uuid)'), [USER]);
  });
});
