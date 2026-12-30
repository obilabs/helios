/**
 * Block, delegate check and data transfer act in Google through the Google
 * proxy in this process, as the administrator who asked, with their session.
 * Nothing goes over HTTP and nothing carries an Authorization header; and a
 * block says so when a Google step fails.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import express, { Express, Request, Response, NextFunction } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';
import { mailboxesAt } from './helpers/mailbox-account.js';

const ORG_ID = 'org-1';
type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/mailbox-account.js', () => mailboxesAt('leaver@example.com'));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

/** Signed in only by the session cookie, as the real middleware. */
function fromCookie(req: Request, res: Response, next: NextFunction) {
  if (!String(req.headers.cookie ?? '').includes('session=admin')) {
    return res.status(401).json({ success: false, error: 'No session' });
  }
  req.user = { userId: 'admin-1', email: 'admin@example.com', role: 'admin', permissions: ['admin:full'], organizationId: ORG_ID } as any;
  next();
}
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: fromCookie,
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));
const gws = {
  readAccount: jest.fn<any>(async (_org: string, id: string) => ({
    ok: true, account: { id, primaryEmail: 'leaver@example.com' }, addresses: ['leaver@example.com'], displayName: 'Lee Ver',
  })),
  getUserGroups: jest.fn<any>(async () => ({ success: true, data: [] as any[] })),
  removeUserFromGroup: jest.fn<any>(async () => ({ success: true })),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws, GoogleWorkspaceService: class {} }));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({ PasswordSetupService: { sendPasswordSetupEmail: jest.fn() } }));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({ syncScheduler: { manualSync: jest.fn() } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit'), logRequired: jest.fn(async () => 'audit') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');

const LEAVER = { id: 'u-1', email: 'leaver@example.com', role: 'user', status: 'active', google_workspace_id: '113344', first_name: 'Lee', last_name: 'Ver' };
const SUCCESSOR = 'successor@example.com';

interface GoogleCallSeen { method: string; path: string; body: unknown; authorization?: string }
let googleCalls: GoogleCallSeen[];
/** Status the stand-in Google proxy answers for a path ending, by method. */
let failing: Array<{ method: string; endsWith: string; status: number }>;

const realFetch = global.fetch;
let fetchMock: jest.Mock<(...args: any[]) => Promise<any>>;

function app(): Express {
  const a = express();
  a.use(express.json());
  // Stand-in for the Google proxy: same sign-in requirement, records what it is asked.
  a.all('/api/v1/google/*', fromCookie, (req, res) => {
    const path = req.path.replace(/^\/api\/v1\/google\//, '');
    googleCalls.push({ method: req.method, path, body: req.body, authorization: req.headers.authorization });
    const fail = failing.find((f) => f.method === req.method && path.endsWith(f.endsWith));
    if (fail) return res.status(fail.status).json({ error: 'refused' });
    if (req.method === 'GET' && path.endsWith('/asps')) return res.json({ items: [{ codeId: 7 }] });
    if (req.method === 'GET' && path.endsWith('/tokens')) return res.json({ items: [{ clientId: 'c-1' }] });
    if (req.method === 'GET' && path.startsWith('admin/directory/v1/users/')) return res.json({ primaryEmail: SUCCESSOR, name: { fullName: 'Sue' }, suspended: false });
    if (path.endsWith('datatransfer/v1/transfers')) return res.json({ id: 'T-1' });
    if (path.endsWith('admin/directory/v1/groups')) return res.json({ id: 'grp-1' });
    res.json({ ok: true });
  });
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

const called = (method: string, endsWith: string) => googleCalls.some((c) => c.method === method && c.path.endsWith(endsWith));

beforeEach(() => {
  jest.clearAllMocks();
  googleCalls = [];
  failing = [];
  // Any HTTP call out of the process is a failure of this test.
  fetchMock = jest.fn<(...args: any[]) => Promise<any>>().mockRejectedValue(new Error('no network in this test'));
  global.fetch = fetchMock as unknown as typeof fetch;
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('SELECT * FROM person_directory WHERE id = $1')) return { rows: [LEAVER] };
    if (text.includes('SELECT id, email, google_workspace_id FROM person_directory')) {
      return { rows: [{ id: 'u-2', email: SUCCESSOR, google_workspace_id: '556677' }] };
    }
    if (text.includes('SELECT email FROM person_directory')) return { rows: [{ email: SUCCESSOR }] };
    if (text.includes('helios_upsert_external_group')) return { rows: [{ id: 'forward-group' }] };
    return { rows: [], rowCount: 0 };
  });
});

afterEach(() => {
  global.fetch = realFetch;
});

