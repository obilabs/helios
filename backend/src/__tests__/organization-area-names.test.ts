/**
 * The organization routes (setup, sync settings, people, licences, mail and
 * delegation) and the setup-link routes take and send snake_case fields only:
 * what the screens send is read, a request under an old name is refused with
 * 400 and the new name, and every reply is exactly what is listed here.
 *
 * The same routes against a real database: db/organization-*-on-core.db.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { targetRuleAllowsAll } from './helpers/target-rule.js';
import { mailboxesAt } from './helpers/mailbox-account.js';

type Row = Record<string, any>;

const ORG = '00000000-0000-4000-8000-000000000001';
const ME = '40000000-0000-4000-8000-000000000001';
const PAT = '40000000-0000-4000-8000-000000000002';
const BOSS = '40000000-0000-4000-8000-000000000003';
const T = '2026-12-01T00:00:00.000Z';

const PERSON: Row = {
  id: PAT, person_type: 'staff', email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', role: 'user', status: 'active', is_active: true,
  google_workspace_id: '100001', microsoft_365_id: null, created_at: T, updated_at: T,
};

let answers: Array<[RegExp, Row[]]> = [];
const sent: Array<{ sql: string; params: any[] }> = [];
const query = jest.fn(async (text: string, params: any[] = []) => {
  const sql = text.replace(/\s+/g, ' ').trim();
  sent.push({ sql, params });
  const rows = answers.find(([on]) => on.test(sql))?.[1]
    ?? (/FROM (person_directory|people)\b/.test(sql) && !/COUNT\(/i.test(sql) && !/reports_to_id = \$[12]/.test(sql) ? [PERSON] : []);
  return { rows, rowCount: rows.length };
});
/** The address of the person's linked account now; not the one Helios has on file. */
const LIVE = 'pat.live@example.test';
jest.unstable_mockModule('../lib/mailbox-account.js', () => mailboxesAt(LIVE));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction: async (work: () => Promise<unknown>) => work() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);

const store = {
  createPerson: jest.fn<any>(async () => PAT), updatePerson: jest.fn<any>(async () => true), deletePerson: jest.fn<any>(async () => true),
  restorePerson: jest.fn<any>(async () => true), upsertPlatformAccount: jest.fn<any>(async () => 'pa-1'), unlinkPlatformAccount: jest.fn<any>(async () => 1),
  setPlatformState: jest.fn<any>(async () => 1), liftPlatformSuspension: jest.fn<any>(async (): Promise<void> => undefined), requeueSignature: jest.fn<any>(async (): Promise<void> => undefined),
};
jest.unstable_mockModule('../lib/person-store.js', () => ({ ...store, PersonWriteError: class PersonWriteError extends Error {} }));
jest.unstable_mockModule('../lib/accounts.js', () => ({
  createAccount: jest.fn(async () => PAT), setPassword: jest.fn(), settleNewAccount: jest.fn(async () => ({ signsInWithGoogle: false })),
  suspendAccount: jest.fn(async () => true), reinstateAccount: jest.fn(async () => ({ active: true, stopped: [] as string[] })), isBlocked: jest.fn(async () => false),
  bootstrapOwner: jest.fn(), grantRole: jest.fn(), revokeRole: jest.fn(async () => 0), pinnedProviderKey: jest.fn(),
}));
jest.unstable_mockModule('../lib/session-gate.js', () => ({ endSessions: jest.fn(async () => 0), forgetRequestAccess: jest.fn() }));
const LICENCE = { product_id: 'Google-Apps', sku_id: '1010020020', sku_name: 'Business Plus' };
const DELEGATE = { email: 'dee@example.test', verification_status: 'accepted' };
const done = async () => ({ success: true });
const GUID = '11111111-0000-4000-8000-000000000009';
const gws: Record<string, jest.Mock<any>> = {
  // The account at an id, as Google holds it.
  readAccount: jest.fn<any>(async (_org: string, id: string) => ({
    ok: true, account: { id, primaryEmail: PERSON.email }, addresses: [PERSON.email], displayName: 'Pat',
  })),
  createUser: jest.fn<any>(async () => ({ success: true, userId: 'g-new' })), updateUser: jest.fn<any>(done), suspendUser: jest.fn<any>(done), restoreUser: jest.fn<any>(done),
  deleteUser: jest.fn<any>(done), assignGoogleLicense: jest.fn<any>(async () => ({ success: true, action: 'assigned' })), removeGoogleLicense: jest.fn<any>(done),
  setAccountPurpose: jest.fn<any>(done),
  getUserGoogleLicenses: jest.fn<any>(async () => ({ success: true, licenses: [LICENCE] })),
  listGmailDelegates: jest.fn<any>(async () => ({ success: true, delegates: [DELEGATE] })),
  getEmailSettings: jest.fn<any>(async () => ({
    success: true, settings: { forwarding: { enabled: true, email_address: 'f@example.test', disposition: 'archive' }, vacation: { enabled: false }, delegate_count: 7 },
  })),
  setupEmailForwarding: jest.fn<any>(done), disableEmailForwarding: jest.fn<any>(done), setVacationResponder: jest.fn<any>(done), disableVacationResponder: jest.fn<any>(done),
  addGmailDelegate: jest.fn<any>(done), removeGmailDelegate: jest.fn<any>(done),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: gws, GoogleWorkspaceService: class { constructor() { return gws as never; } },
}));
const graph = {
  readAccount: jest.fn<any>(async (id: string) => ({ id, sign_in_name: PERSON.email, display_name: 'Pat', email: PERSON.email, proxy_addresses: [] as string[] })),
  initialize: jest.fn<any>(async () => true), createUser: jest.fn<any>(async () => ({ id: 'ms-new' })), updateUser: jest.fn<any>(), upsertUserOpenExtension: jest.fn<any>(), setUserManager: jest.fn<any>() };
