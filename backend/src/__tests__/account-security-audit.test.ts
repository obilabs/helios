/**
 * Two-factor and passkey changes and checks are written to the security audit
 * log (lib/account-security-audit.ts), from the sign-in library's after-hook
 * in lib/auth.ts. The library answers these endpoints before the request
 * audit middleware is mounted, so nothing else records them.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const logAuth = jest.fn<(...args: any[]) => Promise<any>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { logAuth },
  AuditActions: {
    AUTH_SIGN_IN_SUCCESS: 'auth.sign_in.success',
    AUTH_SIGN_IN_FAILURE: 'auth.sign_in.failure',
    AUTH_TWO_FACTOR_VERIFY: 'auth.two_factor.verify',
    AUTH_TWO_FACTOR_ENABLE: 'auth.two_factor.enable',
    AUTH_TWO_FACTOR_DISABLE: 'auth.two_factor.disable',
    AUTH_PASSKEY_ADD: 'auth.passkey.add',
    AUTH_PASSKEY_REMOVE: 'auth.passkey.remove',
    AUTH_PASSKEY_SIGN_IN: 'auth.passkey.sign_in',
  },
}));

const { recordAccountSecurityEvent, recordAccountSecurityRequest } = await import('../lib/account-security-audit.js');
const { APIError } = await import('better-auth/api');
const { accountSecurityEvent, ACCOUNT_SECURITY_EVENTS } = await import('../lib/account-security-events.js');
const { readFileSync } = await import('node:fs');
const auditServiceSource = readFileSync(new URL('../services/security-audit.service.ts', import.meta.url), 'utf8');

const knownUser = () =>
  query.mockImplementation(async (sql: string) => {
    if (String(sql).includes('FROM passkeys')) return { rows: [{ user_id: 'u-pk' }] };
    if (String(sql).includes('FROM organization_users')) return { rows: [{ email: 'p@corp.test', organization_id: 'org-1' }] };
    return { rows: [{ id: 'org-1' }] };
  });

beforeEach(() => {
  query.mockReset();
  logAuth.mockReset();
  logAuth.mockResolvedValue('row-1');
});

describe('which endpoints are recorded', () => {
  it.each([
    ['/two-factor/enable', 'AUTH_TWO_FACTOR_ENABLE'],
    ['/two-factor/disable', 'AUTH_TWO_FACTOR_DISABLE'],
    ['/two-factor/verify-totp', 'AUTH_TWO_FACTOR_VERIFY'],
    ['/two-factor/verify-backup-code', 'AUTH_TWO_FACTOR_VERIFY'],
    ['/passkey/verify-registration', 'AUTH_PASSKEY_ADD'],
    ['/passkey/delete-passkey', 'AUTH_PASSKEY_REMOVE'],
    ['/passkey/verify-authentication', 'AUTH_PASSKEY_SIGN_IN'],
  ])('%s is recorded as %s', (path, action) => {
    expect(accountSecurityEvent(path)?.action).toBe(action);
  });

  it('every action named here exists in AuditActions', () => {
    // Read from the real file: the module itself is mocked in this test.
    for (const event of Object.values(ACCOUNT_SECURITY_EVENTS)) {
      expect(auditServiceSource).toMatch(new RegExp(`\\b${event.action}: '`));
    }
  });

  it('ignores other paths, including ones that only look similar', () => {
    expect(accountSecurityEvent('/sign-in/email')).toBeNull();
    expect(accountSecurityEvent('/two-factor/get-totp-uri')).toBeNull();
    expect(accountSecurityEvent('/passkey/list-user-passkeys')).toBeNull();
    expect(accountSecurityEvent('constructor')).toBeNull();
    expect(accountSecurityEvent(undefined)).toBeNull();
  });
});

describe('recordAccountSecurityEvent', () => {
  it('records a refused code with the account and the library error code', async () => {
    knownUser();
    await recordAccountSecurityEvent({
      path: '/two-factor/verify-totp', userId: 'u1', failed: true, errorCode: 'INVALID_CODE',
      ip: '203.0.113.9', userAgent: 'test-agent',
    });
    expect(logAuth).toHaveBeenCalledWith({
      action: 'auth.two_factor.verify',
      outcome: 'failure',
      userId: 'u1',
      email: 'p@corp.test',
      organizationId: 'org-1',
      ip: '203.0.113.9',
      userAgent: 'test-agent',
      errorMessage: 'Authenticator code: INVALID_CODE',
    });
  });

  it.each([
    ['/two-factor/enable', 'auth.two_factor.enable'],
    ['/two-factor/disable', 'auth.two_factor.disable'],
    ['/two-factor/verify-backup-code', 'auth.two_factor.verify'],
    ['/passkey/verify-registration', 'auth.passkey.add'],
    ['/passkey/delete-passkey', 'auth.passkey.remove'],
    ['/passkey/verify-authentication', 'auth.passkey.sign_in'],
  ])('records success for %s', async (path, action) => {
    knownUser();
    await recordAccountSecurityEvent({ path, userId: 'u1', failed: false });
    expect(logAuth).toHaveBeenCalledWith(expect.objectContaining({ action, outcome: 'success', userId: 'u1' }));
  });

  it('finds the account of a refused passkey sign-in from the credential id', async () => {
    knownUser();
    await recordAccountSecurityEvent({
      path: '/passkey/verify-authentication', credentialId: 'cred-abc', failed: true, errorCode: 'PASSKEY_NOT_FOUND',
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM passkeys'), ['cred-abc']);
    expect(logAuth).toHaveBeenCalledWith(expect.objectContaining({
      action: 'auth.passkey.sign_in', outcome: 'failure', userId: 'u-pk',
    }));
  });

  it('still records when the account is unknown', async () => {
    query.mockResolvedValue({ rows: [{ id: 'org-1' }] });
    await recordAccountSecurityEvent({ path: '/two-factor/verify-totp', failed: true });
    const row = logAuth.mock.calls[0][0] as Record<string, unknown>;
    expect(row).toMatchObject({ action: 'auth.two_factor.verify', outcome: 'failure', organizationId: 'org-1' });
    expect(row.userId).toBeUndefined();
    expect(row.errorMessage).toBe('Authenticator code: refused');
  });

  it('keeps only letters, digits and underscores of an error code', async () => {
    knownUser();
    await recordAccountSecurityEvent({ path: '/two-factor/verify-totp', userId: 'u1', failed: true, errorCode: 'BAD <code> 123456!' });
    expect((logAuth.mock.calls[0][0] as any).errorMessage).toBe('Authenticator code: BADcode123456');
  });
});

describe('recordAccountSecurityRequest (the after-hook in lib/auth.ts)', () => {
  const refused = (code: string) => new APIError('UNAUTHORIZED', { code, message: 'refused' });

  function ctx(over: Record<string, any>) {
    const { context, ...rest } = over;
    return {
      headers: new Headers({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1', 'user-agent': 'agent-1' }),
      getSignedCookie: async (): Promise<string | null> => null,
      ...rest,
      context: {
        secret: 'unused',
        createAuthCookie: (name: string) => ({ name: `helios.${name}` }),
        internalAdapter: { findVerificationValue: async (): Promise<null> => null },
        ...context,
      },
    };
  }

  it('records a completed code step against the new session, never the code', async () => {
    knownUser();
    await recordAccountSecurityRequest(ctx({
      path: '/two-factor/verify-totp',
      body: { code: '493817' },
      context: { newSession: { user: { id: 'u-new' } }, returned: { token: 't' } },
    }));
    expect(logAuth).toHaveBeenCalledWith(expect.objectContaining({
      action: 'auth.two_factor.verify', outcome: 'success', userId: 'u-new', ip: '203.0.113.7', userAgent: 'agent-1',
    }));
    expect(JSON.stringify(logAuth.mock.calls)).not.toContain('493817');
    expect(JSON.stringify(query.mock.calls)).not.toContain('493817');
  });

  it('records a refused code step against the pending sign-in, never the code', async () => {
    knownUser();
    const findVerificationValue = jest.fn(async (id: string) => (id === 'pending-1' ? { value: 'u-pending' } : null));
    await recordAccountSecurityRequest(ctx({
      path: '/two-factor/verify-backup-code',
      body: { code: 'ABCDE-12345' },
      getSignedCookie: async (name: string) => (name === 'helios.two_factor' ? 'pending-1' : null),
      context: { returned: refused('INVALID_BACKUP_CODE'), internalAdapter: { findVerificationValue } },
    }));
    expect(logAuth).toHaveBeenCalledWith(expect.objectContaining({
      action: 'auth.two_factor.verify', outcome: 'failure', userId: 'u-pending',
      errorMessage: 'Backup code: INVALID_BACKUP_CODE',
    }));
    expect(JSON.stringify(logAuth.mock.calls)).not.toContain('ABCDE-12345');
  });

  it('records a settings change against the signed-in session, never the password', async () => {
    knownUser();
    await recordAccountSecurityRequest(ctx({
      path: '/two-factor/disable',
      body: { password: 'not-recorded-pw' },
      context: { session: { user: { id: 'u-me' } }, returned: { status: true } },
    }));
    expect(logAuth).toHaveBeenCalledWith(expect.objectContaining({ action: 'auth.two_factor.disable', outcome: 'success', userId: 'u-me' }));
    expect(JSON.stringify(logAuth.mock.calls)).not.toContain('not-recorded-pw');
  });

  it('records a refused passkey sign-in against the passkey owner', async () => {
    knownUser();
    await recordAccountSecurityRequest(ctx({
      path: '/passkey/verify-authentication',
      body: { response: { id: 'cred-xyz', response: { signature: 'sig-not-recorded' } } },
      context: { returned: refused('AUTHENTICATION_FAILED') },
    }));
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM passkeys'), ['cred-xyz']);
    expect(logAuth).toHaveBeenCalledWith(expect.objectContaining({
      action: 'auth.passkey.sign_in', outcome: 'failure', userId: 'u-pk',
    }));
    expect(JSON.stringify(logAuth.mock.calls)).not.toContain('sig-not-recorded');
  });

  it('does nothing for a path it does not record', async () => {
    await recordAccountSecurityRequest(ctx({ path: '/sign-in/email', context: {} }));
    expect(logAuth).not.toHaveBeenCalled();
  });

  it('lib/auth.ts sends these paths to the recorder before the sign-in branch', async () => {
    const source = readFileSync(new URL('../lib/auth.ts', import.meta.url), 'utf8');
    const hook = source.indexOf('if (accountSecurityEvent(ctx.path))');
    expect(hook).toBeGreaterThan(-1);
    expect(source.indexOf('recordAccountSecurityRequest', hook)).toBeGreaterThan(hook);
    expect(hook).toBeLessThan(source.indexOf("ctx.path !== '/sign-in/email'"));
  });
});
