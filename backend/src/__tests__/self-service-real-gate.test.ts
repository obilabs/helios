/**
 * The sign-in and self-service routers (7c-3a) behind the REAL session check
 * (`middleware/auth.ts` authenticateToken and requirePermission): no cookie is
 * 401, and a person who must change an admin-set password is refused 403
 * `password_change_required` with the X-Helios-Password-Change-Required header
 * everywhere except the password change and the password status.
 *
 * self-service-on-core.test.ts stands a session in; this file does not. Only
 * the sign-in library's session lookup and the session gate's database read
 * are stubbed. The gate is not changed by 7c-3a, so this passes before and
 * after the move.
 */
import { jest, describe, it, expect } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();
const HEADER = 'x-helios-password-change-required';

/** x-session: absent = no cookie; 'admin' = signed in; 'must-change' = admin-set password. */
const getSession = async ({ headers }: { headers: any }) => {
  const who = typeof headers?.get === 'function' ? headers.get('x-session') : headers?.['x-session'];
  if (!who) return null;
  return { user: { id: `u-${who}`, email: `${who}@example.com`, organizationId: 'org-1' }, session: { token: 't' } };
};
const requestAccess = async (id?: string) => ({
  allowed: Boolean(id),
  mustChangePassword: id === 'u-must-change',
  role: 'admin',
  permissions: ['admin:full'],
  isOwner: false,
  isEmployee: true,
});

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: fn().mockResolvedValue({ rows: [] }), inTransaction: fn().mockImplementation(async (w: any) => w()) },
}));
jest.unstable_mockModule('../lib/auth.js', () => ({ auth: { api: { getSession } }, googleSignInActive: () => false }));
jest.unstable_mockModule('../lib/session-gate.js', () => ({
  requestAccess,
  forgetRequestAccess: jest.fn(),
  clearRequestAccessCacheForTests: jest.fn(),
  endOtherSessions: fn().mockResolvedValue(0),
}));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../middleware/rate-limits.js', () => ({
  PASSWORD_CHANGE_ATTEMPTS: 5,
  perUserLimit: () => (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({ PasswordSetupService: { verifyToken: fn(), markTokenAsUsed: fn() } }));
jest.unstable_mockModule('../lib/accounts.js', () => ({
  pinnedProviderKey: fn(), passwordHash: fn(), setPassword: fn(), setPasswordHash: fn(), activateAccount: fn(),
}));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({ securityAudit: { logRequired: fn() }, AuditActions: {} }));
jest.unstable_mockModule('../lib/person-store.js', () => ({ updatePerson: fn().mockResolvedValue(true) }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: {} }));
jest.unstable_mockModule('../lib/initial-password-store.js', () => ({ encryptInitialPassword: (t: string) => t, decryptInitialPassword: (t: string) => t }));
jest.unstable_mockModule('../services/login-activity-sync.service.js', () => ({ loginActivitySync: { pull: fn() } }));
jest.unstable_mockModule('../services/geoip.service.js', () => ({ geoipService: { enrichLoginActivity: fn(), status: () => ({}) } }));

const { default: userRoutes } = await import('../routes/user.routes.js');
const { default: prefRoutes } = await import('../routes/user-preferences.routes.js');
const { default: initialRoutes } = await import('../routes/initial-passwords.routes.js');
const { default: loginRoutes } = await import('../routes/login-activity.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/user', userRoutes);
  a.use('/api/v1/user-preferences', prefRoutes);
  a.use('/api/v1/initial-passwords', initialRoutes);
  a.use('/api/v1/login-activity', loginRoutes);
  return a;
}

const send = (verb: string, path: string, session?: string) => {
  const r = (request(app()) as any)[verb](path);
  if (session) r.set('x-session', session);
  return r.send({}) as request.Test;
};

const GATED: Array<[string, string]> = [
  ['get', '/api/v1/user/me'],
  ['get', '/api/v1/user-preferences'],
  ['put', '/api/v1/user-preferences'],
  ['patch', '/api/v1/user-preferences/dashboard-widgets'],
  ['get', '/api/v1/initial-passwords'],
  ['get', '/api/v1/initial-passwords/pat@example.com'],
  ['delete', '/api/v1/initial-passwords'],
  ['get', '/api/v1/login-activity'],
  ['get', '/api/v1/login-activity/map'],
  ['get', '/api/v1/login-activity/stats'],
  ['post', '/api/v1/login-activity/sync'],
];
const OPEN_WHILE_CHANGE_REQUIRED: Array<[string, string, number]> = [
  ['post', '/api/v1/user/change-password', 400], // reaches the route: the empty body is refused there
  ['get', '/api/v1/user/password-status', 200],
];

describe('the real session check in front of the self-service routes', () => {
  it.each([...GATED, ...OPEN_WHILE_CHANGE_REQUIRED.map(([v, p]) => [v, p] as [string, string])])('%s %s: no cookie is 401 unauthorized', async (verb, path) => {
    const res = await send(verb, path);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
    expect(res.headers[HEADER]).toBeUndefined();
  });

  it.each(GATED)('%s %s: a required password change is 403 with the header', async (verb, path) => {
    const res = await send(verb, path, 'must-change');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('password_change_required');
    expect(res.headers[HEADER]).toBe('1');
  });

  it.each(OPEN_WHILE_CHANGE_REQUIRED)('%s %s: still reachable while a change is required', async (verb, path, status) => {
    const res = await send(verb, path, 'must-change');
    expect(res.status).toBe(status);
    expect(res.headers[HEADER]).toBeUndefined();
  });

  it('a signed-in person who need not change it passes, without the header', async () => {
    const res = await send('get', '/api/v1/user/password-status', 'admin');
    expect(res.status).toBe(200);
    expect(res.headers[HEADER]).toBeUndefined();
  });
});
