/**
 * D-084 sign-in changes:
 * (1) an admin-set password must be changed before anything else works;
 * (2) the setup link sets the chosen password on Google too, Google first;
 * (3) Sign in with Google only through a link Helios made, and no session for a
 *     deactivated, suspended or deleted person.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { sessionCookie, sessionFromHeaders } from './helpers/session-cookie.js';

const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>>();
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: async <T>(work: () => Promise<T>) => work() },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const googleOn = { value: false };
jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: { api: { getSession: sessionFromHeaders } },
  googleSignInActive: () => googleOn.value,
  reloadAuth: jest.fn(async (): Promise<void> => undefined),
}));
const verifyToken = jest.fn<any>();
const markTokenAsUsed = jest.fn<any>(async (): Promise<void> => undefined);
jest.unstable_mockModule('../services/password-setup.service.js', () => ({
  PasswordSetupService: { verifyToken, markTokenAsUsed },
}));
const setUserPassword = jest.fn<any>();
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { setUserPassword },
}));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'a'), logAuth: jest.fn(async () => 'a') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../lib/last-login.js', () => ({ recordLastLogin: jest.fn(async () => undefined) }));

const changeLib = await import('../lib/password-change-required.js');
const { mayHaveSession } = await import('../lib/session-gate.js');
const { googleSignInConfig, googleSignInRedirectUri } = await import('../config/google-sign-in.js');
const { authenticateToken } = await import('../middleware/auth.js');
const { default: authRouter } = await import('../routes/auth.routes.js');

const USER = '11111111-1111-4111-8111-111111111111';
let flag = false;

beforeEach(() => {
  jest.clearAllMocks();
  changeLib.clearPasswordChangeCacheForTests();
  flag = false;
  mockQuery.mockImplementation(async (text: string, params: unknown[] = []) => {
    if (text.includes('AS account_status') && text.includes('a.must_change_password')) {
      return { rows: [{ account_status: 'active', person_deleted_at: null, must_change_password: flag, permissions: ['ai:write'], is_owner: false, is_contact: false }] };
    }
    if (text.includes('SET must_change_password')) { flag = params[1] as boolean; return { rows: [] }; }
    return { rows: [] };
  });
});

function cookieFor(userId: string) {
  return sessionCookie({ userId, email: 'p@example.com', role: 'user', organizationId: 'org-1' });
}

function protectedApp(): Express {
  const a = express();
  a.get('/api/v1/organization/users', authenticateToken, (_req, res) => res.json({ ok: true }));
  a.post('/api/v1/user/change-password', authenticateToken, (_req, res) => res.json({ ok: true }));
  a.get('/api/v1/user/password-status', authenticateToken, (_req, res) => res.json({ ok: true }));
  return a;
}

describe('an admin-set password must be changed first', () => {
  it('refuses other requests with a code and a header the screen reacts to', async () => {
    flag = true;
    const res = await request(protectedApp()).get('/api/v1/organization/users').set('Cookie', cookieFor(USER));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('password_change_required');
    expect(res.headers['x-helios-password-change-required']).toBe('1');
  });

  it('still allows the change itself and the status check', async () => {
    flag = true;
    const auth = cookieFor(USER);
    expect((await request(protectedApp()).post('/api/v1/user/change-password').set('Cookie', auth)).status).toBe(200);
    expect((await request(protectedApp()).get('/api/v1/user/password-status').set('Cookie', auth)).status).toBe(200);
  });

  it('lets everything through once the flag is cleared, at once in this process', async () => {
    flag = true;
    expect(await changeLib.mustChangePassword(USER)).toBe(true);
    await changeLib.setMustChangePassword(USER, false);
    const res = await request(protectedApp()).get('/api/v1/organization/users').set('Cookie', cookieFor(USER));
    expect(res.status).toBe(200);
  });

  it('does not let a request through on a guess when the lookup fails', async () => {
    // The same lookup decides whether the person may still be signed in, and a
    // start-up that could not apply a migration never serves requests.
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));
    const res = await request(protectedApp()).get('/api/v1/organization/users').set('Cookie', cookieFor(USER));
    expect(res.status).toBe(500);
  });

  it('allows only the change and status paths, under /api/v1', () => {
    expect(changeLib.allowedWhileChangeRequired('POST', '/api/v1/user/change-password')).toBe(true);
    expect(changeLib.allowedWhileChangeRequired('POST', '/api/user/change-password')).toBe(false);
    expect(changeLib.allowedWhileChangeRequired('GET', '/api/v1/user/password-status?x=1')).toBe(true);
    expect(changeLib.allowedWhileChangeRequired('GET', '/api/v1/user/change-password')).toBe(false);
    expect(changeLib.allowedWhileChangeRequired('POST', '/api/v1/organization/users')).toBe(false);
  });
});

describe('the setup link sets the Google password too', () => {
  const CHOSEN = `c-${randomUUID()}`;
  function app(): Express {
    const a = express();
    a.use(express.json());
    a.use('/api/v1/auth', authRouter);
    return a;
  }
  function account(googleId: string | null) {
    mockQuery.mockImplementation(async (text: string, params: unknown[] = []) => {
      if (text.includes('SELECT organization_id, email, google_workspace_id')) {
        return { rows: [{ organization_id: 'org-1', email: 'New.Hire@example.com', google_workspace_id: googleId }] };
      }
      if (text.includes('SET must_change_password')) { flag = params[1] as boolean; return { rows: [] }; }
      if (text.includes('JOIN sign_in_providers')) return { rows: [{ key: 'credential' }] };
      if (text.includes('UPDATE auth_accounts SET password')) return { rows: [], rowCount: 1 };
      if (text.includes('SELECT id, email, first_name')) {
        return { rows: [{ id: USER, email: 'new.hire@example.com', first_name: 'New', last_name: 'Hire', role: 'user', organization_id: 'org-1' }] };
      }
      if (text.includes('FROM organizations')) return { rows: [{ id: 'org-1', name: 'Org', domain: 'example.com' }] };
      return { rows: [] };
    });
  }

  beforeEach(() => {
    verifyToken.mockResolvedValue({ valid: true, userId: USER });
  });

  it('sets it on Google with no forced change, then in Helios, and clears the stored first password', async () => {
    account('100123');
    setUserPassword.mockResolvedValue({ success: true });
    flag = true;
    const res = await request(app()).post('/api/v1/auth/setup-password').send({ token: 'tok', password: CHOSEN });
    expect(res.status).toBe(200);
    expect(res.body.data.google_password_set).toBe(true);
    expect(setUserPassword).toHaveBeenCalledWith('org-1', '100123', CHOSEN);
    const cleared = mockQuery.mock.calls.find(([t]) => String(t).includes('UPDATE user_initial_passwords'));
    expect(cleared?.[1]).toEqual(['org-1', 'new.hire@example.com', USER]);
    expect(mockQuery.mock.calls.some(([t]) => String(t).includes('UPDATE auth_accounts SET password'))).toBe(true);
    expect(mockQuery.mock.calls.some(([t]) => String(t).includes("UPDATE accounts SET status = 'active'"))).toBe(true);
    expect(flag).toBe(false);
    expect(markTokenAsUsed).toHaveBeenCalledWith('tok');
  });

  it('changes nothing when Google refuses the password, and the link still works', async () => {
    account('100123');
    setUserPassword.mockResolvedValue({ success: false, error: 'Password is too weak' });
    const res = await request(app()).post('/api/v1/auth/setup-password').send({ token: 'tok', password: CHOSEN });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).toMatch(/Google did not accept/);
    expect(mockQuery.mock.calls.some(([t]) => String(t).includes('UPDATE auth_accounts SET password'))).toBe(false);
    expect(markTokenAsUsed).not.toHaveBeenCalled();
  });

  it('a Google link on record that is not an account id is not used: nothing changes, the reply says why, and the link still works', async () => {
    account('someone@example.com');
    const res = await request(app()).post('/api/v1/auth/setup-password').send({ token: 'tok', password: CHOSEN });
    expect([res.status, res.body.error.code]).toEqual([409, 'not_linked']);
    expect(res.body.error.message).toContain('Ask your administrator to link your Google account, then use this link again.');
    expect(setUserPassword).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls.some(([t]) => String(t).includes('UPDATE auth_accounts SET password'))).toBe(false);
    expect(markTokenAsUsed).not.toHaveBeenCalled();
  });

  it('a Helios-only person does not touch Google', async () => {
    account(null);
    const res = await request(app()).post('/api/v1/auth/setup-password').send({ token: 'tok', password: CHOSEN });
    expect(res.status).toBe(200);
    expect(res.body.data.google_password_set).toBe(false);
    expect(setUserPassword).not.toHaveBeenCalled();
  });
});

describe('Sign in with Google', () => {
  it('is on only with both a client id and a secret', () => {
    expect(googleSignInConfig({})).toBeNull();
    expect(googleSignInConfig({ GOOGLE_SIGNIN_CLIENT_ID: 'id' })).toBeNull();
    expect(googleSignInConfig({ GOOGLE_SIGNIN_CLIENT_ID: ' id ', GOOGLE_SIGNIN_CLIENT_SECRET: 's' })).toEqual({ clientId: 'id', clientSecret: 's' });
  });

  it('names the redirect URI to register', () => {
    expect(googleSignInRedirectUri('https://helios.example.com/')).toBe('https://helios.example.com/api/auth/callback/google');
    expect(googleSignInRedirectUri(undefined)).toBeNull();
  });

  it('the methods route says whether it is on, and at which address', async () => {
    const a = express();
    a.use('/api/v1/auth', authRouter);
    const saved = { APP_URL: process.env['APP_URL'], PUBLIC_URL: process.env['PUBLIC_URL'], FRONTEND_URL: process.env['FRONTEND_URL'] };
    try {
      delete process.env['APP_URL']; delete process.env['FRONTEND_URL'];
      process.env['PUBLIC_URL'] = 'https://helios.example.com/some/path';
      googleOn.value = false;
      expect((await request(a).get('/api/v1/auth/methods')).body.data).toEqual({ google: false, address: 'https://helios.example.com' });
      googleOn.value = true;
      expect((await request(a).get('/api/v1/auth/methods')).body.data).toEqual({ google: true, address: 'https://helios.example.com' });
      delete process.env['PUBLIC_URL'];
      expect((await request(a).get('/api/v1/auth/methods')).body.data.address).toBeNull();
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});

describe('no session for a person who must not have one', () => {
  it('refuses deactivated, suspended and deleted people, and unknown ids', () => {
    expect(mayHaveSession({ account_status: 'active', person_deleted_at: null })).toBe(true);
    expect(mayHaveSession({ account_status: null, person_deleted_at: null })).toBe(false);
    expect(mayHaveSession({ account_status: 'invited', person_deleted_at: null })).toBe(false);
    expect(mayHaveSession({ account_status: 'suspended', person_deleted_at: null })).toBe(false);
    expect(mayHaveSession({ account_status: 'deleted', person_deleted_at: null })).toBe(false);
    expect(mayHaveSession({ account_status: 'active', person_deleted_at: '2026-12-01' })).toBe(false);
    expect(mayHaveSession(undefined)).toBe(false);
  });
});
