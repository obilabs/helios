/**
 * Mail delegation acts as the mailbox, so the mailbox must be in one of this
 * workspace's verified domains, and an added delegate must be too.
 *
 *   POST   /organization/delegations             { mailbox, delegate_email }
 *   DELETE /organization/delegations             { mailbox, delegate_email }
 *   POST   /organization/users/:id/email-settings { add_delegates }
 *
 * The real organization router, mail-delegation lib and Google Workspace
 * service run. The database, the session, the audit log and Google are
 * mocked: `JWT` records the subject of every token the service builds, so
 * each case asserts who Helios would have acted as, and that no token is
 * built for a mailbox outside the workspace.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();

// Built at run time: no address below is a real mailbox.
const at = (user: string, ...labels: string[]) => `${user}@${labels.join('.')}`;
const ORG_DOMAIN = ['example', 'com'].join('.');
const ALIAS_DOMAIN = ['alias', 'example', 'org'].join('.');
const STORED_ADMIN = at('admin', ORG_DOMAIN);
const SHARED = at('shared', ORG_DOMAIN);
const ALIAS_BOX = at('team', ALIAS_DOMAIN);
const PAT = at('pat', ORG_DOMAIN);
const OUTSIDE_BOX = at('ceo', 'other', 'test');
const OUTSIDE_DELEGATE = at('spy', 'other', 'test');
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PERSON_ID = '33333333-3333-4333-8333-333333333333';

/** The stand-in's id for the account with this address (an id is its own). */
const googleIdOf = (key: string) => (/^\d+$/.test(key) ? key : `1${Buffer.from(key.toLowerCase()).reduce((n, b) => (n * 31 + b) % 1_000_000_007, 7)}`);
const query = fn();
const minted: Array<string | undefined> = [];
const delegatesCreate = fn();
const delegatesDelete = fn();
const delegatesList = fn();
const domainsList = fn();

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query, inTransaction: (work: () => Promise<unknown>) => work() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'u-admin', email: STORED_ADMIN, role: 'admin', permissions: ['admin:full'], organizationId: ORG_ID };
    next();
  },
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../lib/audited-change.js', () => ({
  AUDIT_REFUSAL: 'Not changed: the action could not be recorded in the audit log.',
  auditRequestId: () => 'req-1',
  beginAudit: async (): Promise<{ done: () => Promise<void> }> => ({ done: async (): Promise<void> => undefined }),
  closeAuditOnFinish: (): void => undefined,
}));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  encodeServiceAccountKey: () => 'stored',
  decodeServiceAccountKey: () => ({ project_id: 'proj', client_email: 'sa@proj.iam.example', private_key: 'not-a-key' }),
}));
jest.unstable_mockModule('google-auth-library', () => ({
  JWT: jest.fn().mockImplementation((opts: any) => { minted.push(opts?.subject); return {}; }),
}));
jest.unstable_mockModule('googleapis', () => ({
  google: {
    // Every address in the workspace is an account of its own, linked to a person when it is PAT's or Sam's.
    admin: jest.fn(() => ({
      domains: { list: domainsList },
      users: { get: async ({ userKey }: { userKey: string }) => ({ data: { id: googleIdOf(userKey), primaryEmail: userKey === googleIdOf(PAT) ? PAT : userKey } }) },
    })),
    gmail: jest.fn(() => ({ users: { settings: { delegates: { create: delegatesCreate, delete: delegatesDelete, list: delegatesList } } } })),
  },
}));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({
  activityTracker: { track: jest.fn(async () => undefined), trackGroupChange: jest.fn(async () => undefined), trackUserChange: jest.fn(async () => undefined) },
}));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => undefined), logRequired: jest.fn(async () => 'audit') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../services/dynamic-group.service.js', () => ({
  dynamicGroupService: {}, DynamicGroupField: {}, DynamicGroupOperator: {}, RuleLogic: {},
}));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({
  PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'sent', queueId: 'q' })) },
}));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({
  syncScheduler: { manualSync: jest.fn(async () => ({ success: true })) },
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');
const { __resetImpersonationDomainCache } = await import('../lib/google-delegation-subject.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}
const D = '/api/v1/organization/delegations';
const add = (body: object) => request(app()).post(D).send(body);
const remove = (body: object) => request(app()).delete(D).send(body);

let stored: { admin_email: string; domain: string } | null;

beforeEach(() => {
  minted.length = 0;
  __resetImpersonationDomainCache();
  stored = { admin_email: STORED_ADMIN, domain: ORG_DOMAIN };
  for (const f of [query, delegatesCreate, delegatesDelete, delegatesList, domainsList]) f.mockReset();
  query.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM gw_credentials')) return { rows: stored ? [{ service_account_key: 'stored', ...stored }] : [] };
    if (sql.includes('FROM platform_accounts')) return { rows: [{ external_id: googleIdOf(PAT) }] };
    if (sql.includes('google_workspace_id = $2')) return { rows: [{ found: 1 }] };
    if (sql.includes('lower(email) = lower($2)')) return { rows: [] };
    if (sql.includes('FROM person_directory')) return { rows: [{ id: PERSON_ID, email: PAT, first_name: 'Pat', last_name: 'Lee' }] };
    return { rows: [] };
  });
  domainsList.mockResolvedValue({
    data: { domains: [{ domainName: ORG_DOMAIN, verified: true }, { domainName: ALIAS_DOMAIN, verified: true }] },
  });
  delegatesCreate.mockResolvedValue({ data: {} });
  delegatesDelete.mockResolvedValue({ data: {} });
  delegatesList.mockResolvedValue({ data: { delegates: [] } });
});

/** Every token minted for Gmail, leaving out the admin's read of the domain list. */
const gmailSubjects = () => minted.filter((s) => s !== STORED_ADMIN);

describe('POST /organization/delegations', () => {
  it('refuses a mailbox outside the workspace: 403, no token for it, Google not asked', async () => {
    const res = await add({ mailbox: OUTSIDE_BOX, delegate_email: PAT });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('impersonation_refused');
    expect(minted).not.toContain(OUTSIDE_BOX);
    expect(delegatesCreate).not.toHaveBeenCalled();
  });

  it('refuses a mailbox on a look-alike domain (suffix, subdomain, trailing dot)', async () => {
    for (const mailbox of [
      at('ceo', 'evil-example', 'com'),
      at('ceo', 'example', 'com', 'evil', 'test'),
      at('ceo', 'sub', 'example', 'com'),
      `${at('ceo', ORG_DOMAIN)}.`,
    ]) {
      const res = await add({ mailbox, delegate_email: PAT });
      expect(res.status).toBe(403);
      expect(minted).not.toContain(mailbox);
    }
    expect(delegatesCreate).not.toHaveBeenCalled();
  });

  it('refuses a delegate outside the workspace: 400, Google not asked', async () => {
    const res = await add({ mailbox: SHARED, delegate_email: OUTSIDE_DELEGATE });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('delegate_outside_workspace');
    expect(gmailSubjects()).toEqual([]);
    expect(delegatesCreate).not.toHaveBeenCalled();
  });

  it('adds a delegate to a mailbox in the workspace, acting as that mailbox', async () => {
    const res = await add({ mailbox: SHARED, delegate_email: PAT });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ mailbox: SHARED, delegate_email: PAT });
    expect(gmailSubjects()).toEqual([SHARED]);
    expect(delegatesCreate).toHaveBeenCalledTimes(1);
  });

  it('a mailbox on another verified domain of the workspace is allowed', async () => {
    const res = await add({ mailbox: ALIAS_BOX, delegate_email: PAT });
    expect(res.status).toBe(200);
    expect(gmailSubjects()).toEqual([ALIAS_BOX]);
  });

  it('a domain Google lists as not verified does not count', async () => {
    domainsList.mockResolvedValue({
      data: { domains: [{ domainName: ORG_DOMAIN, verified: true }, { domainName: ALIAS_DOMAIN, verified: false }] },
    });
    const res = await add({ mailbox: ALIAS_BOX, delegate_email: PAT });
    expect(res.status).toBe(403);
    expect(minted).not.toContain(ALIAS_BOX);
  });

  it('with nothing stored: 409 not_configured and no token', async () => {
    stored = null;
    const res = await add({ mailbox: SHARED, delegate_email: PAT });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('not_configured');
    expect(minted).toEqual([]);
  });
});

