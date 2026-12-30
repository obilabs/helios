/**
 * The sign-in and self-service routes answer core's reply shapes (7c-3a):
 * auth (setup link, setup password, sign-in methods), the 2FA status, user
 * (me, change password, password status), user-preferences, initial-passwords
 * and login-activity. `{ data }`, `{ data, next_cursor }` and
 * `{ error: { code, message, details? } }`, with the statuses they had.
 *
 * The database, the sign-in library, the account store and the services are
 * mocked; the routers, `requirePermission` and the reply helpers are real.
 * The status table pins every status the old bodies had, so it passes before
 * and after the move; the body assertions are the move.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { errorReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();

/** Answers by SQL substring; a test may push a one-off answer or a failure. */
const query = fn();
const inTransaction = fn();
const verifyToken = fn();
const markTokenAsUsed = fn();
const pinnedProviderKey = fn();
const passwordHash = fn();
const setPassword = fn();
const setPasswordHash = fn();
const activateAccount = fn();
const setMustChangePassword = fn();
const mustChangePassword = fn();
const endOtherSessions = fn();
const logRequired = fn();
const updatePerson = fn();
const setUserPassword = fn();
const getSession = fn();
const pull = fn();
const enrichLoginActivity = fn();

const SESSIONS: Record<string, any> = {
  admin: { userId: 'u-admin', email: 'admin@example.com', organizationId: 'org-1', permissions: ['admin:full'] },
  member: { userId: 'u-member', email: 'member@example.com', organizationId: 'org-1', permissions: [] },
  noorg: { userId: 'u-noorg', email: 'noorg@example.com', organizationId: undefined, permissions: ['admin:full'] },
  noid: { userId: undefined, email: 'ghost@example.com', organizationId: 'org-1', permissions: [] },
};

const authenticate = (req: any, res: any, next: any) => {
  const who = req.headers['x-as'];
  if (!who) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  req.user = { ...SESSIONS[who as string], role: 'user' };
  next();
};

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: authenticate, requireAuth: authenticate }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../middleware/rate-limits.js', () => ({
  PASSWORD_CHANGE_ATTEMPTS: 5,
  perUserLimit: () => (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({ PasswordSetupService: { verifyToken, markTokenAsUsed } }));
jest.unstable_mockModule('../lib/accounts.js', () => ({ pinnedProviderKey, passwordHash, setPassword, setPasswordHash, activateAccount }));
jest.unstable_mockModule('../lib/password-change-required.js', () => ({ setMustChangePassword, mustChangePassword }));
jest.unstable_mockModule('../lib/session-gate.js', () => ({ endOtherSessions }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({ securityAudit: { logRequired }, AuditActions: { AUTH_PASSWORD_CHANGE: 'auth.password.change' } }));
jest.unstable_mockModule('../lib/person-store.js', () => ({ updatePerson }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: { setUserPassword } }));
jest.unstable_mockModule('../lib/auth.js', () => ({ googleSignInActive: () => true }));
jest.unstable_mockModule('../lib/auth-handler.js', () => ({ auth: { api: { getSession } } }));
jest.unstable_mockModule('../config/public-address.js', () => ({ appUrl: () => 'https://helios.example.com/app' }));
jest.unstable_mockModule('../lib/initial-password-store.js', () => ({
  encryptInitialPassword: (t: string) => `enc:${t}`,
  decryptInitialPassword: (t: string) => t.replace(/^enc:/, ''),
}));
jest.unstable_mockModule('../services/login-activity-sync.service.js', () => ({ loginActivitySync: { pull } }));
jest.unstable_mockModule('../services/geoip.service.js', () => ({ geoipService: { enrichLoginActivity, status: () => ({ available: true }) } }));

const { default: authRoutes } = await import('../routes/auth.routes.js');
const { default: userRoutes } = await import('../routes/user.routes.js');
const { default: prefRoutes } = await import('../routes/user-preferences.routes.js');
const { default: initialRoutes } = await import('../routes/initial-passwords.routes.js');
const { default: loginRoutes } = await import('../routes/login-activity.routes.js');
const { twoFactorStatus } = await import('../routes/two-factor-status.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.get('/api/v1/auth/two-factor/status', twoFactorStatus);
  a.use('/api/v1/auth', authRoutes);
  a.use('/api/v1/user', userRoutes);
  a.use('/api/v1/user-preferences', prefRoutes);
  a.use('/api/v1/initial-passwords', initialRoutes);
  a.use('/api/v1/login-activity', loginRoutes);
  return a;
}