jest.unstable_mockModule('../services/microsoft-graph.service.js', () => ({ microsoftGraphService: graph, chooseUpnDomain: jest.fn(() => 'example.test') }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackUserChange: jest.fn(async () => undefined) } }));
const securityAudit = { log: jest.fn<any>(async () => 'audit'), logRequired: jest.fn<any>(async () => 'audit') };
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit,
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({
  syncScheduler: { scheduleFromSettings: jest.fn(), getSchedule: () => ({ scheduled: true, next_sync_at: T }), manualSync: jest.fn(done) },
}));
const setupEmail = jest.fn<any>(async () => ({ state: 'sent', queueId: 'q' }));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({ PasswordSetupService: { sendPasswordSetupEmail: setupEmail, createSetupLinkToken: jest.fn(async () => 'tok') } }));
const changeMailDelegation = jest.fn<any>(done);
jest.unstable_mockModule('../lib/mail-delegation.js', () => ({ changeMailDelegation }));
jest.unstable_mockModule('../lib/google-delegation-subject.js', () => ({
  delegationSubject: async (_org: string, subject: string) => ({ subject, domain: 'example.test' }),
  personSubject: async (_org: string, subject: string) => ({ subject, domain: 'example.test' }),
  inWorkspaceDomains: async () => true, forgetAllowedImpersonationDomains: jest.fn(),
}));
const google = jest.fn<any>(async () => ({ status: 200, body: { id: 'T-1' } }));
jest.unstable_mockModule('../lib/in-process-request.js', () => ({ googleAsCaller: () => google }));

let refused: 'nobody' | 'signed-out' | 'not-allowed' = 'nobody';
const signedIn = (req: any, res: any, next: any) => {
  if (refused === 'signed-out') return res.status(401).json({ error: { code: 'unauthorized' } });
  if (refused === 'not-allowed') return res.status(403).json({ error: { code: 'forbidden' } });
  req.user = { userId: ME, email: 'ada@example.test', organizationId: ORG, permissions: ['admin:full'] };
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({ requireAuth: signedIn, authenticateToken: signedIn, optionalAuth: (_q: any, _s: any, next: any) => next() }));
jest.unstable_mockModule('../middleware/require-permission.js', () => ({ requirePermission: () => signedIn }));

process.env.HELIOS_GOOGLE_SETUP_STEP_MS = '1';
const { default: router } = await import('../routes/organization.routes.js');
const { setupTokenStore } = await import('../services/setup-token.service.js');
const app = express();
app.use(express.json());
app.use('/organization', router);

type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';
const send = (verb: Verb, path: string, body?: object) => {
  const call = request(app)[verb](`/organization${path}`);
  return body ? call.send(body) : call;
};
const data = async (verb: Verb, path: string, body?: object) => {
  const res = await send(verb, path, body);
  expect([res.body.error, res.status < 300]).toEqual([undefined, true]);
  return res.body.data;
};