describe('DELETE /organization/delegations', () => {
  it('refuses a mailbox outside the workspace: 403, no token for it', async () => {
    const res = await remove({ mailbox: OUTSIDE_BOX, delegate_email: PAT });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('impersonation_refused');
    expect(minted).not.toContain(OUTSIDE_BOX);
    expect(delegatesDelete).not.toHaveBeenCalled();
  });

  it('removes any delegate from a mailbox in the workspace (taking access away is not checked)', async () => {
    const res = await remove({ mailbox: SHARED, delegate_email: OUTSIDE_DELEGATE });
    expect(res.status).toBe(200);
    expect(gmailSubjects()).toEqual([SHARED]);
    expect(delegatesDelete).toHaveBeenCalledTimes(1);
  });
});

describe('POST /organization/users/:id/email-settings add_delegates', () => {
  it('a delegate outside the workspace is reported as failed and Google is not asked for it', async () => {
    const res = await request(app())
      .post(`/api/v1/organization/users/${PERSON_ID}/email-settings`)
      .send({ add_delegates: [OUTSIDE_DELEGATE, at('sam', ORG_DOMAIN)] });
    expect(res.status).toBe(200);
    const added = res.body.data.results.delegates_added;
    expect(added).toEqual([
      expect.objectContaining({ email: OUTSIDE_DELEGATE, success: false }),
      expect.objectContaining({ email: at('sam', ORG_DOMAIN), success: true }),
    ]);
    expect(delegatesCreate).toHaveBeenCalledTimes(1);
    expect(delegatesCreate.mock.calls[0][0]).toMatchObject({ requestBody: { delegateEmail: at('sam', ORG_DOMAIN) } });
  });
});
