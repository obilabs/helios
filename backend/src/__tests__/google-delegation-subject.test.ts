/**
 * Who Helios acts as in Google Workspace, on the routes that build their own
 * token (outside the Google proxy). The subject is the admin saved with the
 * organization's service account; an address named in the request is used
 * only when it is in one of this workspace's verified domains.
 *
 * The real google-workspace router and service run. The database, the session
 * check and Google are mocked: `JWT` records the subject of every token the
 * service builds, so each case asserts who Helios would have acted as, and
 * that nothing is built for an address outside the workspace.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();

// Built at run time: no address below is a real mailbox.
const ORG_DOMAIN = ['example', 'com'].join('.');
const ALIAS_DOMAIN = ['alias', 'example', 'org'].join('.');
const OTHER_DOMAIN = ['other', 'test'].join('.');
const STORED_ADMIN = `admin@${ORG_DOMAIN}`;
const OUTSIDER = `boss@${OTHER_DOMAIN}`;
const COLLEAGUE = `pat@${ORG_DOMAIN}`;
const ALIAS_ADMIN = `helper@${ALIAS_DOMAIN}`;

const query = fn();
const minted: Array<string | undefined> = [];
const usersList = fn();
const domainsList = fn();
const aclList = fn();

const SESSIONS: Record<string, any> = {
  admin: { userId: 'u-admin', email: STORED_ADMIN, organizationId: 'org-1', permissions: ['admin:full'] },
  reader: { userId: 'u-reader', email: COLLEAGUE, organizationId: 'org-1', permissions: ['people:read', 'organization:read'] },
};
const authenticate = (req: any, res: any, next: any) => {
  const who = req.headers['x-as'];
  if (!who) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  req.user = { ...SESSIONS[who as string], role: 'user' };
  next();
};

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: authenticate, requireAuth: authenticate }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  encodeServiceAccountKey: () => 'stored',
  decodeServiceAccountKey: () => ({ project_id: 'proj', client_email: 'sa@proj.iam.example', private_key: 'not-a-key' }),
}));
jest.unstable_mockModule('google-auth-library', () => ({
  JWT: jest.fn().mockImplementation((opts: any) => { minted.push(opts?.subject); return {}; }),
}));
jest.unstable_mockModule('googleapis', () => ({
  google: {
    admin: jest.fn(() => ({ users: { list: usersList }, domains: { list: domainsList } })),
    calendar: jest.fn(() => ({ acl: { list: aclList } })),
  },
}));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({ syncScheduler: {} }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => undefined) },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k) }),
}));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackGroupChange: jest.fn(async () => undefined) } }));

const { default: gwRoutes } = await import('../routes/google-workspace.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/google-workspace', gwRoutes);
  return a;
}
const G = '/api/v1/google-workspace';
const get = (path: string, as: string) => request(app()).get(path).set('x-as', as);
const post = (path: string, as: string, body: object) => request(app()).post(path).set('x-as', as).send(body);

function answer(sql: string): { rows: any[] } {
  if (sql.includes('gw_credentials')) {
    return { rows: [{ service_account_key: 'stored', admin_email: STORED_ADMIN, domain: ORG_DOMAIN }] };
  }
  return { rows: [] };
}

beforeEach(() => {
  minted.length = 0;
  for (const f of [query, usersList, domainsList, aclList]) f.mockReset();
  query.mockImplementation(async (sql: string) => answer(sql));
  usersList.mockResolvedValue({ data: { users: [{ id: 'gu1', primaryEmail: COLLEAGUE, name: {} }] } });
  domainsList.mockResolvedValue({
    data: { domains: [{ domainName: ORG_DOMAIN, verified: true }, { domainName: ALIAS_DOMAIN, verified: true }] },
  });
  aclList.mockResolvedValue({ data: { items: [{ id: `user:${COLLEAGUE}`, role: 'reader' }] } });
});

describe('GET /google-workspace/users', () => {
  it('acts as the stored admin, never as an address in the query', async () => {
    const res = await get(`${G}/users?adminEmail=${encodeURIComponent(OUTSIDER)}&domain=${OTHER_DOMAIN}`, 'reader');
    expect(res.status).toBe(200);
    expect(minted).not.toContain(OUTSIDER);
    expect(minted.length).toBeGreaterThan(0);
    expect(new Set(minted)).toEqual(new Set([STORED_ADMIN]));
  });

  it('a colleague named in the query is ignored as well', async () => {
    const res = await get(`${G}/users?adminEmail=${encodeURIComponent(COLLEAGUE)}`, 'reader');
    expect(res.status).toBe(200);
    expect(new Set(minted)).toEqual(new Set([STORED_ADMIN]));
  });

  it('needs no domain or address: the organization is the session\'s', async () => {
    const res = await get(`${G}/users`, 'reader');
    expect(res.status).toBe(200);
    expect(res.body.data.map((u: any) => u.id)).toEqual(['gu1']);
    expect(new Set(minted)).toEqual(new Set([STORED_ADMIN]));
  });
});

describe('GET /google-workspace/calendar/acl/:org/:calendarId (removed)', () => {
  it('is gone: no token is built for the address in the path', async () => {
    const res = await get(`${G}/calendar/acl/org-1/${encodeURIComponent(COLLEAGUE)}`, 'reader');
    expect(res.status).toBe(404);
    expect(minted).toEqual([]);
    expect(aclList).not.toHaveBeenCalled();
  });
});

describe('POST /google-workspace/test-connection', () => {
  it('refuses an adminEmail outside the workspace, with no call to Google as that address', async () => {
    const res = await post(`${G}/test-connection`, 'admin', { domain: ORG_DOMAIN, adminEmail: OUTSIDER });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('impersonation_refused');
    expect(minted).not.toContain(OUTSIDER);
    expect(usersList).not.toHaveBeenCalled();
  });

  it('an outside domain in the body does not widen what is allowed', async () => {
    const res = await post(`${G}/test-connection`, 'admin', { domain: OTHER_DOMAIN, adminEmail: OUTSIDER });
    expect(res.status).toBe(403);
    expect(minted).not.toContain(OUTSIDER);
  });

  it('accepts an adminEmail on another verified domain of the workspace', async () => {
    const res = await post(`${G}/test-connection`, 'admin', { domain: ORG_DOMAIN, adminEmail: ALIAS_ADMIN });
    expect(res.status).toBe(200);
    expect(minted).toContain(ALIAS_ADMIN);
  });

  it('with no adminEmail, acts as the stored admin', async () => {
    const res = await post(`${G}/test-connection`, 'admin', { domain: ORG_DOMAIN });
    expect(res.status).toBe(200);
    expect(new Set(minted)).toEqual(new Set([STORED_ADMIN]));
  });
});