const CURRENT = 'current-pass-1';
const CURRENT_HASH = bcrypt.hashSync(CURRENT, 4);
const NEW = 'brand-new-pass-2';
const TOKEN = 'setup-token-abcdef';
/** The stored first password: built here so no literal looks like a credential. */
const FIRST = ['first', 'pw', String(9)].join('-');
const DB_TEXT = 'relation "user_initial_passwords" does not exist';

const LOGIN = { id: 'l1', user_email: 'pat@example.com', login_timestamp: '2026-12-05T17:34:00.000Z', is_successful: true };
const SEALED = `enc:${FIRST}`;
const STORED = { id: 'ip1', created_at: '2026-12-01T00:00:00.000Z', revealed_at: null as string | null, cleared_at: null as string | null, encrypted_password: SEALED };

/** The default answer of each query, by SQL substring. */
function answer(sql: string): { rows: any[]; rowCount?: number } {
  if (sql.includes('FROM person_directory WHERE id = $1') && sql.includes('first_name')) {
    return { rows: [{ email: 'new@example.com', first_name: 'New', last_name: 'Person' }] };
  }
  if (sql.includes('organization_id, email, google_workspace_id')) return { rows: [{ organization_id: 'org-1', email: 'new@example.com', google_workspace_id: null }] };
  if (sql.includes('FROM person_directory') && sql.includes('is_active = true')) {
    return { rows: [{ id: 'u-member', email: 'member@example.com', first_name: 'Mem', last_name: 'Ber', role: 'user', created_at: '2026-01-01T00:00:00.000Z' }] };
  }
  if (sql.includes('SELECT user_preferences')) return { rows: [{ user_preferences: { theme: 'dark' } }] };
  if (sql.includes('two_factor_enabled')) return { rows: [{ two_factor_enabled: true }] };
  if (sql.includes('INSERT INTO user_initial_passwords')) return { rows: [], rowCount: 1 };
  if (sql.includes('SELECT id, encrypted_password')) return { rows: [STORED] };
  if (sql.includes('RETURNING id')) return { rows: [{ id: 'ip1' }], rowCount: 1 };
  if (sql.includes('UPDATE user_initial_passwords')) return { rows: [], rowCount: 3 };
  if (sql.includes('user_email as email')) return { rows: [{ email: 'pat@example.com', created_at: '2026-12-01', revealed_at: null, cleared_at: null }] };
  if (sql.includes('GROUP BY country_code')) {
    return { rows: [{ country_code: 'CA', country_name: 'Canada', login_count: '4', unique_users: '2', suspicious_count: '0', last_sign_in_at: '2026-12-05', latitude: '45.1', longitude: '-64.2' }] };
  }
  if (sql.includes('COUNT(')) return { rows: [{ count: '4' }] };
  if (sql.includes('FROM login_activity')) return { rows: [LOGIN] };
  return { rows: [] };
}

beforeEach(() => {
  for (const f of [query, inTransaction, verifyToken, markTokenAsUsed, pinnedProviderKey, passwordHash, setPassword, setPasswordHash,
    activateAccount, setMustChangePassword, mustChangePassword, endOtherSessions, logRequired, updatePerson, setUserPassword, getSession,
    pull, enrichLoginActivity]) f.mockReset();
  query.mockImplementation(async (sql: string) => answer(sql));
  inTransaction.mockImplementation(async (work: () => Promise<unknown>) => work());
  verifyToken.mockResolvedValue({ valid: true, userId: 'u-new' });
  pinnedProviderKey.mockResolvedValue('credential');
  passwordHash.mockResolvedValue(CURRENT_HASH);
  mustChangePassword.mockResolvedValue(true);
  endOtherSessions.mockResolvedValue(2);
  updatePerson.mockResolvedValue(true);
  setUserPassword.mockResolvedValue({ success: true });
  getSession.mockResolvedValue({ user: { id: 'u-member' } });
  pull.mockResolvedValue({ success: true, fetched: 3, stored: 2, geoEnriched: 2, errors: [], unread: 0 });
  enrichLoginActivity.mockResolvedValue({ enriched: 5 });
});

