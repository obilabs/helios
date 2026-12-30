/**
 * Every Google client that acts as one person is built through one helper
 * (`userClient` in lib/google-delegation-subject.ts), which allows only an
 * address in one of this workspace's verified domains. A person's address in
 * Helios can be edited, so it is checked where the token is built, not only
 * in the routes.
 *
 * The real organization router and the real services run. The database, the
 * session, the audit log and Google are mocked: `JWT` records the subject of
 * every token, and every Gmail / Drive / Calendar call is recorded, so each
 * case asserts who Helios would have acted as and that nothing reached Google
 * for an address outside the workspace.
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
const OTHER_DOMAIN = ['other', 'test'].join('.');
const STORED_ADMIN = at('admin', ORG_DOMAIN);
const PAT = at('pat', ORG_DOMAIN);
const ALIAS_PERSON = at('kim', ALIAS_DOMAIN);
const OUTSIDE = at('ceo', OTHER_DOMAIN);
const TWO_AT = `${OUTSIDE}@${ORG_DOMAIN}`;
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const PERSON_ID = '33333333-3333-4333-8333-333333333333';
const GOOGLE_ID = '100000000000000000001';
const CREDS = { project_id: 'proj', client_email: 'sa@proj.iam.example', private_key: 'not-a-key' };

const query = fn();
const minted: Array<string | undefined> = [];
const userCalls: string[] = [];
const domainsList = fn();

/** Any Google API object: every call is recorded and answers `{ data: {} }`. */
const api = (path: string): any => new Proxy(function () { /* callable */ }, {
  get: (_t, k) => (k === 'then' ? undefined : api(`${path}.${String(k)}`)),
  apply: () => { userCalls.push(path); return Promise.resolve({ data: {} }); },
});
const recordJwt = jest.fn().mockImplementation((opts: any) => { minted.push(opts?.subject); return {}; });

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
  decodeServiceAccountKey: () => CREDS,
}));
jest.unstable_mockModule('google-auth-library', () => ({ JWT: recordJwt }));
jest.unstable_mockModule('googleapis', () => ({
  google: {
    auth: { JWT: recordJwt },
    admin: jest.fn(() => ({
      domains: { list: domainsList },
      users: { list: api('admin.users.list'), get: async ({ userKey }: { userKey: string }) => ({
        data: userKey === STORED_ADMIN ? { id: '100000000000000000009', primaryEmail: STORED_ADMIN } : { id: GOOGLE_ID, primaryEmail: personEmail },
      }) },
    })),
    gmail: jest.fn(() => api('gmail')),
    drive: jest.fn(() => api('drive')),
    calendar: jest.fn(() => api('calendar')),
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
const { googleWorkspaceService } = await import('../services/google-workspace.service.js');
const { signatureScheduler } = await import('../services/signature-scheduler.service.js');
const { userOffboardingService } = await import('../services/user-offboarding.service.js');
const { googleAccess } = await import('../services/mail-search.service.js');
const { driveSharingAuditService } = await import('../services/drive-sharing-audit.service.js');
const { googleDriveService } = await import('../services/google-drive.service.js');
const { securityAudit } = await import('../services/security-audit.service.js');
const auditLog = securityAudit.log as unknown as jest.Mock<(...a: any[]) => any>;

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}
const SETTINGS = `/api/v1/organization/users/${PERSON_ID}/email-settings`;

/** The person's address, in Helios and as Google gives it for their linked account. */
let personEmail: string;
/** organizations.domain (the Drive audit counts it as one of the organization's own). */
let orgDomain: string;
/** The directory's Google accounts (gw_synced_users). */
let syncedUsers: Array<{ email: string; is_suspended: boolean }>;
/** Whether Google Workspace is connected (a gw_credentials row). */
let connected: boolean;

beforeEach(() => {
  minted.length = 0;
  userCalls.length = 0;
  __resetImpersonationDomainCache();
  personEmail = PAT;
  orgDomain = ORG_DOMAIN;
  syncedUsers = [];
  connected = true;
  for (const f of [query, domainsList, auditLog]) f.mockReset();
  query.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM gw_credentials')) {
      if (!connected) return { rows: [] };
      return { rows: [{ service_account_key: 'stored', admin_email: STORED_ADMIN, domain: ORG_DOMAIN }] };
    }
    if (sql.includes('FROM gw_synced_users') && sql.includes('is_suspended')) return { rows: syncedUsers };
    if (sql.includes('FROM platform_accounts')) return { rows: [{ external_id: GOOGLE_ID }] };
    if (sql.includes('FROM person_directory')) {
      return { rows: [{ id: PERSON_ID, email: personEmail, first_name: 'Pat', last_name: 'Lee' }] };
    }
    if (sql.includes('SELECT domain FROM organizations')) return { rows: [{ domain: orgDomain }] };
    return { rows: [] };
  });
  domainsList.mockResolvedValue({
    data: { domains: [{ domainName: ORG_DOMAIN, verified: true }, { domainName: ALIAS_DOMAIN, verified: true }] },
  });
});