beforeEach(() => {
  jest.clearAllMocks();
  sent.length = 0;
  answers = [];
  refused = 'nobody';
});

const ON = `/users/${PAT}`;
const SETTINGS = {
  interval_seconds: 1800, auto_sync_enabled: false, deletion_default: 'suspend',
  field_ownership: { job_title: 'helios', department: 'google', manager: 'google', mobile_phone: 'helios', work_phone: 'helios', location: 'google' }, // vocabulary-allow: job_title is the ownership field's own name
};

describe('what the screens send is read', () => {
  it('sync settings are stored and answered under the same names', async () => {
    expect(await data('put', '/sync-settings', SETTINGS)).toEqual({ ...SETTINGS, needs_saving: false });
    expect(JSON.parse(sent.find((q) => /INSERT INTO organization_settings/.test(q.sql))!.params[2])).toEqual(SETTINGS);
    answers = [[/FROM organization_settings/, [{ value: JSON.stringify(SETTINGS) }]]];
    expect(await data('get', '/sync-settings')).toEqual({ ...SETTINGS, needs_saving: false });
  });

  it.each([
    [{ interval_seconds: 7 }, 'interval_seconds'], [{ auto_sync_enabled: 'x' }, 'auto_sync_enabled'], [{ deletion_default: 'x' }, 'deletion_default'], [{ field_ownership: 'x' }, 'field_ownership'],
  ])('a refused value names the field: %j', async (body, name) => {
    const res = await send('put', '/sync-settings', body);
    expect([res.status, res.body.error.message]).toEqual([400, expect.stringContaining(name)]);
  });

  it('settings stored under other names are not read, and no default is answered for them', async () => {
    answers = [[/FROM organization_settings/, [{ value: JSON.stringify({ intervalSeconds: 300, deletionDefault: 'keep' }) }]]];
    expect(await data('get', '/sync-settings')).toEqual({ interval_seconds: null, auto_sync_enabled: null, deletion_default: null, field_ownership: null, needs_saving: true });
  });

  const PROFILE = {
    organizational_unit: '/Research', employee_id: 'E-1', start_date: '2026-12-02', end_date: '2026-12-31', work_phone_extension: '12', preferred_language: 'fr',
    github_username: 'gh', slack_user_id: 'sl', jumpcloud_user_id: 'jc', associate_id: 'as',
  };

  const NOBODY: [RegExp, Row[]] = [/^SELECT id FROM person_directory WHERE lower\(email\)/, []];

  it('a new person: every field reaches the people directory, Google and the setup email', async () => {
    answers = [NOBODY, [/FROM platform_licenses/, [{ external_id: 'Google-Apps/1010020020' }]]];
    const res = await send('post', '/users', {
      email: 'new@example.test', first_name: 'New', last_name: 'Hire', password_setup_method: 'email_link', alternate_email: 'me@example.net', expiry_hours: 24,
      create_in_google: true, change_password_at_next_login: false, license_id: 'lic-1', secondary_emails: ['second@example.test'], ...PROFILE,
    });
    expect([res.body.error, res.status]).toEqual([undefined, 201]);
    const stored = Object.assign({}, ...store.createPerson.mock.calls.map(([p]: any[]) => p), ...store.updatePerson.mock.calls.map(([, p]: any[]) => p));
    expect(stored).toMatchObject({ first_name: 'New', last_name: 'Hire', alternate_email: 'me@example.net', ...PROFILE });
    expect(gws.createUser).toHaveBeenCalledWith(ORG, expect.objectContaining({
      firstName: 'New', lastName: 'Hire', orgUnitPath: '/Research', changePasswordAtNextLogin: false, secondaryEmails: ['second@example.test'],
    }));
    expect(setupEmail).toHaveBeenCalledWith(PAT, ORG, 'me@example.net', 24, ME);
    expect(sent.find((q) => /FROM platform_licenses/.test(q.sql))?.params).toEqual([ORG, 'lic-1']);
    expect(gws.assignGoogleLicense).toHaveBeenCalledTimes(1);
  });

  /** No link yet, nobody else has these addresses, and the vendors keep the links they are given. */
  const LINKS: Array<[RegExp, Row[]]> = [
    [/^SELECT external_id, email FROM platform_accounts/, []], [/^WITH known AS .*INSERT INTO platform_accounts/s, [{ id: 'pa-1' }]],
  ];

  it('a new person already linked to a platform account', async () => {
    answers = [NOBODY, ...LINKS];
    const res = await send('post', '/users', { email: 'n@example.test', first_name: 'N', last_name: 'H', password_setup_method: 'admin_set', password: 'x'.repeat(12), google_workspace_id: '100009', microsoft_365_id: GUID, confirm_google_workspace_email: PERSON.email, confirm_microsoft_365_email: PERSON.email });
    expect([res.body.error, res.status]).toEqual([undefined, 201]);
    expect(sent.filter((q) => /^WITH known AS .*INSERT INTO platform_accounts/s.test(q.sql)).map((q) => q.params.slice(1, 3))).toEqual([['google_workspace', '100009'], ['microsoft_365', GUID]]);
  });

  it('a change of a person', async () => {
    answers = LINKS;
    await data('put', ON, { first_name: 'Pat', last_name: 'Li', is_active: true, account_purpose: 'person', google_workspace_id: '100001', microsoft_365_id: GUID, confirm_google_workspace_email: PERSON.email, confirm_microsoft_365_email: PERSON.email, ...PROFILE });
    const stored = Object.assign({}, ...store.updatePerson.mock.calls.map(([, p]: any[]) => p));
    expect(stored).toMatchObject({ first_name: 'Pat', last_name: 'Li', ...PROFILE });
    expect(sent.filter((q) => /^WITH known AS .*INSERT INTO platform_accounts/s.test(q.sql)).map((q) => q.params[2])).toEqual(['100001', GUID]);
    const wrong = await send('put', ON, { account_purpose: 'robot' });
    expect([wrong.status, wrong.body.error.message]).toEqual([400, expect.stringMatching(/^account_purpose must be/)]);
  });

  it.each(([
    ['get', ON], ['get', `${ON}/details`], ['get', `${ON}/snapshots`], ['get', `${ON}/activity`], ['get', `${ON}/groups`], ['get', `${ON}/email-settings`], ['get', `${ON}/google-license`],
    ['put', ON, { first_name: 'Pat' }], ['delete', ON], ['patch', `${ON}/status`, { status: 'suspended' }], ['patch', `${ON}/restore`], ['post', `${ON}/reset-password`],
    ['put', `${ON}/role`, { role: 'reader' }], ['post', `/admins/promote/${PAT}`], ['post', `/admins/demote/${PAT}`], ['post', `${ON}/block`, {}],
    ['post', `${ON}/transfer`, { to_person_id: BOSS, applications: ['drive'] }], ['post', `${ON}/reassign-reports`, { mode: 'all_to_one', target_manager_id: BOSS }],
    ['post', `${ON}/email-settings`, {}], ['put', `${ON}/google-license`, { sku_id: 'S' }], ['delete', `${ON}/google-license`, { sku_id: 'S' }],
  ] as Array<[Verb, string, object?]>).map(([verb, path, body = {}]): [Verb, string, object] => [verb, path, body]))('%s %s looks up the person in the address', async (verb, path, body) => {
    await send(verb, path, body);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent[0].params).toContain(PAT);
  });

  it('a person others report to: the refusal names the field to send', async () => {
    answers = [[/WHERE .*reports_to_id = /, [{ id: BOSS, email: 'max@example.test', first_name: 'Max', last_name: 'B' }]]];
    for (const [verb, path, body] of [['delete', ON, {}], ['patch', `${ON}/status`, { status: 'suspended' }]] as const) {
      const res = await send(verb, path, body);
      expect([res.status, res.body.error.message, res.body.error.details?.hint]).toEqual([409, expect.stringContaining('reassign_reports'), expect.stringContaining('reassign_reports')]);
      const wrong = await send(verb, path, { ...body, reassign_reports: { mode: 'x' } });
      expect([wrong.status, wrong.body.error.message]).toEqual([400, 'reassign_reports must be { mode: "all_to_one", target_manager_id } or { mode: "individual", assignments: [{ report_id, new_manager_id }] }']);
    }
    expect((await send('post', `${ON}/reassign-reports`, { mode: 'all_to_one' })).body.error.message).toContain('target_manager_id');
    answers = [];
    expect((await send('delete', ON, { google_action: 'x' })).body.error.message).toMatch(/^google_action must be one of/);
  });

  it('email settings', async () => {
    expect(await data('get', `${ON}/email-settings`)).toEqual({
      person_id: PAT, email: PERSON.email, forwarding: { enabled: true, email_address: 'f@example.test', disposition: 'archive' }, vacation: { enabled: false },
      delegates: [DELEGATE], delegate_count: 7, max_delegates: 25,
    });
    expect(await data('post', `${ON}/email-settings`, {
      forwarding: { enabled: true, forward_to: 'f@example.test' },
      vacation: { enabled: true, subject: 's', message: 'm', restrict_to_contacts: true, restrict_to_domain: true },
      add_delegates: ['a@example.test'], remove_delegates: ['b@example.test'],
    })).toEqual({
      person_id: PAT, email: PERSON.email,
      results: { forwarding: { success: true }, vacation: { success: true }, delegates_added: [{ email: 'a@example.test', success: true }], delegates_removed: [{ email: 'b@example.test', success: true }] },
    });
    expect(JSON.stringify([...securityAudit.log.mock.calls, ...securityAudit.logRequired.mock.calls])).toContain('"forward_to":"f@example.test"');
    expect(gws.setupEmailForwarding).toHaveBeenCalledWith(ORG, LIVE, 'f@example.test', 'leaveInInbox');
    expect(gws.setVacationResponder).toHaveBeenCalledWith(ORG, LIVE, { subject: 's', body: 'm', restrictToContacts: true, restrictToDomain: true });
  });

  it('a Google licence', async () => {
    expect(await data('get', `${ON}/google-license`)).toEqual({ email: PERSON.email, licenses: [LICENCE] });
    const ids = { product_id: 'P', sku_id: 'S' };
    expect(await data('put', `${ON}/google-license`, ids)).toEqual({ email: PERSON.email, ...ids, action: 'assigned' });
    expect(gws.assignGoogleLicense).toHaveBeenCalledWith(ORG, PERSON.email, 'S', 'P');
    expect(await data('delete', `${ON}/google-license?product_id=P&sku_id=S`)).toEqual({ email: PERSON.email, ...ids, action: 'removed' });
    expect(await data('delete', `${ON}/google-license`, ids)).toEqual({ email: PERSON.email, ...ids, action: 'removed' });
    expect(gws.removeGoogleLicense.mock.calls).toEqual([[ORG, PERSON.email, 'S', 'P'], [ORG, PERSON.email, 'S', 'P']]);
    for (const [verb, call] of [['put', gws.assignGoogleLicense], ['delete', gws.removeGoogleLicense]] as const) {
      const none = await send(verb, `${ON}/google-license`, {});
      expect([none.status, none.body.error.message]).toEqual([400, 'sku_id is required']);
      call.mockResolvedValueOnce({ success: false, error: 'no', googleStatus: 412 });
      const no = await send(verb, `${ON}/google-license`, ids);
      expect(no.body.error.details).toEqual({ google_status: 412 });
    }
  });

  it('a block that Google refuses names each step and what it was sent', async () => {
    answers = [[/^SELECT id, email, google_workspace_id FROM person_directory/, [{ id: BOSS, email: 'max@example.test', google_workspace_id: '100003' }]]];
    google.mockResolvedValue({ status: 500, body: {} });
    const res = await send('post', `${ON}/block`, {
      delegate_to: 'dee@example.test', email_forwarding: { enabled: true, forward_to: ['f@example.test'], auto_reply: { enabled: false } },
      data_transfer: { enabled: true, transfer_to: 'max@example.test', items: ['drive'] },
    });
    google.mockResolvedValue({ status: 200, body: { id: 'T-1' } });
    expect(res.body.error.details.failed_steps).toEqual([
      'password_reset', 'sessions_signed_out', 'asps_revoked', 'tokens_revoked', 'delegation_enabled', 'email_forwarding_enabled', 'data_transfer_initiated', 'groups_removed',
    ]);
  });

  it('the GAM parity script creates its person under the names the route takes', () => {
    const script = readFileSync(new URL('../scripts/test-gam-parity.ts', import.meta.url), 'utf8');
    for (const name of ['first_name', 'last_name', 'password_setup_method']) expect(script).toMatch(new RegExp(`^ +${name}: `, 'm'));
  });

  it('mail delegations', async () => {
    expect(await data('get', '/delegations')).toEqual({ delegations: [{ mailbox: LIVE, delegates: [DELEGATE] }], mailboxes_checked: 1, errors: [] });
    const change = { mailbox: PERSON.email, delegate_email: DELEGATE.email };
    expect(await data('post', '/delegations', change)).toEqual(change);
    expect(await data('delete', '/delegations', change)).toEqual(change);
    expect(changeMailDelegation.mock.calls.map((c: any[]) => c.slice(1))).toEqual([['add', PERSON.email, DELEGATE.email], ['remove', PERSON.email, DELEGATE.email]]);
    expect((await send('post', '/delegations', {})).body.error.message).toBe('mailbox and delegate_email are required');
  });

  it('a data transfer', async () => {
    answers = [[/^SELECT id, email, google_workspace_id FROM person_directory/, [{ id: BOSS, email: 'max@example.test', google_workspace_id: '100003' }]]];
    expect(await data('post', `${ON}/transfer`, { to_person_id: BOSS, applications: ['drive'] })).toEqual({
      transfer_id: 'T-1', source_email: PERSON.email, target_email: 'max@example.test', applications: ['drive'], status: 'initiated', message: expect.any(String),
    });
    expect(google).toHaveBeenCalledWith('POST', 'admin/datatransfer/v1/transfers', expect.objectContaining({ oldOwnerUserId: '100001', newOwnerUserId: '100003' }));
    expect((await send('post', `${ON}/transfer`, {})).body.error.message).toBe('to_person_id and applications array are required');
  });
});

