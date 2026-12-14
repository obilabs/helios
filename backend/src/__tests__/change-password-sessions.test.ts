/**
 * POST /api/v1/user/change-password (routes/user.routes.ts):
 *
 * 1. After a change, the person's other sessions are ended; the one they are
 *    using stays.
 * 2. The new password is stored where the web sign-in reads it
 *    (auth_accounts, provider 'credential') as well as organization_users.
 * 3. Refused attempts are limited per signed-in person.
 * 4. The change is recorded in the audit log (security_audit_logs), not in
 *    the old audit_logs table, in the same transaction: if the row cannot be
 *    written, the password is not changed.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import bcrypt from 'bcryptjs';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const currentSessionToken = jest.fn<(...args: any[]) => Promise<string | null>>();

// A transaction that fails rolls back: its statements are noted as undone.
const rolledBack = new Set<number>();
const inTransaction = async <T>(work: () => Promise<T>): Promise<T> => {
  const first = query.mock.calls.length;
  try {
    return await work();
  } catch (error) {
    for (let i = first; i < query.mock.calls.length; i++) rolledBack.add(i);
    throw error;
  }
};
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction } }));
const logError = jest.fn();
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: logError },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  // Signed in as the id in the X-Test-User header.
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: req.get('X-Test-User'), email: 'person@corp.test', role: 'user', organizationId: 'org-1' };
    next();
  },
  currentSessionToken,
}));

const { PASSWORD_CHANGE_ATTEMPTS } = await import('../middleware/rate-limits.js');
const { default: userRoutes } = await import('../routes/user.routes.js');

const CURRENT = 'current-password-1';
const hash = await bcrypt.hash(CURRENT, 4);

const server = (() => {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/user', userRoutes);
  return a;
})();

const change = (userId: string, currentPassword: string, newPassword = 'a-new-password-2') =>
  request(server)
    .post('/api/v1/user/change-password')
    .set('X-Test-User', userId)
    .send({ userId, currentPassword, newPassword });

const calls = (re: RegExp) => query.mock.calls.filter((c) => re.test(String(c[0])));
const committed = (re: RegExp) => query.mock.calls.filter((c, i) => re.test(String(c[0])) && !rolledBack.has(i));

beforeEach(() => {
  query.mockReset();
  rolledBack.clear();
  currentSessionToken.mockReset();
  query.mockImplementation(async (sql: string) => {
    if (/SELECT password_hash FROM organization_users/.test(String(sql))) return { rows: [{ password_hash: hash }] };
    if (/INSERT INTO security_audit_logs/.test(String(sql))) return { rows: [{ id: 'audit-row-1' }] };
    return { rows: [], rowCount: 2 };
  });
});

describe('after a password change', () => {
  it('records the change in the audit log, and nothing in the old audit_logs table', async () => {
    currentSessionToken.mockResolvedValue('tok');
    expect((await change('u-audit', CURRENT)).status).toBe(200);

    const rows = calls(/INSERT INTO security_audit_logs/);
    expect(rows).toHaveLength(1);
    const params = rows[0][1] as unknown[];
    expect(params).toEqual(expect.arrayContaining(['u-audit', 'auth.password.change', 'org-1', 'success']));
    expect(calls(/INSERT INTO audit_logs\b/)).toEqual([]);
  });

  it('fails, and keeps the old password and sessions, when the audit row cannot be written', async () => {
    currentSessionToken.mockResolvedValue('tok');
    query.mockImplementation(async (sql: string) => {
      if (/INSERT INTO security_audit_logs/.test(String(sql))) throw new Error('audit insert failed');
      return /SELECT password_hash FROM organization_users/.test(String(sql))
        ? { rows: [{ password_hash: hash }] }
        : { rows: [], rowCount: 2 };
    });

    expect((await change('u-audit-fails', CURRENT)).status).toBe(500);
    expect(calls(/UPDATE organization_users SET password_hash/)).toHaveLength(1);
    expect(committed(/UPDATE organization_users SET password_hash/)).toEqual([]);
    expect(committed(/UPDATE auth_accounts SET password/)).toEqual([]);
    expect(calls(/DELETE FROM auth_sessions/)).toEqual([]);
  });

  it('logs a failure as its code and a fixed word, never the database message', async () => {
    const quoted = [CURRENT, 'a-new-password-2', hash].join(', ');
    currentSessionToken.mockResolvedValue('tok');
    query.mockImplementation(async (sql: string) => {
      if (/INSERT INTO security_audit_logs/.test(String(sql))) {
        throw Object.assign(new Error(`refused: ${quoted}`), { code: '23514', detail: `Failing row contains (${quoted})` });
      }
      return /SELECT password_hash FROM organization_users/.test(String(sql))
        ? { rows: [{ password_hash: hash }] }
        : { rows: [], rowCount: 2 };
    });
    logError.mockClear();

    expect((await change('u-log', CURRENT)).status).toBe(500);
    const line = logError.mock.calls.find((c) => c[0] === 'Failed to change password');
    expect(line).toBeTruthy();
    expect(line![1]).toEqual({ code: '23514', error: 'constraint' });
    const serialized = JSON.stringify(logError.mock.calls);
    for (const secret of [CURRENT, 'a-new-password-2', hash]) expect(serialized).not.toContain(secret);
  });

  it('ends the other sessions and keeps the current one', async () => {
    currentSessionToken.mockResolvedValue('tok-current');
    const res = await change('u-1', CURRENT);

    expect(res.status).toBe(200);
    expect(calls(/DELETE FROM auth_sessions/)).toEqual([
      [expect.stringMatching(/WHERE user_id = \$1 AND token <> \$2/), ['u-1', 'tok-current']],
    ]);
  });

  it('ends every session when the request carried no session (bearer token)', async () => {
    currentSessionToken.mockResolvedValue(null);
    expect((await change('u-2', CURRENT)).status).toBe(200);
    expect(calls(/DELETE FROM auth_sessions/)).toEqual([[expect.not.stringContaining('token'), ['u-2']]]);
  });

  it('stores the new password for the web sign-in as well', async () => {
    currentSessionToken.mockResolvedValue('tok');
    expect((await change('u-3', CURRENT, 'brand-new-password')).status).toBe(200);

    const [[, accountParams]] = calls(/UPDATE auth_accounts SET password/);
    const [[, userParams]] = calls(/UPDATE organization_users SET password_hash/);
    expect(accountParams[1]).toBe('u-3');
    expect(accountParams[0]).toBe(userParams[0]);
    expect(await bcrypt.compare('brand-new-password', accountParams[0])).toBe(true);
  });

  it('ends no session when the current password is wrong', async () => {
    const res = await change('u-4', 'wrong-password');
    expect(res.status).toBe(401);
    expect(calls(/DELETE FROM auth_sessions/)).toEqual([]);
    expect(calls(/UPDATE auth_accounts/)).toEqual([]);
  });
});

describe('limit on refused attempts', () => {
  it(`refuses after ${PASSWORD_CHANGE_ATTEMPTS} wrong current passwords, for that person only`, async () => {
    for (let i = 0; i < PASSWORD_CHANGE_ATTEMPTS; i++) {
      expect((await change('u-limited', 'wrong-password')).status).toBe(401);
    }
    const res = await change('u-limited', CURRENT);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMIT_EXCEEDED');

    currentSessionToken.mockResolvedValue('tok');
    expect((await change('u-other', CURRENT)).status).toBe(200);
  });
});