/** Tokens minted for anyone but the stored admin (who reads the domain list). */
const personSubjects = () => minted.filter((s) => s !== STORED_ADMIN);

describe('email settings for a person whose account is outside the workspace\'s domains', () => {
  it('POST: forwarding is refused with 403, no token for the address, Gmail not called', async () => {
    personEmail = OUTSIDE;
    const res = await request(app()).post(SETTINGS).send({ forwarding: { enabled: true, forward_to: PAT } });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('impersonation_refused');
    expect(minted).not.toContain(OUTSIDE);
    expect(userCalls).toEqual([]);
  });

  it('POST: vacation and delegate changes are refused the same way', async () => {
    personEmail = OUTSIDE;
    const res = await request(app()).post(SETTINGS).send({
      vacation: { enabled: true, subject: 'Away', message: 'Back soon' },
      add_delegates: [PAT],
      remove_delegates: [PAT],
    });
    expect(res.status).toBe(403);
    expect(minted).not.toContain(OUTSIDE);
    expect(userCalls).toEqual([]);
  });

  it('POST: an address with two @ is refused, even though it ends in the primary domain', async () => {
    personEmail = TWO_AT;
    const res = await request(app()).post(SETTINGS).send({ forwarding: { enabled: true, forward_to: PAT } });
    expect(res.status).toBe(403);
    expect(personSubjects()).toEqual([]);
    expect(userCalls).toEqual([]);
  });

  it('POST: an account Google gives no address for is refused, not acted on as the stored admin', async () => {
    personEmail = '';
    const res = await request(app()).post(SETTINGS).send({ forwarding: { enabled: false } });
    expect(res.status).toBe(502);
    expect(userCalls).toEqual([]);
  });

  it('GET: reading the settings is refused with 403, no token for the address', async () => {
    personEmail = OUTSIDE;
    const res = await request(app()).get(SETTINGS);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('impersonation_refused');
    expect(minted).not.toContain(OUTSIDE);
    expect(userCalls).toEqual([]);
  });

  it('POST for a person in the workspace still acts as that person (control)', async () => {
    const res = await request(app()).post(SETTINGS).send({ forwarding: { enabled: true, forward_to: at('lee', ORG_DOMAIN) } });
    expect(res.status).toBe(200);
    expect(res.body.data.results.forwarding.success).toBe(true);
    expect(personSubjects()).toEqual([PAT]);
  });
});

