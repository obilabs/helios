/**
 * Sign-in attempts through the session endpoints are written to the security
 * audit log (lib/sign-in-audit.ts).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const logAuth = jest.fn<(...args: any[]) => Promise<any>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { logAuth },
  AuditActions: { AUTH_SIGN_IN_SUCCESS: 'auth.sign_in.success', AUTH_SIGN_IN_FAILURE: 'auth.sign_in.failure', AUTH_TWO_FACTOR_CHALLENGE: 'auth.two_factor.challenge' },
}));

const { recordSignInAttempt, codeStillNeeded } = await import('../lib/sign-in-audit.js');

const knownUser = () =>
  query.mockImplementation(async (sql: string) =>
    String(sql).includes('FROM organization_users')
      ? { rows: [{ id: 'u1', organization_id: 'org-1' }] }
      : { rows: [{ id: 'org-1' }] }
  );
const unknownUser = () =>
  query.mockImplementation(async (sql: string) =>
    String(sql).includes('FROM organization_users') ? { rows: [] } : { rows: [{ id: 'org-1' }] }
  );

describe('recordSignInAttempt', () => {
  beforeEach(() => {
    query.mockReset();
    logAuth.mockReset();
    logAuth.mockResolvedValue('row-1');
  });

  it('records a refused sign-in for a known account, with who and from where', async () => {
    knownUser();
    await recordSignInAttempt({
      email: '  Admin@Corp.test ',
      failed: true,
      errorCode: 'INVALID_EMAIL_OR_PASSWORD',
      ip: '203.0.113.9',
      userAgent: 'test-agent',
    });

    expect(logAuth).toHaveBeenCalledWith({
      action: 'auth.sign_in.failure',
      outcome: 'failure',
      userId: 'u1',
      email: 'admin@corp.test',
      organizationId: 'org-1',
      ip: '203.0.113.9',
      userAgent: 'test-agent',
      errorMessage: 'INVALID_EMAIL_OR_PASSWORD',
    });
  });

  it('records a refused sign-in for an address with no account', async () => {
    unknownUser();
    await recordSignInAttempt({ email: 'nobody@corp.test', failed: true });

    const row = logAuth.mock.calls[0][0] as Record<string, unknown>;
    expect(row).toMatchObject({
      action: 'auth.sign_in.failure',
      outcome: 'failure',
      email: 'nobody@corp.test',
      organizationId: 'org-1',
      errorMessage: 'sign-in refused',
    });
    expect(row.userId).toBeUndefined();
  });

  it('records a successful sign-in without an error message', async () => {
    knownUser();
    await recordSignInAttempt({ email: 'admin@corp.test', failed: false });

    const row = logAuth.mock.calls[0][0] as Record<string, unknown>;
    expect(row).toMatchObject({ action: 'auth.sign_in.success', outcome: 'success', userId: 'u1' });
    expect(row.errorMessage).toBeUndefined();
  });

  it('still records when no address was sent, and caps a very long one', async () => {
    unknownUser();
    await recordSignInAttempt({ failed: true });
    expect((logAuth.mock.calls[0][0] as any).email).toBeUndefined();

    await recordSignInAttempt({ email: 'a'.repeat(400) + '@corp.test', failed: true });
    expect(((logAuth.mock.calls[1][0] as any).email as string).length).toBe(254);
  });

  it('never receives or stores a password', async () => {
    knownUser();
    await recordSignInAttempt({ email: 'admin@corp.test', failed: true, ...( { password: 'should-not-appear' } as object) });
    expect(JSON.stringify(logAuth.mock.calls)).not.toContain('should-not-appear');
    expect(JSON.stringify(query.mock.calls)).not.toContain('should-not-appear');
  });
});

/**
 * The password step of a two-factor sign-in is "code requested", not a
 * completed sign-in. Our after-hook runs before the two-factor plugin's, so
 * the answer does not carry twoFactorRedirect yet: the check must not depend
 * on it.
 */