describe('a profile field that Helios and Google disagree on', () => {
  const FIELDS: Array<[string, object]> = [
    ['job_title', { job_title_name: 'New' }], // vocabulary-allow: the ownership field's own name
    ['department', { department: 'New' }], ['location', { location: 'New' }], ['manager', { managerEmail: 'New' }],
    ['mobile_phone', { phones: [{ type: 'mobile', value: 'New' }] }], ['work_phone', { phones: [{ type: 'work', value: 'New' }] }],
  ];
  const open = (field: string) => { answers = [[/FROM user_field_drift d/, [{ id: 'd1', user_id: PAT, field, google_workspace_id: '100001', helios_value: 'New', platform_value: 'Other' }]]]; };

  it.each(FIELDS)("%s: Helios's value is sent to Google", async (field, update) => {
    open(field);
    expect(await data('post', '/field-drift/d1/resolve', { keep: 'helios' })).toBeDefined();
    expect(gws.updateUser).toHaveBeenCalledWith(ORG, '100001', update);
  });

  it('the list names its columns', async () => {
    await data('get', '/field-drift');
    expect(sent[0].sql).toContain('SELECT d.id, d.user_id AS person_id, u.email, u.first_name, u.last_name, d.platform, d.field, d.helios_value, d.platform_value, d.owner, d.detected_at, d.last_seen_at FROM');
  });

  it('one recorded under an old field name says so and changes nothing', async () => {
    open('mobilePhone'); // vocabulary-allow: the old name an earlier build stored
    const res = await send('post', '/field-drift/d1/resolve', { keep: 'helios' });
    expect([res.status, res.body.error.message]).toEqual([expect.any(Number), expect.stringContaining('unknown field')]);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect([gws.updateUser.mock.calls, sent.filter((q) => /^UPDATE/.test(q.sql))]).toEqual([[], []]);
  });
});

