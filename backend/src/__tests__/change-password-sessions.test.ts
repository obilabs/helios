/**
 * POST /api/v1/user/change-password (routes/user.routes.ts):
 *
 * 1. After a change, every session of the person is ended, the current one
 *    too (core ends them all when a password changes), and the answer says
 *    so, so the page signs in again.
 * 2. The new password is stored where the web sign-in reads it
 *    (auth_accounts, provider 'credential').
 * 5. An account that signs in with Google has no Helios password to change.
 * 3. Refused attempts are limited per signed-in person.
 * 4. The change is recorded in the audit log (core's audit_logs, through
 *    helios_audit_write, the one writer) in the same transaction: if the row
 *    cannot be written, the password is not changed.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import bcrypt from 'bcryptjs';

const query = jest.fn<(...args: any[]) => Promise<any>>();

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
    .send({ person_id: userId, current_password: currentPassword, new_password: newPassword });

const calls = (re: RegExp) => query.mock.calls.filter((c) => re.test(String(c[0])));
const committed = (re: RegExp) => query.mock.calls.filter((c, i) => re.test(String(c[0])) && !rolledBack.has(i));

beforeEach(() => {
  query.mockReset();
  rolledBack.clear();
  query.mockImplementation(base);
});

let provider = 'credential';
async function base(sql: string): Promise<any> {
  const text = String(sql);
  if (/sign_in_providers/.test(text)) return { rows: [{ key: provider }] };
  if (/SELECT password FROM auth_accounts/.test(text)) return { rows: [{ password: hash }] };
  if (/SELECT id FROM auth_sessions WHERE token/.test(text)) return { rows: [{ id: 'session-current' }] };
  if (/helios_audit_write\(/.test(text)) return { rows: [{ id: 'audit-row-1' }] };
  return { rows: [], rowCount: 1 };
}
const ended = () => calls(/core_end_sessions/);

describe('after a password change', () => {
  it('records the change in the audit log through the one writer', async () => {
    expect((await change('u-audit', CURRENT)).status).toBe(200);

    const rows = calls(/helios_audit_write\(/);
    expect(rows).toHaveLength(1);
    const params = rows[0][1] as unknown[];
    expect(params).toEqual(expect.arrayContaining(['account', 'auth.password.change', 'success']));
    expect(calls(/INSERT INTO audit_logs\b/)).toEqual([]);
  });

  it('fails, and keeps the old password and sessions, when the audit row cannot be written', async () => {
    query.mockImplementation(async (sql: string) => {
      if (/helios_audit_write\(/.test(String(sql))) throw new Error('audit insert failed');
      return base(sql);
    });

    expect((await change('u-audit-fails', CURRENT)).status).toBe(500);
    expect(calls(/UPDATE auth_accounts SET password/)).toHaveLength(1);
    expect(committed(/UPDATE auth_accounts SET password/)).toEqual([]);
    expect(ended()).toEqual([]);
  });

  it('logs a failure as its code and a fixed word, never the database message', async () => {
    const quoted = [CURRENT, 'a-new-password-2', hash].join(', ');
    query.mockImplementation(async (sql: string) => {
      if (/helios_audit_write\(/.test(String(sql))) {
        throw Object.assign(new Error(`refused: ${quoted}`), { code: '23514', detail: `Failing row contains (${quoted})` });
      }
      return base(sql);
    });
    logError.mockClear();

    expect((await change('u-log', CURRENT)).status).toBe(500);
    const line = logError.mock.calls.find((c) => c[0] === 'Failed to change password');
    expect(line).toBeTruthy();
    expect(line![1]).toEqual({ code: '23514', error: 'constraint' });
    const serialized = JSON.stringify(logError.mock.calls);
    for (const secret of [CURRENT, 'a-new-password-2', hash]) expect(serialized).not.toContain(secret);
  });

  it('ends every session, the current one too, and says the person is signed out', async () => {
    const res = await change('u-1', CURRENT);

    expect(res.status).toBe(200);
    expect(res.body.data.signed_out).toBe(true);
    expect(calls(/SELECT id FROM auth_sessions WHERE token/)).toEqual([]);
    expect(ended()).toEqual([[expect.stringContaining('core_live_session_ids($1::uuid, $2)'), ['u-1', null]]]);
    expect(calls(/DELETE FROM auth_sessions/)).toEqual([]);
  });

  it('stores the new password for the web sign-in, and clears the change-required flag', async () => {
    expect((await change('u-3', CURRENT, 'brand-new-password')).status).toBe(200);

    const [[sql, accountParams]] = calls(/UPDATE auth_accounts SET password/);
    expect(String(sql)).toContain("provider_id = 'credential'");
    expect(accountParams[0]).toBe('u-3');
    expect(await bcrypt.compare('brand-new-password', accountParams[1])).toBe(true);
    expect(calls(/UPDATE accounts SET must_change_password/)).toEqual([[expect.any(String), ['u-3', false]]]);
    expect(calls(/organization_users/)).toEqual([]); // vocabulary-allow: the retired table, quoted to check it is gone
  });

  it('ends no session when the current password is wrong', async () => {
    const res = await change('u-4', 'wrong-password');
    expect(res.status).toBe(401);
    expect(ended()).toEqual([]);
    expect(calls(/UPDATE auth_accounts/)).toEqual([]);
  });

  it('refuses an account that signs in with Google', async () => {
    provider = 'google';
    try {
      const res = await change('u-5', CURRENT);
      expect(res.status).toBe(409);
      expect(calls(/UPDATE auth_accounts/)).toEqual([]);
      expect(ended()).toEqual([]);
    } finally {
      provider = 'credential';
    }
  });
});

describe('limit on refused attempts', () => {
  it(`refuses after ${PASSWORD_CHANGE_ATTEMPTS} wrong current passwords, for that person only`, async () => {
    for (let i = 0; i < PASSWORD_CHANGE_ATTEMPTS; i++) {
      expect((await change('u-limited', 'wrong-password')).status).toBe(401);
    }
    const res = await change('u-limited', CURRENT);
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: { code: 'rate_limited', message: expect.any(String) } });

    expect((await change('u-other', CURRENT)).status).toBe(200);
  });
});

describe('field names', () => {
  const post = (userId: string, body: object) => request(server).post('/api/v1/user/change-password').set('X-Test-User', userId).send(body);
  const names = { person_id: 'u-names', current_password: 'wrong-password', new_password: 'a-new-password-2' };

  it.each([['userId', 'person_id'], ['currentPassword', 'current_password'], ['newPassword', 'new_password']])(
    'the old name %s is refused, and is not counted as an attempt', async (old, name) => {
      const { [name as keyof typeof names]: value, ...rest } = names;
      const id = `u-names-${old}`;
      for (let i = 0; i <= PASSWORD_CHANGE_ATTEMPTS; i++) {
        const res = await post(id, { ...rest, [old]: value });
        expect([res.status, res.body.error.message]).toEqual([400, `${old} is no longer accepted; use ${name}.`]);
        expect(res.text).not.toContain(names.current_password);
      }
      expect(query.mock.calls).toEqual([]);
      expect((await change(id, CURRENT)).status).toBe(200);
    });

  it('someone else\'s person_id is refused', async () => {
    expect((await post('u-names', { ...names, person_id: 'u-3' })).body.error.code).toBe('own_password_only');
    expect(query.mock.calls).toEqual([]);
  });

  it('the signed-in person and their password status', async () => {
    query.mockImplementation(async () => ({
      rows: [{ id: 'p1', email: 'pat@corp.test', first_name: 'Pat', last_name: 'Lee', role: 'user', created_at: '2026-12-01', organization_id: 'o', must_change_password: true }], rowCount: 1,
    }));
    const get = async (path: string) => (await request(server).get(`/api/v1/user/${path}`).set('X-Test-User', 'p1')).body.data;
    expect(await get('me')).toEqual({ user: { id: 'p1', email: 'pat@corp.test', first_name: 'Pat', last_name: 'Lee', role: 'user', created_at: '2026-12-01' } });
    expect(await get('password-status')).toEqual({ must_change_password: true });
  });
});
