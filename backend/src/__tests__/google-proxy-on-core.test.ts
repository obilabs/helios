/**
 * The Google transparent proxy's own refusals answer core's error shape
 * (7c-4a): relay denied, Google not configured, impersonation outside the
 * workspace, a system group, a refused path shape, and a failure with no
 * answer from Google. Statuses are those the proxy always sent. Google's own
 * answers (success or error) still pass through as Google sent them.
 *
 * Everything outside the proxy is mocked, including the two outbound Google
 * calls; nothing reaches the network.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';
import { isAuditWrite } from './helpers/audit-writes.js';

type QueryResult = { rows: any[] };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
const checkProxyTargets = jest.fn<(...a: any[]) => Promise<any>>();

jest.unstable_mockModule('../lib/account-guard.js', () => ({ ...targetRuleAllowsAll, checkProxyTargets }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

let signedIn = true;
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, res: any, next: any) => {
    if (!signedIn) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
    req.user = {
      userId: 'user-1', email: 'admin@corp.test', role: 'admin', permissions: ['admin:full'],
      organizationId: 'org-1', isAdmin: true, isEmployee: true,
    };
    next();
  },
}));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  decodeServiceAccountKey: () => ({ client_email: 'sa@helios-test.iam.gserviceaccount.com', private_key: 'FAKE-PRIVATE-KEY' }),
}));
jest.unstable_mockModule('../services/telemetry.service.js', () => ({ telemetryService: { trackApiCall: jest.fn() } }));
const mockIsEnabled = jest.fn<(key: string) => Promise<boolean>>();
jest.unstable_mockModule('../services/feature-flags.service.js', () => ({ featureFlagsService: { isEnabled: mockIsEnabled } }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { listGoogleWorkspaceDomains: jest.fn(async () => ({ success: true, domains: [{ domainName: 'corp.test' }] })) },
}));
jest.unstable_mockModule('jsonwebtoken', () => ({ default: { sign: jest.fn(() => 'signed-jwt') } }));
const mockForward = jest.fn<(config: any) => Promise<any>>();
const mockPost = jest.fn<(url: string, body: any) => Promise<any>>();
jest.unstable_mockModule('axios', () => ({
  default: Object.assign((config: any): Promise<any> => mockForward(config), { post: mockPost }),
}));

const { default: transparentProxyRouter } = await import('../middleware/transparent-proxy.js');

function primeDb(opts: { credentials?: boolean; relay?: { relay_enabled: boolean; writes_enabled: boolean } | null; systemGroup?: boolean } = {}): void {
  mockQuery.mockImplementation(async (text: string) => {
    if (isAuditWrite(text)) return { rows: [{ id: 'audit-1' }] };
    if (text.includes('FROM gw_credentials')) {
      return { rows: opts.credentials === false ? [] : [{ service_account_key: 'encrypted', admin_email: 'admin@corp.test', domain: 'corp.test' }] };
    }
    if (text.includes('FROM relay_config')) return { rows: opts.relay ? [opts.relay] : [] };
    if (text.includes('FROM relay_rules')) return { rows: [] };
    if (text.includes('FROM groups') && text.includes('is_system')) return { rows: opts.systemGroup ? [{ '?column?': 1 }] : [] };
    return { rows: [] };
  });
}

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use(transparentProxyRouter);
  return a;
}

const GOOGLE_TEXT = 'connect ECONNREFUSED oauth2 token endpoint';

beforeEach(() => {
  jest.clearAllMocks();
  signedIn = true;
  mockIsEnabled.mockResolvedValue(false);
  checkProxyTargets.mockResolvedValue({ ok: true });
  mockPost.mockResolvedValue({ data: { access_token: 'fake-token', expires_in: 3600 } });
  mockForward.mockResolvedValue({ status: 200, data: { users: [] }, headers: {} });
  primeDb();
});

interface Case { name: string; status: number; code?: string; call: () => request.Test }
const USERS = '/api/v1/google/admin/directory/v1/users';
const VACATION = (who: string) => `/api/v1/google/gmail/v1/users/${who}/settings/vacation`;

const CASES: Case[] = [
  { name: 'no session', status: 401, code: 'unauthorized', call: () => { signedIn = false; return request(app()).get(USERS); } },
  { name: 'relay enforced, no rule allows it', status: 403, code: 'relay_denied', call: () => {
    mockIsEnabled.mockResolvedValue(true); primeDb({ relay: { relay_enabled: true, writes_enabled: false } });
    return request(app()).get(USERS);
  } },
  { name: 'Google not configured', status: 400, code: 'not_configured', call: () => { primeDb({ credentials: false }); return request(app()).get(USERS); } },
  { name: 'impersonation outside the workspace', status: 403, code: 'impersonation_refused', call: () =>
    request(app()).get(VACATION('bob@evil.example')).set('X-Impersonate-User', 'bob@evil.example') },
  { name: 'system group change', status: 409, code: 'system_group', call: () => {
    primeDb({ systemGroup: true });
    return request(app()).post(`${USERS.replace('/users', '/groups')}/fwd@corp.test/members`).send({ email: 'pat@corp.test' });
  } },
  { name: 'refused path shape', status: 400, code: 'refused_shape', call: () => request(app()).get('/api/v1/google/admin/directory/v1/users/%2e%2e/groups') },
  { name: 'target rule', status: 403, code: 'owner_only', call: () => {
    checkProxyTargets.mockResolvedValue({ ok: false, status: 403, code: 'owner_only', error: 'Only an owner can change an owner.' });
    return request(app()).patch(`${USERS}/owner@corp.test`).send({ suspended: true });
  } },
  { name: 'token exchange fails with no answer from Google', status: 500, code: 'internal_error', call: () => {
    mockPost.mockRejectedValue(new Error(GOOGLE_TEXT));
    return request(app()).get(USERS);
  } },
];

describe('Google proxy refusals: statuses (the same before and after the move)', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });

  it('a success passes through', async () => {
    const res = await request(app()).get(USERS);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ users: [] });
  });
});

describe('Google proxy refusals: core error body', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(res.body.success).toBeUndefined();
    if (c.code) expect(res.body.error.code).toBe(c.code);
  });

  it('relay denied names the reason in details', async () => {
    mockIsEnabled.mockResolvedValue(true);
    primeDb({ relay: { relay_enabled: true, writes_enabled: false } });
    const res = await request(app()).get(USERS);
    expect(res.body.error.details).toEqual({ reason: 'default-deny' });
  });

  it('a failure with no answer from Google sends fixed text, not the caught error', async () => {
    mockPost.mockRejectedValue(new Error(GOOGLE_TEXT));
    const res = await request(app()).get(USERS);
    expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
  });

  it("Google's own error passes through as Google sent it, with Google's status", async () => {
    const googleError = { error: { code: 404, message: 'Resource Not Found: userKey', status: 'NOT_FOUND' } };
    mockForward.mockRejectedValue(Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, data: googleError } }));
    const res = await request(app()).get(`${USERS}/ghost@corp.test`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(googleError);
  });
});
