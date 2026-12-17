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
const subjectLib = await import('../lib/google-delegation-subject.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/google-workspace', gwRoutes);
  return a;
}
const G = '/api/v1/google-workspace';
const get = (path: string, as: string) => request(app()).get(path).set('x-as', as);
const post = (path: string, as: string, body: object) => request(app()).post(path).set('x-as', as).send(body);

let stored: { admin_email: string; domain: string } | null;
let tracked: string[];

function answer(sql: string): { rows: any[] } {
  if (sql.includes('gw_credentials')) {
    return { rows: stored ? [{ service_account_key: 'stored', ...stored }] : [] };
  }
  // A domain row Helios might hold; Google's own list is the only source.
  if (sql.includes('organization_domains')) return { rows: tracked.map((domain) => ({ domain })) };
  return { rows: [] };
}

beforeEach(() => {
  minted.length = 0;
  subjectLib.__resetImpersonationDomainCache();
  stored = { admin_email: STORED_ADMIN, domain: ORG_DOMAIN };
  tracked = [];
  for (const f of [query, usersList, domainsList, aclList]) f.mockReset();
  query.mockImplementation(async (sql: string) => answer(sql));
  usersList.mockResolvedValue({ data: { users: [{ id: 'gu1', primaryEmail: COLLEAGUE, name: {} }] } });
  domainsList.mockResolvedValue({
    data: { domains: [{ domainName: ORG_DOMAIN, verified: true }, { domainName: ALIAS_DOMAIN, verified: true }] },
  });
  aclList.mockResolvedValue({ data: { items: [{ id: `user:${COLLEAGUE}`, role: 'reader' }] } });
});

describe('GET /google-workspace/users (removed)', () => {
  it('is gone: no route, no token', async () => {
    const res = await get(`${G}/users?adminEmail=${encodeURIComponent(OUTSIDER)}`, 'reader');
    expect(res.status).toBe(404);
    expect(minted).toEqual([]);
    expect(usersList).not.toHaveBeenCalled();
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

describe('POST /google-workspace/test-connection: nothing to act as', () => {
  it('with nothing stored: 409 not_configured, no token', async () => {
    stored = null;
    const res = await post(`${G}/test-connection`, 'admin', { domain: ORG_DOMAIN });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('not_configured');
    expect(minted).toEqual([]);
  });

  it('with a domain but no admin email stored: 409 not_configured, no guessed admin@ address', async () => {
    stored = { admin_email: '', domain: ORG_DOMAIN };
    const res = await post(`${G}/test-connection`, 'admin', { domain: ORG_DOMAIN });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('not_configured');
    expect(minted).toEqual([]);
  });
});

describe('the workspace domain check', () => {
  const inside = (address: string) => subjectLib.inWorkspaceDomains('org-1', ORG_DOMAIN, address);

  it('refuses look-alikes: suffix, prefix, subdomain, trailing dot, no domain', async () => {
    for (const address of [
      `pat@evil-${ORG_DOMAIN}`,
      `pat@${ORG_DOMAIN}.${OTHER_DOMAIN}`,
      `pat@sub.${ORG_DOMAIN}`,
      `pat@${ORG_DOMAIN}.`,
      'pat',
    ]) {
      expect(await inside(address)).toBe(false);
    }
  });

  it('accepts the primary in any case, and a verified alias domain', async () => {
    expect(await inside(`Pat@${ORG_DOMAIN.toUpperCase()}`)).toBe(true);
    expect(await inside(ALIAS_ADMIN)).toBe(true);
  });

  it('a domain Google lists without verified: true does not count', async () => {
    domainsList.mockResolvedValue({
      data: { domains: [{ domainName: ORG_DOMAIN, verified: true }, { domainName: ALIAS_DOMAIN }] },
    });
    expect(await inside(ALIAS_ADMIN)).toBe(false);
  });

  it('a domain row held in Helios does not count: only Google\'s list for the bound workspace does', async () => {
    tracked = [OTHER_DOMAIN];
    expect(await inside(OUTSIDER)).toBe(false);
  });

  it('when Google cannot be asked, only the primary counts', async () => {
    domainsList.mockRejectedValue(new Error('unavailable'));
    expect(await inside(ALIAS_ADMIN)).toBe(false);
    expect(await inside(COLLEAGUE)).toBe(true);
  });

  it('after the binding is saved again, the old workspace\'s domains stop counting at once', async () => {
    expect(await inside(ALIAS_ADMIN)).toBe(true);
    // Same primary, different workspace list (the binding was saved again).
    domainsList.mockResolvedValue({ data: { domains: [{ domainName: ORG_DOMAIN, verified: true }] } });
    subjectLib.forgetAllowedImpersonationDomains('org-1');
    expect(await inside(ALIAS_ADMIN)).toBe(false);
  });
});
