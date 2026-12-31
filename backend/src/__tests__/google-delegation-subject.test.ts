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
const { logger } = await import('../utils/logger.js');
const { googleWorkspaceService } = await import('../services/google-workspace.service.js');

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

function answer(sql: string): { rows: any[] } {
  if (sql.includes('gw_credentials')) {
    return { rows: stored ? [{ service_account_key: 'stored', ...stored }] : [] };
  }
  return { rows: [] };
}

beforeEach(() => {
  minted.length = 0;
  subjectLib.__resetImpersonationDomainCache();
  stored = { admin_email: STORED_ADMIN, domain: ORG_DOMAIN };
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
    const res = await post(`${G}/test-connection`, 'admin', { domain: ORG_DOMAIN, admin_email: OUTSIDER });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('impersonation_refused');
    expect(minted).not.toContain(OUTSIDER);
    expect(usersList).not.toHaveBeenCalled();
  });

  it('an outside domain in the body does not widen what is allowed', async () => {
    const res = await post(`${G}/test-connection`, 'admin', { domain: OTHER_DOMAIN, admin_email: OUTSIDER });
    expect(res.status).toBe(403);
    expect(minted).not.toContain(OUTSIDER);
  });

  it('accepts an adminEmail on another verified domain of the workspace', async () => {
    const res = await post(`${G}/test-connection`, 'admin', { domain: ORG_DOMAIN, admin_email: ALIAS_ADMIN });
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

describe('an address that is certainly another workspace\'s', () => {
  const outside = (address: string) => subjectLib.isOutsideWorkspace('org-1', ORG_DOMAIN, address);

  it('is in no domain Google lists: not one that waits for verification, a domain alias or the test domain', async () => {
    const [waiting, alias] = [['waiting', 'test'].join('.'), ['nick', 'test'].join('.')];
    domainsList.mockResolvedValue({
      data: { domains: [{ domainName: ORG_DOMAIN, verified: true, domainAliases: [{ domainAliasName: alias }] }, { domainName: waiting, verified: false }] },
    });
    expect(await outside(OUTSIDER)).toBe(true);
    for (const address of [COLLEAGUE, `pat@${waiting}`, `pat@${alias}`, `pat@${ORG_DOMAIN}.test-google-a.com`, 'pat']) {
      expect([address, await outside(address)]).toEqual([address, false]);
    }
  });

  it('is not known when Google does not give its domains', async () => {
    domainsList.mockRejectedValue(new Error('unavailable'));
    expect(await outside(OUTSIDER)).toBe(false);
  });
});

describe('the workspace domain check: malformed addresses and the cached list', () => {
  const inside = (address: string) => subjectLib.inWorkspaceDomains('org-1', ORG_DOMAIN, address);

  it('refuses an address with more than one @, even when the last part is the primary', async () => {
    expect(await inside(`pat@${OTHER_DOMAIN}@${ORG_DOMAIN}`)).toBe(false);
    expect(await inside(`@${ORG_DOMAIN}`)).toBe(false);
    expect(await inside(COLLEAGUE)).toBe(true);
  });

  it('a lookup that was in flight when the binding changed does not put the old list back', async () => {
    let finish!: (v: unknown) => void;
    domainsList.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    const pending = inside(ALIAS_ADMIN);
    // Wait until the lookup has reached Google.
    for (let i = 0; i < 50 && !finish; i++) await new Promise((r) => setImmediate(r));
    expect(finish).toBeDefined();
    // The binding is saved again; the new workspace has no alias domain.
    subjectLib.forgetAllowedImpersonationDomains('org-1');
    domainsList.mockResolvedValue({ data: { domains: [{ domainName: ORG_DOMAIN, verified: true }] } });
    // The old lookup finishes with the old workspace's list.
    finish({ data: { domains: [{ domainName: ORG_DOMAIN, verified: true }, { domainName: ALIAS_DOMAIN, verified: true }] } });
    await pending;
    expect(await inside(ALIAS_ADMIN)).toBe(false);
  });

  it('a failed lookup is kept for about 30 seconds, not 10 minutes, and logged with the org id only', async () => {
    const t0 = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      (logger.warn as jest.Mock).mockClear();
      domainsList.mockRejectedValue(new Error(`detail ${OUTSIDER}`));
      expect(await inside(ALIAS_ADMIN)).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { organizationId: 'org-1' });
      expect(JSON.stringify((logger.warn as jest.Mock).mock.calls)).not.toContain(OUTSIDER);

      domainsList.mockResolvedValue({
        data: { domains: [{ domainName: ORG_DOMAIN, verified: true }, { domainName: ALIAS_DOMAIN, verified: true }] },
      });
      clock.mockReturnValue(t0 + 10 * 1000);
      expect(await inside(ALIAS_ADMIN)).toBe(false);
      clock.mockReturnValue(t0 + 31 * 1000);
      expect(await inside(ALIAS_ADMIN)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('a good lookup is kept for 10 minutes', async () => {
    const t0 = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      expect(await inside(ALIAS_ADMIN)).toBe(true);
      domainsList.mockResolvedValue({ data: { domains: [{ domainName: ORG_DOMAIN, verified: true }] } });
      clock.mockReturnValue(t0 + 9 * 60 * 1000);
      expect(await inside(ALIAS_ADMIN)).toBe(true);
      clock.mockReturnValue(t0 + 11 * 60 * 1000);
      expect(await inside(ALIAS_ADMIN)).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('listing the workspace domains', () => {
  it('acts as the stored admin', async () => {
    expect((await googleWorkspaceService.listGoogleWorkspaceDomains('org-1')).success).toBe(true);
    expect(minted).toEqual([STORED_ADMIN]);
  });

  it('with no admin email stored: fails, and does not guess an admin@ address', async () => {
    stored = { admin_email: '', domain: ORG_DOMAIN };
    const r = await googleWorkspaceService.listGoogleWorkspaceDomains('org-1');
    expect(r.success).toBe(false);
    expect(minted).toEqual([]);
    expect(domainsList).not.toHaveBeenCalled();
  });

  it('does not log Google\'s error text', async () => {
    (logger.error as jest.Mock).mockClear();
    domainsList.mockRejectedValue(new Error(`detail ${OUTSIDER}`));
    const r = await googleWorkspaceService.listGoogleWorkspaceDomains('org-1');
    expect(r.success).toBe(false);
    expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain(OUTSIDER);
    expect(r.error).not.toContain(OUTSIDER);
  });
});