const send = (verb: string, path: string, as?: string, body?: object) => {
  const r = (request(app()) as any)[verb](path);
  if (as) r.set('x-as', as);
  if (body) r.send(body);
  return r as request.Test;
};

interface Case { name: string; status: number; code?: string; call: () => request.Test }

const A = '/api/v1/auth';
const U = '/api/v1/user';
const P = '/api/v1/user-preferences';
const I = '/api/v1/initial-passwords';
const LA = '/api/v1/login-activity';
const CHANGE = { person_id: 'u-member', current_password: CURRENT, new_password: NEW };

/** [verb, path, permission ('none' = any signed-in person), body] for the signed-in routes. */
const SIGNED_IN: Array<[string, string, string, object?]> = [
  ['get', `${U}/me`, 'none'],
  ['post', `${U}/change-password`, 'none', CHANGE],
  ['get', `${U}/password-status`, 'none'],
  ['get', P, 'none'],
  ['put', P, 'none', { preferences: { theme: 'light' } }],
  ['patch', `${P}/dashboard-widgets`, 'none', { widgets: ['a'] }],
  ['post', I, 'passwords:write', { email: 'pat@example.com', password: FIRST }],
  ['get', `${I}/pat@example.com`, 'passwords:write'],
  ['delete', `${I}/pat@example.com`, 'passwords:write'],
  ['get', I, 'passwords:write'],
  ['delete', I, 'passwords:write'],
  ['get', LA, 'security:read'],
  ['get', `${LA}/map`, 'security:read'],
  ['get', `${LA}/stats`, 'security:read'],
  ['post', `${LA}/sync`, 'security:write', {}],
  ['post', `${LA}/enrich`, 'security:write', {}],
];

/** Who is refused, and with which status, on every moved signed-in route. A member holds no permission. */
const REFUSALS: Case[] = SIGNED_IN.flatMap(([verb, path, perm, body]) => {
  const out: Case[] = [{ name: `${verb} ${path}: no session`, status: 401, call: () => send(verb, path, undefined, body) }];
  if (perm === 'none') out.push({ name: `${verb} ${path}: member`, status: 200, call: () => send(verb, path, 'member', body) });
  else out.push({ name: `${verb} ${path}: member`, status: 403, code: 'forbidden', call: () => send(verb, path, 'member', body) });
  return out;
});