describe('a refused email-settings request is recorded in the audit log', () => {
  const refusedRow = () => auditLog.mock.calls.map((c) => c[0]).find((e: any) => e?.action?.startsWith('settings.email.'));

  it('GET for an address outside the workspace: one blocked row naming the person and the code', async () => {
    personEmail = OUTSIDE;
    const res = await request(app()).get(SETTINGS);
    expect(res.status).toBe(403);
    expect(refusedRow()).toMatchObject({
      organizationId: ORG_ID,
      action: 'settings.email.read',
      outcome: 'blocked',
      targetType: 'person',
      targetId: PERSON_ID,
      targetIdentifier: OUTSIDE,
      errorCode: 'impersonation_refused',
    });
  });

  it('POST for an address outside the workspace: a blocked settings.email.update row', async () => {
    personEmail = OUTSIDE;
    const res = await request(app()).post(SETTINGS).send({ forwarding: { enabled: false } });
    expect(res.status).toBe(403);
    expect(refusedRow()).toMatchObject({ action: 'settings.email.update', outcome: 'blocked', targetId: PERSON_ID, errorCode: 'impersonation_refused' });
  });

  it('a malformed address is recorded too (it logged nothing before)', async () => {
    for (const who of [TWO_AT, 'no-at-sign']) {
      auditLog.mockReset();
      personEmail = who;
      const res = await request(app()).get(SETTINGS);
      expect(res.status).toBe(403);
      expect(refusedRow()).toMatchObject({ action: 'settings.email.read', outcome: 'blocked', targetId: PERSON_ID, errorCode: 'impersonation_refused' });
    }
  });

  it('Google Workspace not configured: a failure row with not_configured', async () => {
    connected = false;
    const res = await request(app()).post(SETTINGS).send({ forwarding: { enabled: false } });
    expect(res.status).toBe(409);
    expect(refusedRow()).toMatchObject({ action: 'settings.email.update', outcome: 'failure', errorCode: 'not_configured' });
  });

  it('control: a request for a person in the workspace writes no refusal row', async () => {
    const res = await request(app()).get(SETTINGS);
    expect(res.status).toBe(200);
    expect(refusedRow()).toBeUndefined();
  });
});

describe('the Google Workspace service builds no per-person client outside the workspace', () => {
  const calls: Array<[string, (who: any) => Promise<{ success: boolean }>]> = [
    ['setupEmailForwarding', (who) => googleWorkspaceService.setupEmailForwarding(ORG_ID, who, PAT)],
    ['disableEmailForwarding', (who) => googleWorkspaceService.disableEmailForwarding(ORG_ID, who)],
    ['setVacationResponder', (who) => googleWorkspaceService.setVacationResponder(ORG_ID, who, { subject: 's', body: 'b' })],
    ['disableVacationResponder', (who) => googleWorkspaceService.disableVacationResponder(ORG_ID, who)],
    ['getEmailSettings', (who) => googleWorkspaceService.getEmailSettings(ORG_ID, who)],
    ['listGmailDelegates', (who) => googleWorkspaceService.listGmailDelegates(ORG_ID, who)],
    ['addGmailDelegate', (who) => googleWorkspaceService.addGmailDelegate(ORG_ID, who, PAT)],
    ['removeGmailDelegate', (who) => googleWorkspaceService.removeGmailDelegate(ORG_ID, who, PAT)],
    ['getUserSignature', (who) => googleWorkspaceService.getUserSignature(ORG_ID, who)],
    ['setUserSignature', (who) => googleWorkspaceService.setUserSignature(ORG_ID, who, '<p>sig</p>')],
    ['cancelFutureEvents', (who) => googleWorkspaceService.cancelFutureEvents(ORG_ID, who)],
    ['transferDriveOwnership (files)', (who) => googleWorkspaceService.transferDriveOwnership(ORG_ID, who, PAT, ['file-1'])],
  ];

  for (const [name, call] of calls) {
    it(`${name}: refused for an outside address and for a two-@ address, nothing sent to Google`, async () => {
      for (const who of [OUTSIDE, TWO_AT]) {
        const r = await call(who);
        expect(r.success).toBe(false);
      }
      expect(personSubjects()).toEqual([]);
      expect(userCalls).toEqual([]);
    });
  }

  it('a person on a verified secondary domain is acted on as themselves (control)', async () => {
    const r = await googleWorkspaceService.setupEmailForwarding(ORG_ID, ALIAS_PERSON as any, PAT);
    expect(r.success).toBe(true);
    expect(personSubjects()).toEqual([ALIAS_PERSON]);
  });
});