describe('POST /organization/users/:id/block', () => {
  const block = (body: object = {}) =>
    request(app()).post('/api/v1/organization/users/u-1/block').set('Cookie', 'session=admin').send({ reason: 'test', ...body });

  it('runs every Google step, as the administrator, in this process', async () => {
    const res = await block({
      delegate_to: SUCCESSOR,
      email_forwarding: { enabled: true, forward_to: [SUCCESSOR] },
      data_transfer: { enabled: true, transfer_to: SUCCESSOR, items: ['drive'] },
    });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['data']);
    expect(called('PATCH', 'users/113344')).toBe(true);
    expect(called('POST', 'users/113344/signOut')).toBe(true);
    expect(called('DELETE', 'asps/7')).toBe(true);
    expect(called('DELETE', 'tokens/c-1')).toBe(true);
    expect(called('POST', 'settings/delegates')).toBe(true);
    expect(called('POST', 'admin/directory/v1/groups')).toBe(true);
    expect(called('POST', 'groups/leaver%40example.com/members')).toBe(true);
    expect(googleCalls.find((c) => c.path.endsWith('datatransfer/v1/transfers'))?.body)
      .toMatchObject({ oldOwnerUserId: '113344', newOwnerUserId: '556677' });
    expect(res.body.data).toMatchObject({
      password_reset: true, sessions_signed_out: true, asps_revoked: 1, tokens_revoked: 1,
      delegation_enabled: true, email_forwarding_enabled: true, data_transfer_initiated: true,
    });
    expect(googleCalls.every((c) => c.authorization === undefined)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['PATCH', 'users/113344', 'password_reset'],
    ['POST', '/signOut', 'sessions_signed_out'],
    ['GET', '/asps', 'asps_revoked'],
    ['DELETE', 'tokens/c-1', 'tokens_revoked'],
  ])('reports a failure when Google refuses %s %s', async (method, endsWith, stepName) => {
    failing = [{ method, endsWith, status: 403 }];
    const res = await block();
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('upstream_error');
    expect(res.body.error.details.failed_steps).toContain(stepName);
  });

  it('reports a failure when a requested transfer is refused', async () => {
    failing = [{ method: 'POST', endsWith: 'datatransfer/v1/transfers', status: 400 }];
    const res = await block({ data_transfer: { enabled: true, transfer_to: SUCCESSOR, items: ['drive'] } });
    expect(res.status).toBe(502);
    expect(res.body.error.details.failed_steps).toEqual(['data_transfer_initiated']);
  });

  it('removes the user from every group the list returns', async () => {
    gws.getUserGroups.mockResolvedValueOnce({ success: true, data: [{ id: 'grp-a', email: 'a@example.com' }, { id: 'grp-b', email: 'b@example.com' }] });
    const res = await block();
    expect(res.status).toBe(200);
    expect(gws.removeUserFromGroup.mock.calls.map((c: any[]) => c[2])).toEqual(['grp-a', 'grp-b']);
    expect(res.body.data.groups_removed).toBe(2);
  });

  it('a group list that could not be read is a failed step, not "no groups"', async () => {
    gws.getUserGroups.mockResolvedValueOnce({ success: false, error: 'page 2 failed' });
    const res = await block();
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('upstream_error');
    expect(res.body.error.details.failed_steps).toEqual(['groups_removed']);
    expect(gws.removeUserFromGroup).not.toHaveBeenCalled();
  });

  it('a group the user could not be removed from fails the step and is named', async () => {
    gws.getUserGroups.mockResolvedValueOnce({ success: true, data: [{ id: 'grp-a', email: 'a@example.com' }, { id: 'grp-b', email: 'b@example.com' }] });
    gws.removeUserFromGroup
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false, error: 'Not Authorized' });
    const res = await block();
    expect(res.status).toBe(502);
    expect(res.body.error.details.failed_steps).toEqual(['groups_removed']);
    expect(res.body.error.details.result.groups_removed).toBe(1);
    expect(res.body.error.details.result.groups_not_removed).toEqual(['b@example.com']);
  });

  it('still blocks the account in Helios when Google fails', async () => {
    failing = [{ method: 'POST', endsWith: '/signOut', status: 500 }];
    await block();
    // A block is a suspension of the Helios account, with the reason kept on it.
    const suspend = mockQuery.mock.calls.find(([text]) => String(text).includes('helios_suspend_account'));
    expect(suspend?.[1]).toEqual(['u-1', 'blocked', 'test', 'admin-1']);
    expect(mockQuery.mock.calls.some(([text]) => String(text).includes('core_end_sessions'))).toBe(true);
  });
});

describe('GET /organization/users/validate-delegate', () => {
  it('looks the delegate up in Google in this process', async () => {
    const res = await request(app())
      .get(`/api/v1/organization/users/validate-delegate?email=${encodeURIComponent(SUCCESSOR)}`)
      .set('Cookie', 'session=admin');
    expect(res.status).toBe(200);
    expect(res.body.data.errors).toEqual([]);
    expect(called('GET', 'users/successor%40example.com')).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not call a refused lookup "not found"', async () => {
    failing = [{ method: 'GET', endsWith: 'users/successor%40example.com', status: 403 }];
    const res = await request(app())
      .get(`/api/v1/organization/users/validate-delegate?email=${encodeURIComponent(SUCCESSOR)}`)
      .set('Cookie', 'session=admin');
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('upstream_error');
  });
});

describe('POST /organization/users/:id/transfer', () => {
  it('starts the transfer in Google in this process', async () => {
    const res = await request(app())
      .post('/api/v1/organization/users/u-1/transfer')
      .set('Cookie', 'session=admin')
      .send({ to_person_id: SUCCESSOR, applications: ['drive'] });
    expect(res.status).toBe(200);
    expect(called('POST', 'datatransfer/v1/transfers')).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