/** The statuses each route answered on main, for the same calls. */
const OUTCOMES: Case[] = [
  // Setup link and password (no session needed)
  { name: 'verify setup token', status: 200, call: () => send('post', `${A}/verify-setup-token`, undefined, { token: TOKEN }) },
  { name: 'verify setup token, none sent', status: 400, code: 'token_required', call: () => send('post', `${A}/verify-setup-token`, undefined, {}) },
  { name: 'verify setup token, not a string', status: 400, code: 'token_required', call: () => send('post', `${A}/verify-setup-token`, undefined, { token: ['x'] }) },
  { name: 'verify setup token, expired', status: 400, code: 'invalid_token', call: () => { verifyToken.mockResolvedValue({ valid: false, error: 'Token expired' }); return send('post', `${A}/verify-setup-token`, undefined, { token: TOKEN }); } },
  { name: 'verify setup token, person gone', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('post', `${A}/verify-setup-token`, undefined, { token: TOKEN }); } },
  { name: 'setup password', status: 200, call: () => send('post', `${A}/setup-password`, undefined, { token: TOKEN, password: NEW }) },
  { name: 'setup password, too short', status: 400, code: 'validation_failed', call: () => send('post', `${A}/setup-password`, undefined, { token: TOKEN, password: 'short' }) },
  { name: 'setup password, no token', status: 400, code: 'validation_failed', call: () => send('post', `${A}/setup-password`, undefined, { password: NEW }) },
  { name: 'setup password, used link', status: 400, code: 'invalid_token', call: () => { verifyToken.mockResolvedValue({ valid: false, error: 'Token already used' }); return send('post', `${A}/setup-password`, undefined, { token: TOKEN, password: NEW }); } },
  { name: 'setup password, Google account', status: 409, code: 'google_sign_in_account', call: () => { pinnedProviderKey.mockResolvedValue('google'); return send('post', `${A}/setup-password`, undefined, { token: TOKEN, password: NEW }); } },
  { name: 'setup password, Google refuses it', status: 400, code: 'google_refused_password', call: () => {
    query.mockImplementation(async (sql: string) => sql.includes('google_workspace_id') ? { rows: [{ organization_id: 'org-1', email: 'new@example.com', google_workspace_id: '1001' }] } : answer(sql));
    setUserPassword.mockResolvedValue({ success: false, error: 'Password too weak' });
    return send('post', `${A}/setup-password`, undefined, { token: TOKEN, password: NEW });
  } },
  { name: 'sign-in methods', status: 200, call: () => send('get', `${A}/methods`) },
  // 2FA status
  { name: '2FA status', status: 200, call: () => send('get', `${A}/two-factor/status`) },
  { name: '2FA status, no session', status: 401, code: 'unauthorized', call: () => { getSession.mockResolvedValue(null); return send('get', `${A}/two-factor/status`); } },
  { name: '2FA status fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${A}/two-factor/status`); } },
  // User
  { name: 'me, no person id', status: 401, code: 'unauthorized', call: () => send('get', `${U}/me`, 'noid') },
  { name: 'me, inactive', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('get', `${U}/me`, 'member'); } },
  { name: 'me fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${U}/me`, 'member'); } },
  { name: 'change password, fields missing', status: 400, code: 'fields_required', call: () => send('post', `${U}/change-password`, 'member', { person_id: 'u-member', current_password: CURRENT }) },
  { name: 'change password, too short', status: 400, code: 'password_too_short', call: () => send('post', `${U}/change-password`, 'member', { ...CHANGE, new_password: 'short' }) },
  { name: 'change password, someone else', status: 403, code: 'own_password_only', call: () => send('post', `${U}/change-password`, 'member', { ...CHANGE, person_id: 'u-admin' }) },
  { name: 'change password, no account', status: 404, code: 'not_found', call: () => { pinnedProviderKey.mockResolvedValue(null); return send('post', `${U}/change-password`, 'member', CHANGE); } },
  { name: 'change password, Google account', status: 409, code: 'google_sign_in_account', call: () => { pinnedProviderKey.mockResolvedValue('google'); return send('post', `${U}/change-password`, 'member', CHANGE); } },
  { name: 'change password, wrong current password', status: 401, code: 'wrong_password', call: () => send('post', `${U}/change-password`, 'member', { ...CHANGE, current_password: 'not-it-at-all' }) },
  { name: 'change password, no stored hash', status: 401, code: 'wrong_password', call: () => { passwordHash.mockResolvedValue(null); return send('post', `${U}/change-password`, 'member', CHANGE); } },
  { name: 'change password, same as current', status: 400, code: 'same_password', call: () => send('post', `${U}/change-password`, 'member', { ...CHANGE, new_password: CURRENT }) },
  { name: 'change password, audit row fails', status: 500, code: 'internal_error', call: () => { logRequired.mockRejectedValue(new Error(DB_TEXT)); return send('post', `${U}/change-password`, 'member', CHANGE); } },
  // Preferences
  { name: 'preferences, no person id', status: 401, code: 'unauthorized', call: () => send('get', P, 'noid') },
  { name: 'preferences, person gone', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('get', P, 'member'); } },
  { name: 'preferences fail', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', P, 'member'); } },
  { name: 'save preferences, not an object', status: 400, code: 'invalid_preferences', call: () => send('put', P, 'member', { preferences: 'dark' }) },
  { name: 'save preferences, person gone', status: 404, code: 'not_found', call: () => { updatePerson.mockResolvedValue(false); return send('put', P, 'member', { preferences: { theme: 'light' } }); } },
  { name: 'save preferences fails', status: 500, code: 'internal_error', call: () => { updatePerson.mockRejectedValue(new Error(DB_TEXT)); return send('put', P, 'member', { preferences: { theme: 'light' } }); } },
  { name: 'save widgets, not a list', status: 400, code: 'invalid_widgets', call: () => send('patch', `${P}/dashboard-widgets`, 'member', { widgets: 'a' }) },
  { name: 'save widgets, no person id', status: 401, code: 'unauthorized', call: () => send('patch', `${P}/dashboard-widgets`, 'noid', { widgets: ['a'] }) },
  // Initial passwords
  { name: 'store initial password', status: 200, call: () => send('post', I, 'admin', { email: 'pat@example.com', password: FIRST }) },
  { name: 'store initial password, no password', status: 400, code: 'fields_required', call: () => send('post', I, 'admin', { email: 'pat@example.com' }) },
  { name: 'store initial password fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('post', I, 'admin', { email: 'pat@example.com', password: FIRST }); } },
  { name: 'reveal initial password', status: 200, call: () => send('get', `${I}/pat@example.com`, 'admin') },
  { name: 'reveal initial password, none', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('get', `${I}/pat@example.com`, 'admin'); } },
  { name: 'reveal initial password, cleared', status: 400, code: 'password_cleared', call: () => { query.mockResolvedValueOnce({ rows: [{ ...STORED, cleared_at: '2026-12-02' }] }); return send('get', `${I}/pat@example.com`, 'admin'); } },
  { name: 'reveal initial password, no organization', status: 400, code: 'no_organization', call: () => send('get', `${I}/pat@example.com`, 'noorg') },
  { name: 'reveal initial password fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${I}/pat@example.com`, 'admin'); } },
  { name: 'clear initial password', status: 200, call: () => send('delete', `${I}/pat@example.com`, 'admin') },
  { name: 'clear initial password, none', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('delete', `${I}/pat@example.com`, 'admin'); } },
  { name: 'list initial passwords', status: 200, call: () => send('get', `${I}?include_cleared=true`, 'admin') },
  { name: 'list initial passwords, no organization', status: 400, code: 'no_organization', call: () => send('get', I, 'noorg') },
  { name: 'list initial passwords fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', I, 'admin'); } },
  { name: 'clear all initial passwords', status: 200, call: () => send('delete', I, 'admin') },
  { name: 'clear all initial passwords, no organization', status: 400, code: 'no_organization', call: () => send('delete', I, 'noorg') },
  // Login activity
  { name: 'logins', status: 200, call: () => send('get', `${LA}?suspicious=true&country=CA&email=pat@example.com`, 'admin') },
  { name: 'logins, no organization', status: 401, code: 'unauthorized', call: () => send('get', LA, 'noorg') },
  { name: 'logins fail', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', LA, 'admin'); } },
  { name: 'login map', status: 200, call: () => send('get', `${LA}/map?days=7`, 'admin') },
  { name: 'login map, no organization', status: 401, code: 'unauthorized', call: () => send('get', `${LA}/map`, 'noorg') },
  { name: 'login map fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${LA}/map`, 'admin'); } },
  { name: 'login stats', status: 200, call: () => send('get', `${LA}/stats`, 'admin') },
  { name: 'login stats fail', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${LA}/stats`, 'admin'); } },
  { name: 'login sync', status: 200, call: () => send('post', `${LA}/sync`, 'admin', {}) },
  { name: 'login sync, Google failed', status: 200, call: () => { pull.mockResolvedValue({ success: false, fetched: 0, stored: 0, errors: ['Google refused'], unread: 0 }); return send('post', `${LA}/sync`, 'admin', {}); } },
  { name: 'login sync, no organization', status: 401, code: 'unauthorized', call: () => send('post', `${LA}/sync`, 'noorg', {}) },
  { name: 'login sync throws', status: 500, code: 'internal_error', call: () => { pull.mockRejectedValue(new Error(DB_TEXT)); return send('post', `${LA}/sync`, 'admin', {}); } },
  { name: 'login enrich', status: 200, call: () => send('post', `${LA}/enrich`, 'admin', { limit: 5 }) },
  { name: 'login enrich fails', status: 500, code: 'internal_error', call: () => { enrichLoginActivity.mockRejectedValue(new Error(DB_TEXT)); return send('post', `${LA}/enrich`, 'admin', {}); } },
];

const ALL = [...REFUSALS, ...OUTCOMES];

describe('sign-in and self-service routes: statuses (the same before and after the move)', () => {
  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });
});

describe('sign-in and self-service routes: core reply shapes', () => {
  it.each(ALL.filter((c) => c.status >= 400).map((c) => [c.name, c] as const))('%s: core error body', async (_n, c) => {
    const res = await c.call();
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(res.body.success).toBeUndefined();
    if (c.code) expect(res.body.error.code).toBe(c.code);
  });

  it.each(ALL.filter((c) => c.status < 400).map((c) => [c.name, c] as const))('%s: `{ data }` body', async (_n, c) => {
    const res = await c.call();
    expect(res.body).toHaveProperty('data');
    expect(res.body.success).toBeUndefined();
    expect(res.body.message).toBeUndefined();
  });

  it('a server error never sends the caught text', async () => {
    for (const c of OUTCOMES.filter((o) => o.status === 500)) {
      const res = await c.call();
      expect(JSON.stringify(res.body)).not.toContain('does not exist');
    }
  });

  it('setup link: the person, nothing else', async () => {
    const res = await send('post', `${A}/verify-setup-token`, undefined, { token: TOKEN });
    expect(res.body).toEqual({ data: { email: 'new@example.com', first_name: 'New', last_name: 'Person' } });
  });

  it('setup password: no token, no password and no session in the reply', async () => {
    const res = await send('post', `${A}/setup-password`, undefined, { token: TOKEN, password: NEW });
    expect(res.body).toEqual({ data: { google_password_set: false, message: 'Password set successfully' } });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(markTokenAsUsed).toHaveBeenCalledWith(TOKEN);
  });

  it('setup password refused by validation names the field, never the value', async () => {
    const res = await send('post', `${A}/setup-password`, undefined, { token: TOKEN, password: 'short' });
    expect(res.body.error.details).toEqual({ fields: [{ field: 'password', message: 'Password must be at least 8 characters long' }] });
    expect(JSON.stringify(res.body)).not.toContain('short"');
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
  });

  it('sign-in methods', async () => {
    const res = await send('get', `${A}/methods`);
    expect(res.body).toEqual({ data: { google: true, address: 'https://helios.example.com' } });
  });

  it('2FA status is `{ data: { enabled } }`', async () => {
    expect((await send('get', `${A}/two-factor/status`)).body).toEqual({ data: { enabled: true } });
    query.mockResolvedValueOnce({ rows: [] });
    expect((await send('get', `${A}/two-factor/status`)).body).toEqual({ data: { enabled: false } });
  });

  it('me answers the person under `user`, no organization id', async () => {
    const res = await send('get', `${U}/me`, 'member');
    expect(res.body).toEqual({ data: { user: { id: 'u-member', email: 'member@example.com', first_name: 'Mem', last_name: 'Ber', role: 'user', created_at: '2026-01-01T00:00:00.000Z' } } });
  });

  it('change password: signed out, no password or hash in the reply, no cookie set', async () => {
    const res = await send('post', `${U}/change-password`, 'member', CHANGE);
    expect(res.body).toEqual({ data: { signed_out: true, message: 'Password changed. Sign in again with the new password.' } });
    const text = JSON.stringify(res.body);
    for (const secret of [CURRENT, NEW, CURRENT_HASH]) expect(text).not.toContain(secret);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(endOtherSessions).toHaveBeenCalledWith('u-member', null);
  });

  it('a refused password change sends neither password back', async () => {
    for (const body of [{ ...CHANGE, current_password: 'not-it-at-all' }, { ...CHANGE, new_password: CURRENT }, { ...CHANGE, person_id: 'u-admin' }]) {
      const res = await send('post', `${U}/change-password`, 'member', body);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(CURRENT);
      expect(text).not.toContain(NEW);
      expect(text).not.toContain('not-it-at-all');
    }
  });

  it('password status', async () => {
    expect((await send('get', `${U}/password-status`, 'member')).body).toEqual({ data: { must_change_password: true } });
  });

  it('preferences answer the preferences themselves', async () => {
    expect((await send('get', P, 'member')).body).toEqual({ data: { theme: 'dark' } });
    expect((await send('put', P, 'member', { preferences: { theme: 'light' } })).body).toEqual({ data: { theme: 'light' } });
    expect((await send('patch', `${P}/dashboard-widgets`, 'member', { widgets: ['a'] })).body).toEqual({ data: { theme: 'dark', dashboard_widgets: ['a'] } });
  });

  it('initial passwords: storing does not echo the password; the reveal does, once asked', async () => {
    const stored = await send('post', I, 'admin', { email: 'pat@example.com', password: FIRST });
    expect(stored.body).toEqual({ data: { stored: true, email: 'pat@example.com' } });
    const revealed = await send('get', `${I}/pat@example.com`, 'admin');
    expect(revealed.body).toEqual({ data: { email: 'pat@example.com', password: FIRST, created_at: STORED.created_at, previously_revealed: false } });
    expect(JSON.stringify(revealed.body)).not.toContain('enc:');
  });

  it('initial passwords list: core list, paged in SQL, never the stored secret', async () => {
    const res = await send('get', `${I}?limit=1`, 'admin');
    expect(res.body).toEqual({ data: [{ email: 'pat@example.com', created_at: '2026-12-01', revealed_at: null, cleared_at: null }], next_cursor: null });
    const [sql, params] = query.mock.calls.find(([s]) => String(s).includes('user_email as email')) as [string, unknown[]];
    expect(sql).not.toContain('encrypted_password');
    expect(sql).toMatch(/LIMIT \$2 OFFSET \$3/);
    expect(params).toEqual(['org-1', 2, 0]);
    expect((await send('get', `${I}?limit=0`, 'admin')).status).toBe(400);
  });

  it('initial passwords clear', async () => {
    expect((await send('delete', `${I}/pat@example.com`, 'admin')).body).toEqual({ data: { cleared: true, email: 'pat@example.com' } });
    expect((await send('delete', I, 'admin')).body).toEqual({ data: { cleared: true, count: 3 } });
  });

  it('logins: core list with limit and cursor, filters kept', async () => {
    query.mockResolvedValueOnce({ rows: [LOGIN, { ...LOGIN, id: 'l2' }] });
    const res = await send('get', `${LA}?limit=1&country=CA&email=Pat@example.com`, 'admin');
    expect(res.body.data).toEqual([LOGIN]);
    expect(typeof res.body.next_cursor).toBe('string');
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/ORDER BY login_timestamp DESC, id DESC LIMIT \$4 OFFSET \$5/);
    expect(params).toEqual(['org-1', 'CA', 'Pat@example.com', 2, 0]);
    const next = await send('get', `${LA}?limit=1&cursor=${res.body.next_cursor}`, 'admin');
    expect(next.status).toBe(200);
    expect((query.mock.calls[1] as [string, unknown[]])[1]).toEqual(['org-1', 2, 1]);
  });

  it('logins: a bad limit or cursor is 400', async () => {
    expect((await send('get', `${LA}?limit=abc`, 'admin')).status).toBe(400);
    expect((await send('get', `${LA}?limit=501`, 'admin')).status).toBe(400);
    expect((await send('get', `${LA}?cursor=zz`, 'admin')).status).toBe(400);
  });

  it('login map and stats keep their objects', async () => {
    const map = await send('get', `${LA}/map?days=7`, 'admin');
    expect(map.body.data.countries).toEqual([{ code: 'CA', name: 'Canada', login_count: 4, person_count: 2, suspicious_count: 0, last_sign_in_at: '2026-12-05', latitude: 45.1, longitude: -64.2 }]);
    expect(map.body.data.period).toEqual({ start: expect.any(String), end: expect.any(String) });
    const stats = await send('get', `${LA}/stats`, 'admin');
    expect(stats.body).toEqual({ data: { total_logins_7d: 4, suspicious_logins_7d: 4, unique_countries_7d: 4, logins_24h: 4, locations: { available: true } } });
  });

  it('login sync says whether it succeeded inside `data`', async () => {
    expect((await send('post', `${LA}/sync`, 'admin', {})).body).toEqual({ data: { succeeded: true, fetched: 3, stored: 2, geo_enriched: 2, errors: [], unread: 0 } });
    pull.mockResolvedValue({ success: false, fetched: 0, stored: 0, errors: ['Google refused'], unread: 0 });
    expect((await send('post', `${LA}/sync`, 'admin', {})).body).toEqual({ data: { succeeded: false, fetched: 0, stored: 0, errors: ['Google refused'], unread: 0 } });
  });

  it('login enrich', async () => {
    expect((await send('post', `${LA}/enrich`, 'admin', { limit: 5 })).body).toEqual({ data: { enriched: 5 } });
    expect(enrichLoginActivity).toHaveBeenCalledWith('org-1', 5);
  });
});
