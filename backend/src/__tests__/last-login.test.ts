/**
 * A successful sign-in records organization_users.last_login: the session
 * endpoints served by better-auth (lib/auth.ts, session-create hook) go
 * through lib/last-login.ts.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const TEST_SECRET = 'test-secret-for-last-login-unit-tests-0123456789';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const logAuth = jest.fn<(...args: any[]) => Promise<any>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { logAuth },
  AuditActions: { AUTH_SIGN_IN_SUCCESS: 'auth.sign_in.success', AUTH_SIGN_IN_FAILURE: 'auth.sign_in.failure' },
}));
jest.unstable_mockModule('../config/secrets.js', () => ({
  getAuthSecret: () => TEST_SECRET,
}));

const { recordLastLogin } = await import('../lib/last-login.js');

const isLastLoginWrite = (call: any[]) =>
  /UPDATE organization_users SET last_login = NOW\(\) WHERE id = \$1/.test(String(call[0]));
const lastLoginWrites = () => query.mock.calls.filter(isLastLoginWrite);

describe('recordLastLogin', () => {
  beforeEach(() => query.mockReset());

  it('stamps the time on the signed-in account', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 1 });
    await recordLastLogin('u1');
    expect(lastLoginWrites()).toEqual([[expect.any(String), ['u1']]]);
  });

  it('does nothing without an account id', async () => {
    await recordLastLogin(undefined);
    await recordLastLogin('');
    expect(query).not.toHaveBeenCalled();
  });

  it('never fails the sign-in when the write fails', async () => {
    query.mockRejectedValue(new Error('database unavailable'));
    await expect(recordLastLogin('u1')).resolves.toBeUndefined();
  });
});

describe('session sign-in (better-auth)', () => {
  beforeEach(() => query.mockReset());

  it('records the time when a session is created', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 1 });
    const { auth } = await import('../lib/auth.js');
    const after = (auth.options as any).databaseHooks?.session?.create?.after;
    expect(typeof after).toBe('function');

    await after({ id: 's1', userId: 'u-form', token: 't', expiresAt: new Date() }, null);
    expect(lastLoginWrites()).toEqual([[expect.any(String), ['u-form']]]);
  });
});
