/**
 * The code step of a sign-in takes an authenticator code or one backup code
 * (My Account says each backup code signs you in once).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';

const verifyTotp = vi.fn();
const verifyBackupCode = vi.fn();
const getSession = vi.fn();

vi.mock('better-auth/react', () => ({
  createAuthClient: () => ({
    twoFactor: { verifyTotp, verifyBackupCode },
    getSession,
  }),
}));
vi.mock('better-auth/client/plugins', () => ({ twoFactorClient: () => ({}) }));
vi.mock('@better-auth/passkey/client', () => ({ passkeyClient: () => ({}) }));
vi.mock('../config/api', () => ({ API_BASE_URL: 'http://localhost' }));

const { verify2FACode, verify2FABackupCode } = await import('./auth-client');

const signedIn = {
  data: {
    session: { id: 's1', userId: 'u1', expiresAt: new Date().toISOString() },
    user: { id: 'u1', email: 'p@example.com', role: 'user', organizationId: 'org-1' },
  },
};

beforeEach(() => {
  verifyTotp.mockReset();
  verifyBackupCode.mockReset();
  getSession.mockReset();
  getSession.mockResolvedValue(signedIn);
});

describe('verify2FABackupCode', () => {
  it('sends the backup code to the backup-code check, not the authenticator check', async () => {
    verifyBackupCode.mockResolvedValue({ data: {}, error: null });
    const r = await verify2FABackupCode('  AbCdE-12345 ');
    expect(verifyBackupCode).toHaveBeenCalledWith({ code: 'AbCdE-12345' });
    expect(verifyTotp).not.toHaveBeenCalled();
    expect(r.success).toBe(true);
    expect(r.user?.id).toBe('u1');
  });

  it('passes on a refusal', async () => {
    verifyBackupCode.mockResolvedValue({ data: null, error: { message: 'Invalid backup code' } });
    const r = await verify2FABackupCode('used-code');
    expect(r).toEqual({ success: false, error: 'Invalid backup code' });
    expect(getSession).not.toHaveBeenCalled();
  });
});

describe('verify2FACode', () => {
  it('still sends an authenticator code to the authenticator check', async () => {
    verifyTotp.mockResolvedValue({ data: {}, error: null });
    const r = await verify2FACode('123456');
    expect(verifyTotp).toHaveBeenCalledWith({ code: '123456' });
    expect(verifyBackupCode).not.toHaveBeenCalled();
    expect(r.success).toBe(true);
  });
});

describe('the sign-in page', () => {
  const page = readFileSync(new URL('../pages/LoginPage.tsx', import.meta.url), 'utf8');

  it('offers "Use a backup code" on the code step and uses the backup-code check', () => {
    expect(page).toContain('Use a backup code');
    expect(page).toMatch(/verify2FABackupCode\(backupCode\)/);
  });
});