describe('password step of a two-factor sign-in', () => {
  beforeEach(() => {
    query.mockReset();
    logAuth.mockReset();
    logAuth.mockResolvedValue('row-1');
  });

  it('is recorded as a code request, not a sign-in', async () => {
    knownUser();
    await recordSignInAttempt({ email: 'admin@corp.test', failed: false, codeRequested: true });
    expect(logAuth).toHaveBeenCalledTimes(1);
    expect(logAuth.mock.calls[0][0]).toMatchObject({
      action: 'auth.two_factor.challenge', outcome: 'success', userId: 'u1',
    });
  });

  it('a refused password is still a refusal', async () => {
    knownUser();
    await recordSignInAttempt({ email: 'admin@corp.test', failed: true, codeRequested: true });
    expect(logAuth.mock.calls[0][0]).toMatchObject({ action: 'auth.sign_in.failure' });
  });
});

describe('codeStillNeeded', () => {
  const ctxWith = (over: { twoFactorEnabled?: boolean; returned?: any; plugin?: any; trustCookie?: string | null }) => ({
    path: '/sign-in/email',
    getSignedCookie: async (name: string) => (name === 'helios.trust_device' ? over.trustCookie ?? null : null),
    context: {
      // As our hook sees it: the session is still there, no redirect flag yet.
      returned: over.returned ?? { redirect: false, token: 't', user: {} },
      newSession: { user: { id: 'u1', twoFactorEnabled: over.twoFactorEnabled }, session: { token: 't' } },
      secret: 'unused',
      createAuthCookie: (name: string) => ({ name: `helios.${name}` }),
      getPlugin: (id: string) => (id === 'two-factor' ? over.plugin : undefined),
    },
  });

  it('yes when the account has two-factor on, before any redirect flag exists', async () => {
    expect(await codeStillNeeded(ctxWith({ twoFactorEnabled: true }))).toBe(true);
  });

  it('no when two-factor is off', async () => {
    expect(await codeStillNeeded(ctxWith({ twoFactorEnabled: false }))).toBe(false);
  });

  it('yes when the answer already says so', async () => {
    expect(await codeStillNeeded(ctxWith({ returned: { twoFactorRedirect: true } }))).toBe(true);
  });

  it("follows the plugin's own check when it offers one (a trusted device)", async () => {
    const shouldRequireTwoFactor = jest.fn(async () => false);
    expect(await codeStillNeeded(ctxWith({ twoFactorEnabled: true, plugin: { shouldRequireTwoFactor } }))).toBe(false);
    expect(shouldRequireTwoFactor).toHaveBeenCalled();
  });

  it("with the installed two-factor plugin's real check: a code is needed without a trusted device", async () => {
    const { twoFactor } = await import('better-auth/plugins');
    const plugin = twoFactor();
    expect(typeof (plugin as any).shouldRequireTwoFactor).toBe('function');
    expect(await codeStillNeeded(ctxWith({ twoFactorEnabled: true, plugin }))).toBe(true);
    expect(await codeStillNeeded(ctxWith({ twoFactorEnabled: false, plugin }))).toBe(false);
  });

  it('without the plugin check: no code for a signed trusted-device cookie, a code otherwise', async () => {
    expect(await codeStillNeeded(ctxWith({ twoFactorEnabled: true, trustCookie: 'tok!id' }))).toBe(false);
    expect(await codeStillNeeded(ctxWith({ twoFactorEnabled: true, trustCookie: null }))).toBe(true);
  });
});

describe('the sign-in hook in lib/auth.ts', () => {
  it('asks codeStillNeeded rather than relying on twoFactorRedirect alone', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../lib/auth.ts', import.meta.url), 'utf8');
    expect(source).toMatch(/codeRequested = !failed && !isGoogle && \(await codeStillNeeded\(ctx\)\)/);
    expect(source).not.toMatch(/if \(!failed && returned\?\.twoFactorRedirect\) return;/);
  });
});