describe('the other per-person clients', () => {
  it('signature push: an outside address is refused, no token', async () => {
    const apply = (signatureScheduler as any).applySignatureToGmail.bind(signatureScheduler);
    const run = apply.length >= 4
      ? (who: string) => apply(ORG_ID, who, '<p>sig</p>', CREDS)
      : (who: string) => apply(who, '<p>sig</p>', CREDS);
    await expect(run(OUTSIDE)).rejects.toThrow();
    expect(minted).not.toContain(OUTSIDE);
    expect(userCalls).toEqual([]);
    // The mocked Gmail has no send-as list, so the push itself fails after the token.
    await run(PAT).catch((): void => undefined);
    expect(personSubjects()).toEqual([PAT]);
  });

  it('offboarding mailbox client: an outside address is refused, no token', async () => {
    const make = (userOffboardingService as any).createGmailClient.bind(userOffboardingService);
    const build = async (who: string) => (make.length >= 3 ? make(ORG_ID, CREDS, who) : make(CREDS, who));
    await expect(build(OUTSIDE)).rejects.toThrow();
    expect(minted).not.toContain(OUTSIDE);
    await build(PAT);
    expect(personSubjects()).toEqual([PAT]);
  });

  it('mail search mailbox client: an outside address is refused, no token', async () => {
    const box = googleAccess.mailbox as (...a: any[]) => any;
    const build = async (who: string) => (box.length >= 3 ? box(ORG_ID, CREDS, who) : box(CREDS, who));
    await expect(build(OUTSIDE)).rejects.toThrow();
    expect(minted).not.toContain(OUTSIDE);
    await build(PAT);
    expect(personSubjects()).toEqual([PAT]);
  });

  it('Drive sharing revoke: an owner outside the workspace is refused even when Helios\' own domain says otherwise', async () => {
    // organizations.domain is editable in Helios; it is not one of Google's domains.
    orgDomain = OTHER_DOMAIN;
    const r = await driveSharingAuditService.revokeAccess(ORG_ID, 'file-1', 'perm-1', OUTSIDE, { userId: 'u-admin', email: STORED_ADMIN } as any);
    expect(r.success).toBe(false);
    expect(minted).not.toContain(OUTSIDE);
    expect(userCalls).toEqual([]);
  });

  it('Drive sharing scan: an account on Helios\' own (outside) domain is not scanned as itself, no token', async () => {
    // organizations.domain is editable in Helios and makes the scan list the
    // account; the per-account client still refuses it.
    orgDomain = OTHER_DOMAIN;
    syncedUsers = [
      { email: OUTSIDE, is_suspended: false },
      { email: PAT, is_suspended: false },
    ];
    const r = await driveSharingAuditService.scanForExternalSharing(ORG_ID);
    expect(r.success).toBe(true);
    expect(minted).not.toContain(OUTSIDE);
    expect(r.summary?.accounts_not_scanned?.map((a: { email: string }) => a.email)).toContain(OUTSIDE);
    // Control: the account inside the workspace is scanned as itself.
    expect(personSubjects()).toEqual([PAT]);
  });

  it('Drive upload as a given user: an outside subject is refused, no token', async () => {
    const r = await googleDriveService.uploadFile(ORG_ID, Buffer.from('x'), 'f.txt', 'text/plain', undefined, OUTSIDE);
    expect(r.success).toBe(false);
    expect(minted).not.toContain(OUTSIDE);
    expect(userCalls).toEqual([]);
  });
});