describe('every reply has the snake_case names', () => {
  it('sync status', async () => {
    const row: Row = { last_sync_at: T, sync_status: 'completed', sync_error: null, platform_account_count: '4' };
    answers = [[/organization_modules om/, [row]], [/ms_credentials/, [row]]];
    const platform: Row = { last_sync: T, platform_account_count: 4, state: 'completed', error: null };
    expect(await data('get', '/sync-status')).toEqual({
      google: platform, microsoft: platform, server_time: expect.any(String),
      schedule: expect.objectContaining({ needs_saving: false, interval_seconds: 900, auto_sync_enabled: true, scheduled: true, next_sync_at: T }),
    });
  });

  it('counts by role', async () => {
    answers = [[/COUNT\(/i, [{ count: '2', role: 'user', employment_type_name: 'Full time' }]]];
    expect(await data('get', '/users/stats')).toEqual({ total: 2, by_role: expect.any(Object), by_employee_type: { 'Full time': 2 }, managers: 2, orphans: 2 });
  });

  it('the state of a person', async () => {
    expect(await data('patch', `${ON}/status`, { status: 'active' })).toMatchObject({ person_id: PAT, status: 'active', is_active: true });
  });

  it('activity, groups and snapshots are read under these names', async () => {
    await data('get', `${ON}/activity`);
    await data('get', `${ON}/groups`);
    await data('get', `${ON}/snapshots`);
    const sql = sent.map((q) => q.sql).join(' ');
    expect(sql).toContain("'org_unit_path', snapshot");
    for (const name of ['ip_address', 'actor_email', 'actor_name', 'actor_first_name', 'actor_last_name', 'external_id', 'member_count', 'membership_source', 'group_type']) {
      expect(sql).toMatch(new RegExp(` as "?${name}"?[ ,]`));
    }
    expect(sql).not.toMatch(/ as "?[a-z]+[A-Z]/);
  });

  it.each([['sent', 200], ['queued', 202]])('a reset link that is %s', async (state, status) => {
    answers = [[/alternate_email/, [{ ...PERSON, alternate_email: 'me@example.net' }]]];
    setupEmail.mockResolvedValue({ state, queueId: 'q' });
    const res = await send('post', `${ON}/reset-password`);
    expect([res.status, res.body.data]).toEqual([status, { email_state: state, message: expect.any(String) }]);
  });

  it('deleted people are in the list only when asked for', async () => {
    const where = async (search: string) => {
      sent.length = 0;
      await data('get', `/users${search}`);
      return sent.map((q) => q.sql).join(' ');
    };
    expect(await where('')).toMatch(/status != 'deleted'/);
    expect(await where('?include_deleted=true')).not.toMatch(/status != 'deleted'/);
  });
});

describe('an old name is refused', () => {
  const PERSON_FIELDS: Record<string, string> = {
    firstName: 'first_name', lastName: 'last_name', organizationalUnit: 'organizational_unit', employeeId: 'employee_id', startDate: 'start_date', endDate: 'end_date',
    workPhoneExtension: 'work_phone_extension', preferredLanguage: 'preferred_language', googleWorkspaceId: 'google_workspace_id', microsoft365Id: 'microsoft_365_id',
    githubUsername: 'github_username', slackUserId: 'slack_user_id', jumpcloudUserId: 'jumpcloud_user_id', associateId: 'associate_id',
  };
  const REASSIGN: Array<[object, string, string]> = [
    [{ targetManagerId: BOSS }, 'targetManagerId', 'target_manager_id'],
    [{ assignments: [{ report_id: PAT }, { reportId: PAT }] }, 'reportId', 'report_id'],
    [{ assignments: [{ newManagerId: BOSS }] }, 'newManagerId', 'new_manager_id'],
  ];
  const top = (verb: Verb, path: string, names: Record<string, string>): Array<[Verb, string, object, string, string]> =>
    Object.entries(names).map(([old, name]) => [verb, path, { [old]: 'x' }, old, name]);
  const OLD: Array<[Verb, string, object, string, string]> = [
    ...top('put', '/sync-settings', { intervalSeconds: 'interval_seconds', autoSyncEnabled: 'auto_sync_enabled', deletionDefault: 'deletion_default', fieldOwnership: 'field_ownership' }),
    ...Object.entries({ jobTitle: 'job_title', mobilePhone: 'mobile_phone', workPhone: 'work_phone' }) // vocabulary-allow: the old names, quoted to refuse them
      .map(([old, name]): [Verb, string, object, string, string] => ['put', '/sync-settings', { field_ownership: { [old]: 'google' } }, old, name]),
    ...top('post', '/users', {
      ...PERSON_FIELDS, alternateEmail: 'alternate_email', passwordSetupMethod: 'password_setup_method', expiryHours: 'expiry_hours', createInGoogle: 'create_in_google',
      createInMicrosoft: 'create_in_microsoft', changePasswordAtNextLogin: 'change_password_at_next_login', licenseId: 'license_id', secondaryEmails: 'secondary_emails',
    }),
    ...top('put', ON, { ...PERSON_FIELDS, isActive: 'is_active', accountPurpose: 'account_purpose' }),
    ...top('delete', ON, { googleAction: 'google_action', reassignReports: 'reassign_reports' }),
    ...top('patch', `${ON}/status`, { reassignReports: 'reassign_reports' }),
    ...REASSIGN.flatMap(([body, old, name]): Array<[Verb, string, object, string, string]> => [
      ['delete', ON, { reassign_reports: body }, old, name], ['patch', `${ON}/status`, { reassign_reports: body }, old, name], ['post', `${ON}/reassign-reports`, body, old, name],
    ]),
    ...top('post', `${ON}/block`, { delegateTo: 'delegate_to', emailForwarding: 'email_forwarding', dataTransfer: 'data_transfer' }),
    ['post', `${ON}/block`, { email_forwarding: { forwardTo: ['x'] } }, 'forwardTo', 'forward_to'],
    ['post', `${ON}/block`, { email_forwarding: { autoReply: {} } }, 'autoReply', 'auto_reply'],
    ['post', `${ON}/block`, { data_transfer: { transferTo: 'x' } }, 'transferTo', 'transfer_to'],
    ...top('post', `${ON}/transfer`, { toUserId: 'to_person_id' }),
    ...top('post', `${ON}/email-settings`, { addDelegates: 'add_delegates', removeDelegates: 'remove_delegates' }),
    ['post', `${ON}/email-settings`, { forwarding: { forwardTo: 'x' } }, 'forwardTo', 'forward_to'],
    ['post', `${ON}/email-settings`, { vacation: { restrictToContacts: true } }, 'restrictToContacts', 'restrict_to_contacts'],
    ['post', `${ON}/email-settings`, { vacation: { restrictToDomain: true } }, 'restrictToDomain', 'restrict_to_domain'],
    ...(['put', 'delete'] as const).flatMap((verb) => top(verb, `${ON}/google-license`, { skuId: 'sku_id', productId: 'product_id' })),
    ...(['post', 'delete'] as const).flatMap((verb) => top(verb, '/delegations', { delegateEmail: 'delegate_email' })),
  ];
  const refusedAs = async (call: () => request.Test, old: string, name: string) => {
    const res = await call();
    expect([res.status, res.body.error]).toEqual([400, expect.objectContaining({ code: 'invalid_request', message: `${old} is no longer accepted; use ${name}.` })]);
    expect([sent, store.updatePerson.mock.calls, store.deletePerson.mock.calls]).toEqual([[], [], []]);
    for (const [who, status] of [['signed-out', 401], ['not-allowed', 403]] as const) {
      refused = who;
      const other = await call();
      expect([other.status, JSON.stringify(other.body)]).toEqual([status, expect.not.stringContaining(name)]);
    }
  };
  it.each(OLD)('%s %s %j', (verb, path, body, old, name) => refusedAs(() => send(verb, path, body), old, name));

  it.each<[Verb, string, string, string]>([
    ['get', '/users?includeDeleted=true', 'includeDeleted', 'include_deleted'],
    ['get', '/users/details?includeDeleted=true', 'includeDeleted', 'include_deleted'],
    ['delete', `${ON}/google-license?skuId=S`, 'skuId', 'sku_id'],
    ['delete', `${ON}/google-license?productId=P`, 'productId', 'product_id'],
  ])('%s %s', (verb, path, old, name) => refusedAs(() => send(verb, path), old, name));
});

describe('first-run setup', () => {
  const NEW = { organization_name: 'Acme', organization_domain: 'acme.test', admin_email: 'a@acme.test', admin_password: 'x'.repeat(12), admin_first_name: 'Ada', admin_last_name: 'Admin' };

  it('its state', async () => {
    answers = [[/COUNT/, [{ count: '1' }]]];
    expect(await data('get', '/setup/status')).toEqual({ is_setup_complete: true, has_organization: true, has_admin: true });
  });

  it('the old name of the token is refused; the other old names only with a valid token', async () => {
    answers = [[/./, []]];
    const token = setupTokenStore.initialize(true)!;
    try {
      const old = await send('post', '/setup', { ...NEW, setupToken: token });
      expect([old.status, old.body.error.message]).toEqual([400, 'setupToken is no longer accepted; use setup_token.']);
      for (const [name, value] of Object.entries(NEW)) {
        const was = name.replace(/_([a-z])/g, (_m, c) => c.toUpperCase());
        const body: Row = { ...NEW, [was]: value };
        delete body[name];
        const refusal = await send('post', '/setup', { ...body, setup_token: token });
        expect([refusal.status, refusal.body.error.message]).toEqual([400, `${was} is no longer accepted; use ${name}.`]);
        expect((await send('post', '/setup', { ...body, setup_token: 'wrong' })).status).toBe(403);
        const missing: Row = { ...NEW, setup_token: token };
        delete missing[name];
        expect((await send('post', '/setup', missing)).body.error.message).toBe('All fields are required');
      }
    } finally {
      setupTokenStore.destroy();
    }
  });
});
