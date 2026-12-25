/**
 * The security routes take and send snake_case fields only: what the screens
 * send is read, a request under an old name is refused with 400 and the new
 * name, and every reply has exactly the field names listed here.
 *
 * The real routers and services run; Google is a stand-in, and the database is
 * one that answers every column they read. The same reads against a real
 * database are in db/security-lists-on-core.db.test.ts and
 * db/self-service-lists-on-core.db.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

type Row = Record<string, any>;

const ORG = '00000000-0000-4000-8000-000000000001';
const ID = '40000000-0000-4000-8000-000000000001';
const P = '40000000-0000-4000-8000-000000000003';
const AT = new Date('2026-12-01T00:00:00Z');
const PAT = 'pat@example.test';
const APP = 'app-1.apps.googleusercontent.com';

/** One row with every column these routes read. */
const ROW: Row = {
  id: ID, organization_id: ORG, email: PAT, user_email: PAT, user_id: P, first_name: 'Pat', last_name: 'Lee', domain: 'example.test',
  total_users: '2', enrolled_users: '1', not_enrolled_users: '1', enrollment_percentage: '50', is_enrolled_2sv: true, is_enforced_2sv: true, last_login_time: AT, last_sign_in_at: AT,
  is_enrolled: true, name: 'Laptop', client_id: APP, display_name: 'Example Meetings', scopes: ['openid'], risk_level: 'high', person_count: 2,
  first_seen_at: AT, last_seen_at: AT, synced_at: AT, native_app: false, last_time_used: AT, total: '1', total_grants: '2', count: '1',
  last_success_at: AT, last_attempt_at: AT, last_error: 'x', covered_from: AT, truncated: false, last_error_kind: 'error',
  app_name: 'Example Meetings', actor_email: PAT, reason: 'SCOPE_BLOCK', first_at: AT, last_at: AT,
  event_type: 'share.revoked', severity: 'info', title: 'Share removed', description: 'Removed', details: { fileId: 'f1' }, source: 'helios',
  acknowledged: true, acknowledged_by: P, acknowledged_at: AT, created_at: AT, updated_at: AT,
  login_timestamp: AT, login_type: 'google_password', ip_address: '203.0.113.7', is_suspicious: false, is_successful: true, failure_reason: 'none',
  country_code: 'CA', country_name: 'Canada', city: 'Calgary', region: 'Alberta', latitude: '51', longitude: '-114', login_count: '4', unique_users: '2', suspicious_count: '1',
  created_by_email: 'ada@example.test', search_by: 'message_id', search_value: '<x@example.test>', date_from: '2026-12-01', date_to: '2026-12-02', status: 'completed',
  mailboxes_searched: 1, mailboxes_failed: 0, match_count: 1, error_message: 'none', mailbox: PAT, gmail_message_id: 'g1', rfc822_message_id: '<x@example.test>',
  sender: 'a@example.test', subject: 'Invoice', message_date: 'Mon', state: 'found', trashed_at: AT, restored_at: AT,
  revealed_at: AT, cleared_at: null,
  key: 'security.events', category: 'security', enabled: true, is_enabled: true,
};
/** What the app register reads from Google's log: a setting, a decision and a request. */
const EVENTS: Row[] = [
  { event_name: 'CHANGE_UNCONFIGURED_APPS_ACCESS', new_value: "Don't Allow" },
  { event_name: 'CHANGE_APP_ACCESS', client_id: APP, app_name: 'Example Meetings', new_value: 'Limited' },
  { event_name: 'request', client_id: APP, app_name: 'Example Meetings', scopes: ['openid'], scope_risk: { openid: 'LOW' } },
].map((e, i) => ({ id: `e${i}`, source: 'admin', occurred_at: AT, actor_email: PAT, org_unit: 'Example Org', ...e }));

const sent: Array<{ sql: string; params: any[] }> = [];
const query = async (text: string, params: any[] = []): Promise<{ rows: Row[]; rowCount: number }> => {
  const sql = text.replace(/\s+/g, ' ').trim();
  sent.push({ sql, params });
  if (/scope_risk/.test(sql)) return { rows: EVENTS, rowCount: EVENTS.length };
  return { rows: [selected(sql)], rowCount: 1 };
};
/** The columns a statement asks for, under the names it gives them. One it cannot tell (SELECT *) gets the whole row. */
function selected(sql: string): Row {
  let depth = 0;
  let item = '';
  let items: string[] = [];
  let reading = false;
  for (const [token] of sql.matchAll(/'[^']*'|\w+|\S| /g)) {
    if (token === '(') depth++;
    if (token === ')') depth--;
    if (depth === 0 && /^(SELECT|RETURNING)$/i.test(token)) { reading = true; items = []; item = ''; continue; }
    if (depth === 0 && reading && (/^FROM$/i.test(token) || token === ',')) { items.push(item); item = ''; reading = token === ','; continue; }
    if (reading) item += token;
  }
  if (reading) items.push(item);
  const names = items.map((one) => one.trim().match(/(\w+)"?$/)?.[1]);
  return names.length && names.every(Boolean) ? Object.fromEntries(names.map((name) => [name, ROW[name!]])) : { ...ROW };
}
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction: async (work: () => Promise<unknown>) => work() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../lib/auth.js', () => ({ reloadAuth: async (): Promise<void> => undefined }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { track: async (): Promise<void> => undefined } }));
const audited: Row[] = [];
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  AuditActions: {}, securityAudit: { log: async (e: Row) => { audited.push(e); return 'a'; }, logRequired: async (e: Row) => { audited.push(e); return 'a'; } },
}));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: {
    listPolicies: async () => ({ success: false, policies: [] as unknown[], errorKind: 'scope_missing', error: 'refused' }),
    getOrgUnitTree: async () => ({ success: true, rootName: 'Example Org', childNames: [] as string[] }),
  },
}));
jest.unstable_mockModule('../services/login-activity-sync.service.js', () => ({
  loginActivitySync: { pull: async () => ({ success: true, fetched: 2, stored: 2, geoEnriched: 1, errors: 0, unread: null as null }) },
}));
let permissions = ['admin:full'];
const session = (req: any, _res: any, next: any) => {
  req.user = { userId: P, email: 'ada@example.test', organizationId: ORG, permissions };
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({ requireAuth: session, authenticateToken: session }));

process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
process.env.EMAIL_ENCRYPTION_KEY = randomBytes(32).toString('hex');
process.env.PUBLIC_URL = 'https://helios.example.test';

/** Google, as each service reaches it. */
const drive = {
  files: {
    list: async () => ({ data: { files: [{
      id: 'f1', name: 'Payroll', mimeType: 'text/plain', webViewLink: 'https://drive.example.test/f1', owners: [{ emailAddress: PAT }],
      permissions: [{ id: 'p1', type: 'user', role: 'reader', emailAddress: 'friend@gmail.com' }],
    }] } }),
    get: async () => ({ data: {
      id: 'f1', name: 'Payroll', mimeType: 'text/plain', webViewLink: 'https://drive.example.test/f1', owners: [{ emailAddress: PAT, displayName: 'Pat' }],
      permissions: [{ id: 'p1', type: 'user', role: 'reader', emailAddress: 'friend@gmail.com', domain: 'gmail.com', displayName: 'Friend' }],
    } }),
  },
  permissions: { get: async () => ({ data: { type: 'user', role: 'reader', emailAddress: 'friend@gmail.com' } }), delete: jest.fn(async (_args: Row): Promise<object> => ({})) },
};
const driveOwners: string[] = [];
const { driveSharingAuditService } = await import('../services/drive-sharing-audit.service.js');
Object.assign(driveSharingAuditService, {
  getCredentials: async () => ({}), getAdminEmail: async () => 'admin@example.test', getInternalDomains: async () => new Set(['example.test']),
  createDriveClient: () => drive, getDriveClient: async () => drive,
  createUserDriveClient: async (_org: string, _creds: unknown, owner: string) => { driveOwners.push(owner); return drive; },
});
const { mailSearchService } = await import('../services/mail-search.service.js');
const box = {
  list: async () => ({ ids: ['g1'], more: false }), headers: async () => ({ from: 'a', subject: 'b', date: 'c', messageId: 'd' }),
  trash: async (): Promise<void> => undefined, untrash: async (): Promise<void> => undefined,
};
Object.assign(mailSearchService, { google: {
  credentials: async () => ({ creds: {}, adminEmail: 'admin@example.test' }), scopeGranted: async () => true, mailboxes: async () => [PAT], mailbox: async () => box,
} });
const { oauthTokenSyncService } = await import('../services/oauth-token-sync.service.js');
Object.assign(oauthTokenSyncService, { getAdminClient: async () => ({ admin: { tokens: { list: async (): Promise<object> => ({ data: { items: [] } }), delete: async () => ({}) } } }) });
const { appAccessActivitySync } = await import('../services/app-access-activity-sync.service.js');
Object.assign(appAccessActivitySync, { runPull: async () => ({ success: true, fetched: 3, stored: 1, truncated: false }) });

const { encryptConfig } = await import('@obilabs/email');
const { emailEnvelopeKeys } = await import('../lib/email-envelope-key.js');
Object.assign(ROW, { secret_envelope: encryptConfig({ clientSecret: 's' }, emailEnvelopeKeys()), service_account_key: JSON.stringify({ project_id: 'p-1' }) });

const S = '/organization/security';
const X = '/external-sharing';
const M = '/email-security';
const L = '/login-activity';
const I = '/initial-passwords';
const G = '/settings/google-sign-in';
const app = express();
app.use(express.json());
app.use(session);
for (const [path, file] of [
  ['/organization/security-events', 'security-events'], [S, 'security'], [X, 'external-sharing'], [M, 'email-security'],
  [L, 'login-activity'], [I, 'initial-passwords'], [G, 'google-sign-in-settings'],
]) app.use(`/api/v1${path}`, (await import(`../routes/${file}.routes.js`)).default);

type Verb = 'get' | 'post' | 'put' | 'delete';
const send = (verb: Verb, path: string, body?: object) => {
  const call = request(app)[verb](`/api/v1${path}`);
  return body ? call.send(body) : call;
};
/** The names that hold a value in a reply's data, however deep, sorted (a column that was not read is null or missing). */
function namesOf(value: unknown): string[] {
  const all = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.flatMap(all);
    if (!v || typeof v !== 'object') return [];
    return Object.entries(v).flatMap(([key, inner]) => (inner === null ? [] : [key, ...all(inner)]));
  };
  return [...new Set(all(value))].sort();
}

beforeEach(() => {
  jest.restoreAllMocks();
  sent.length = 0;
  audited.length = 0;
  driveOwners.length = 0;
  drive.permissions.delete.mockClear();
  permissions = ['admin:full'];
});

const CLIENT_FILE = JSON.stringify({ web: { client_id: APP, client_secret: 's', project_id: 'p-1', redirect_uris: ['https://elsewhere.example.test'] } });
const SHARE = { file_id: 'f1', permission_id: 'p1', owner_email: PAT };
const SHARE_NAMES = 'file_id file_name file_type is_personal_account permission_id risk_level role share_type shared_by_email shared_with web_view_link';
const JOB = 'created_at created_by_email date_from date_to error_message id mailboxes_failed mailboxes_searched match_count search_by search_value status truncated';
const COPIES = 'gmail_message_id job last_error mailbox matches message_date restored_at rfc822_message_id sender state subject trashed_at';
const POSTURE = 'app_decisions app_name at blocked_attempts by by_org_unit changed_at changed_by checked_from client_id covered_from first_at last_at last_attempt_at last_error '
  + 'last_success_at org_unit policy_check posture pull raw_value reason requested_at requester requests root_confirmed scope scope_risk scopes source status truncated value';
const plus = (...lists: string[]) => [...new Set(lists.join(' ').split(' '))].sort().join(' ');

/** Every converted route: what it answers now. */
const REPLIES: Array<[Verb, string, object | undefined, string]> = [
  ['get', `${S}/2fa-status`, undefined, 'email enrolled first_name is_enrolled_2sv last_name last_sign_in_at not_enrolled people percentage summary total'],
  ['get', `${S}/unified-2fa`, undefined, 'by_source email enrolled first_name google helios is_enforced is_enrolled last_name m365 not_enrolled people percentage source summary total updated_at'],
  ['get', `${S}/unified-2fa/${PAT}`, undefined, 'all_enrolled any_enrolled email is_enforced is_enrolled source sources updated_at'],
  ['get', `${S}/2fa-status/${PAT}`, undefined, 'email is_enforced is_enrolled two_factor'],
  ['get', `${S}/oauth-apps`, undefined, 'client_id display_name first_seen_at last_seen_at person_count risk_level scopes'],
  ['get', `${S}/oauth-apps/${APP}/users`, undefined, 'email scopes synced_at'],
  ['delete', `${S}/oauth-apps/${APP}`, undefined, 'complete failed_count not_revoked revoked_count'],
  ['post', `${S}/oauth-apps/sync`, undefined, 'apps_found complete errors processed_person_count tokens_processed'],
  ['get', `${S}/users/${PAT}/oauth-tokens`, undefined, 'client_id display_name id last_time_used native_app scopes synced_at'],
  ['delete', `${S}/users/${PAT}/oauth-tokens/${APP}`, undefined, 'client_id email revoked'],
  ['get', `${S}/users/${PAT}/security`, undefined, 'all_enrolled any_enrolled client_id connected_apps count created_at devices display_name email google helios id is_enforced is_enrolled last_time_used name native_app passkeys scopes two_factor updated_at'],
  ['get', `${S}/app-access/summary`, undefined, plus(POSTURE, 'access age_days count current openid person_email accessed_apps cloud_identity_api configured_apps domain_wide_delegation google_settings guide_id links pending_review policy_scope')],
  ['post', `${S}/app-access/sync`, undefined, 'count error error_kind fetched policy stored success truncated'],
  ['get', '/organization/security-events', undefined, 'acknowledged acknowledged_at acknowledged_by created_at description details event_type fileId id severity source title user_email user_id'],
  ['get', L, undefined, 'city country_code country_name failure_reason id ip_address is_successful is_suspicious latitude login_timestamp login_type longitude region user_email'],
  ['get', `${L}/map`, undefined, 'code countries end last_sign_in_at latitude login_count longitude name period person_count start suspicious_count'],
  ['get', `${L}/stats`, undefined, 'attribution available locations logins_24h reason suspicious_logins_7d text total_logins_7d unique_countries_7d url'],
  ['post', `${L}/sync`, undefined, 'errors fetched geo_enriched stored succeeded'],
  ['get', `${M}/status`, undefined, 'connected scope scope_granted'],
  ['get', `${M}/searches`, undefined, JOB],
  ['post', `${M}/searches`, { search_by: 'message_id', value: '<x@example.test>' }, plus(JOB, COPIES)],
  ['get', `${M}/searches/${ID}`, undefined, plus(JOB, COPIES)],
  ['post', `${M}/searches/${ID}/trash`, { match_ids: [ID], reason: 'phishing' }, plus(JOB, COPIES, 'failed moved')],
  ['post', `${M}/searches/${ID}/restore`, { match_ids: [ID], reason: 'mistake' }, plus(JOB, COPIES, 'failed moved')],
  ['post', `${X}/scan`, { max_files: 10 }, plus(SHARE_NAMES, 'accounts_not_scanned accounts_scanned high_risk_files last_scan_at low_risk_files medium_risk_files shared_with_anyone '
    + 'shared_with_external_domains shared_with_personal_accounts shares summary total_files total_shared_externally truncated')],
  ['get', `${X}/risk/medium`, undefined, plus(SHARE_NAMES, 'accounts_not_scanned shares truncated')],
  ['get', `${X}/file/f1`, undefined, 'display_name domain email email_address id is_external mime_type name owners permissions role type web_view_link'],
  ['post', `${X}/revoke`, SHARE, 'file_id permission_id revoked'],
  ['post', `${X}/bulk-revoke`, { shares: [SHARE] }, 'failure_count file_id permission_id results succeeded success success_count'],
  ['get', I, undefined, 'created_at email revealed_at'],
  ['get', G, undefined, 'client_id on project_id redirect_uri source updated_at'],
  ['put', G, { file: CLIENT_FILE }, 'client_id on project_id redirect_uri source updated_at warning'],
  ['delete', G, undefined, 'client_id on project_id redirect_uri source updated_at'],
];

describe('every reply has the snake_case names', () => {
  it.each(REPLIES)('%s %s', async (verb, path, body, names) => {
    const res = await send(verb, path, body);
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(namesOf(res.body.data).join(' ')).toBe(names);
  });
});

describe('what the screens send is read', () => {
  it('the connected apps are filtered and sorted by what the query names', async () => {
    const sortedBy = async (query: string) => {
      sent.length = 0;
      expect((await send('get', `${S}/oauth-apps?${query}`)).status).toBe(200);
      const list = sent.find((q) => /ORDER BY/.test(q.sql))!;
      return [list.sql.match(/ORDER BY (\w+ \w+)/)![1], list.params.slice(1, -2)];
    };
    expect(await sortedBy('sort_by=person_count&sort_order=desc&limit=500')).toEqual(['person_count DESC', []]);
    expect(await sortedBy('sort_by=last_seen_at&sort_order=asc&risk_level=high')).toEqual(['last_seen_at ASC', ['high']]);
    expect(await sortedBy('sort_by=name')).toEqual(['display_name DESC', []]);
    const asked = jest.spyOn(oauthTokenSyncService, 'getConnectedApps');
    await send('get', `${S}/oauth-apps?sort_by=person_count`);
    expect(asked).toHaveBeenCalledWith(ORG, expect.objectContaining({ sortBy: 'userCount' }));
    // An unknown value still sorts by the default.
    expect(await sortedBy('sort_by=toString')).toEqual(['person_count DESC', []]);
  });

  it('the two-factor list is filtered by who is enrolled', async () => {
    const listed = async (filter: string) => (await send('get', `${S}/2fa-status?filter=${filter}`)).body.data.people.length;
    expect([await listed('enrolled'), await listed('not-enrolled'), await listed('all')]).toEqual([1, 0, 1]);
  });

  it('the app in the path is the one read and revoked, and both audit rows share one request id', async () => {
    await send('get', `${S}/oauth-apps/${APP}/users`);
    expect(sent[0].params).toEqual([ORG, APP, 101, 0]);
    await send('delete', `${S}/oauth-apps/${APP}`);
    await send('delete', `${S}/users/${PAT}/oauth-tokens/${APP}`);
    expect(audited.map((a) => [a.targetType, a.targetIdentifier, a.outcome, a.actorId, a.organizationId])).toEqual([
      ['oauth_app', APP, 'success', P, ORG], ['oauth_app', APP, 'success', P, ORG],
      ['oauth_token', PAT, 'success', P, ORG], ['oauth_token', PAT, 'success', P, ORG],
    ]);
    expect(audited[2].changesBefore).toEqual({ clientId: APP });
    expect(audited[0].requestId).toBe(audited[1].requestId);
    expect(audited[2].requestId).toBe(audited[3].requestId);
    expect(audited[2].requestId).not.toBe(audited[0].requestId);
  });

  it("a person's two sign-ins keep their own state and date", async () => {
    const later = '2026-12-05T00:00:00.000Z';
    const before = { is_enrolled: ROW.is_enrolled, updated_at: ROW.updated_at };
    Object.assign(ROW, { is_enrolled: false, updated_at: new Date(later) });
    const [one, all] = [(await send('get', `${S}/users/${PAT}/security`)).body.data, (await send('get', `${S}/unified-2fa/${PAT}`)).body.data];
    Object.assign(ROW, before);
    const google = { is_enrolled: true, is_enforced: true, updated_at: AT.toISOString() };
    expect(one.two_factor).toEqual({ helios: { is_enrolled: false, updated_at: later }, google, any_enrolled: true, all_enrolled: false });
    expect(all).toEqual({ email: PAT, any_enrolled: true, all_enrolled: false, sources: [{ source: 'helios', is_enrolled: false, updated_at: later }, { source: 'google', ...google }] });
    expect((await send('get', `${S}/users/${PAT}/security`)).body.data.two_factor).toMatchObject({ any_enrolled: true, all_enrolled: true });
    // Without the joined status, Google's own answer is still shown.
    jest.spyOn(oauthTokenSyncService, 'getUserUnified2FAStatus').mockResolvedValueOnce(null);
    expect((await send('get', `${S}/users/${PAT}/security`)).body.data.two_factor).toEqual({ helios: null, google: { is_enrolled: true, is_enforced: true }, any_enrolled: false, all_enrolled: false });
  });

  it("the app register's links are the addresses Google uses", async () => {
    const { links } = (await send('get', `${S}/app-access/summary`)).body.data;
    expect([links.pending_review, links.accessed_apps, links.configured_apps]).toEqual(
      ['pendingReviewApps', 'apps', 'configuredApps'].map((tab) => `https://admin.google.com/ac/owl/list?tab=${tab}`));
  });

  it('a mail search keeps the kind, the value and the dates it was given', async () => {
    const body = { search_by: 'message_id', value: '<x@example.test>', date_from: '2026-12-01', date_to: '2026-12-02' };
    expect((await send('post', `${M}/searches`, body)).status).toBe(200);
    const insert = sent.find((q) => /INSERT INTO mail_search_jobs/.test(q.sql))!;
    // The column has its own word for a Message-ID search.
    expect(insert.params.slice(3, 7)).toEqual(['messageId', '<x@example.test>', '2026-12-01', '2026-12-02']);
    expect(audited[0].changesAfter).toMatchObject({ searchBy: 'messageId', dateFrom: '2026-12-01', dateTo: '2026-12-02' });
    expect(audited[0].actorId).toBe(P);
    sent.length = 0;
    await send('post', `${M}/searches`, { search_by: 'sender', value: 'a@example.test' });
    expect(sent.find((q) => /INSERT INTO mail_search_jobs/.test(q.sql))!.params.slice(3, 7)).toEqual(['sender', 'a@example.test', null, null]);
  });

  it('a stored search is read back in the words of the API', async () => {
    await send('get', `${M}/searches`);
    expect(sent[0].sql).toContain("CASE search_by WHEN 'messageId' THEN 'message_id' ELSE search_by END AS search_by");
    expect(sent[0].sql).toContain("to_char(date_from, 'YYYY-MM-DD') AS date_from, to_char(date_to, 'YYYY-MM-DD') AS date_to");
  });

  it('Mail Search says when Google is not connected, and when it could not check', async () => {
    const google = (mailSearchService as any).google;
    jest.spyOn(google, 'credentials').mockResolvedValueOnce(null as never);
    expect((await send('get', `${M}/status`)).body.data).toEqual({ connected: false, scope_granted: null, scope: expect.any(String) });
    jest.spyOn(google, 'scopeGranted').mockRejectedValueOnce(new Error('no answer') as never);
    expect((await send('get', `${M}/status`)).body.data).toEqual({ connected: true, scope_granted: null, scope: expect.any(String) });
  });

  it.each<['trash' | 'restore', 'trash' | 'untrash']>([['trash', 'trash'], ['restore', 'untrash']])('only the chosen copies are moved: %s', async (move, call) => {
    const moved = jest.spyOn(box, call);
    await send('post', `${M}/searches/${ID}/${move}`, { match_ids: [P], reason: 'phishing' });
    expect(moved.mock.calls).toEqual([['g1']]);
    expect(audited[0].changesAfter).toMatchObject({ gmailMessageIds: [`${PAT}:g1`] });
    expect(sent.some((q) => Array.isArray(q.params[1]) && q.params[1].includes(P))).toBe(true);
  });

  it('a scan stays in the folder and the shared drive it was given', async () => {
    const list = jest.spyOn(drive.files, 'list');
    await send('post', `${X}/scan`, { folder_id: 'folder-1', shared_drive_id: 'drive-1', max_files: 1 });
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ q: "trashed = false and 'folder-1' in parents", corpora: 'drive', driveId: 'drive-1' }));
    list.mockResolvedValueOnce({ data: { files: [{ id: 'a' }, { id: 'b' }] } } as any);
    expect((await send('post', `${X}/scan`, { max_files: 1 })).body.data.summary).toMatchObject({ total_files: 1, truncated: true });
  });

  it('the file in the path is the one read', async () => {
    const get = jest.spyOn(drive.files, 'get');
    await send('get', `${X}/file/f7`);
    expect(get).toHaveBeenCalledWith(expect.objectContaining({ fileId: 'f7' }));
  });

  it('a scan counts each kind of share under its own name, and an export has every column', async () => {
    const shares = [
      { id: 'p1', type: 'anyone', role: 'reader' }, { id: 'p2', type: 'domain', role: 'reader', domain: 'partner.example' },
      { id: 'p3', type: 'user', role: 'writer', emailAddress: 'a@gmail.com' }, { id: 'p4', type: 'user', role: 'reader', emailAddress: 'b@gmail.com' },
    ];
    jest.spyOn(drive.files, 'list').mockResolvedValue({ data: { files: [
      { id: 'f1', name: 'Payroll', mimeType: 'text/plain', webViewLink: 'https://drive.example.test/f1', owners: [{ emailAddress: PAT }], permissions: shares },
    ] } } as any);
    expect((await send('post', `${X}/scan`, {})).body.data.summary).toMatchObject({
      total_files: 1, total_shared_externally: 4, shared_with_external_domains: 1, shared_with_personal_accounts: 2, shared_with_anyone: 1,
      high_risk_files: 1, medium_risk_files: 2, low_risk_files: 1,
    });
    expect((await send('post', `${X}/export`, {})).text.split('\n').slice(1)).toEqual([
      `"Payroll",text/plain,Anyone with link,anyone,reader,No,high,${PAT},https://drive.example.test/f1`,
      `"Payroll",text/plain,partner.example,domain,reader,No,low,${PAT},https://drive.example.test/f1`,
      `"Payroll",text/plain,a@gmail.com,user,writer,Yes,medium,${PAT},https://drive.example.test/f1`,
      `"Payroll",text/plain,b@gmail.com,user,reader,Yes,medium,${PAT},https://drive.example.test/f1`,
    ]);
  });

  it('the accounts a scan could not read are named, also for one risk level', async () => {
    const accounts_not_scanned = [{ email: 'sam@example.test', reason: 'Account is suspended' }];
    jest.spyOn(driveSharingAuditService, 'scanForExternalSharing').mockResolvedValue({ success: true, shares: [], summary: { accounts_not_scanned, truncated: true } } as any);
    expect((await send('get', `${X}/risk/high`)).body.data).toEqual({ shares: [], accounts_not_scanned, truncated: true });
  });

  it('a share is removed from the file and the holder named, as the owner', async () => {
    await send('post', `${X}/revoke`, SHARE);
    await send('post', `${X}/bulk-revoke`, { shares: [SHARE] });
    expect(drive.permissions.delete.mock.calls.map(([args]) => [args.fileId, args.permissionId])).toEqual([['f1', 'p1'], ['f1', 'p1']]);
    expect(driveOwners).toEqual([PAT, PAT]);
    expect(audited.map((a) => a.actorId)).toEqual([P, P, P, P]);
    for (const [path, body] of [['revoke', { file_id: 'f1' }], ['bulk-revoke', { shares: [{ permission_id: 'p1' }] }]] as const) {
      const res = await send('post', `${X}/${path}`, body);
      expect([res.status, res.body.error.message]).toEqual([400, expect.stringContaining('file_id and permission_id')]);
    }
  });

  it('an export holds the level asked for, or every share', async () => {
    const rows = async (body: object) => (await send('post', `${X}/export`, body)).text.trim().split('\n').length - 1;
    expect([await rows({ risk_level: 'medium' }), await rows({ risk_level: 'low' }), await rows({})]).toEqual([1, 0, 1]);
    expect((await send('post', `${X}/export`, {})).text).toContain('"Payroll"');
    const list = jest.spyOn(drive.files, 'list');
    list.mockResolvedValue({ data: { files: [{ id: 'a' }, { id: 'b' }] } } as any);
    const scan = jest.spyOn(driveSharingAuditService, 'scanForExternalSharing');
    await send('post', `${X}/export`, { max_files: 7 });
    expect(scan).toHaveBeenCalledWith(ORG, expect.objectContaining({ maxFiles: 7 }));
  });

  it('cleared passwords are listed only when asked for', async () => {
    await send('get', I);
    await send('get', `${I}?include_cleared=true`);
    expect(sent.map((q) => /cleared_at IS NULL/.test(q.sql))).toEqual([true, false]);
  });

  it('a revealed password says when it was made and whether it was seen before', async () => {
    await send('post', I, { email: PAT, password: 'Winter-2026' });
    const encrypted_password = sent[0].params[2];
    ROW.encrypted_password = encrypted_password;
    const res = await send('get', `${I}/${PAT}`);
    delete ROW.encrypted_password;
    expect(res.body).toEqual({ data: { email: PAT, password: 'Winter-2026', created_at: AT.toISOString(), previously_revealed: true } });
  });
});

describe('an old name is refused', () => {
  const SEARCHES = `${M}/searches`;
  const OLD: Array<[Verb, string, string, string, unknown]> = [
    ['get', `${S}/oauth-apps`, 'riskLevel', 'risk_level', 'high'],
    ['get', `${S}/oauth-apps`, 'sortBy', 'sort_by', 'name'],
    ['get', `${S}/oauth-apps`, 'sortOrder', 'sort_order', 'asc'],
    ['get', I, 'includeCleared', 'include_cleared', 'true'],
    ['post', SEARCHES, 'searchBy', 'search_by', 'sender'],
    ['post', SEARCHES, 'dateFrom', 'date_from', '2026-12-01'],
    ['post', SEARCHES, 'dateTo', 'date_to', '2026-12-01'],
    ['post', `${SEARCHES}/${ID}/trash`, 'matchIds', 'match_ids', [ID]],
    ['post', `${SEARCHES}/${ID}/restore`, 'matchIds', 'match_ids', [ID]],
    ['post', `${X}/scan`, 'folderId', 'folder_id', 'f'],
    ['post', `${X}/scan`, 'sharedDriveId', 'shared_drive_id', 'd'],
    ['post', `${X}/scan`, 'maxFiles', 'max_files', 5],
    ['post', `${X}/revoke`, 'fileId', 'file_id', 'f1'],
    ['post', `${X}/revoke`, 'permissionId', 'permission_id', 'p1'],
    ['post', `${X}/revoke`, 'ownerEmail', 'owner_email', PAT],
    ['post', `${X}/export`, 'riskLevel', 'risk_level', 'high'],
    ['post', `${X}/export`, 'maxFiles', 'max_files', 5],
  ];

  it.each(OLD)('%s %s: %s', async (verb, path, oldName, newName, value) => {
    const message = `${oldName} is no longer accepted; use ${newName}.`;
    if (verb !== 'get') {
      const inBody = await send(verb, path, { ...SHARE, reason: 'phishing', [oldName]: value });
      expect([inBody.status, inBody.body.error.message]).toEqual([400, message]);
    }
    const inQuery = await send(verb, `${path}?${oldName}=1`);
    expect([inQuery.status, inQuery.body.error.message]).toEqual([400, message]);
    expect([sent, audited]).toEqual([[], []]);

    // Someone who may not call the route is told that, and nothing about names.
    permissions = [];
    const refused = await send(verb, `${path}?${oldName}=1`);
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).not.toContain(oldName);
    expect(JSON.stringify(refused.body)).not.toContain(newName);
  });

  it.each([['fileId', 'file_id'], ['permissionId', 'permission_id'], ['ownerEmail', 'owner_email']])('in any share of a bulk revoke: %s', async (oldName, newName) => {
    const res = await send('post', `${X}/bulk-revoke`, { shares: [SHARE, { ...SHARE, [oldName]: 'x' }] });
    expect([res.status, res.body.error.message]).toEqual([400, `${oldName} is no longer accepted; use ${newName}.`]);
    expect(drive.permissions.delete).not.toHaveBeenCalled();
  });

  it.each([
    ['get', `${S}/oauth-apps?sort_by=userCount`, undefined, 'userCount', 'person_count'],
    ['get', `${S}/oauth-apps?sort_by=lastSeen`, undefined, 'lastSeen', 'last_seen_at'],
    ['post', SEARCHES, { search_by: 'messageId', value: '<x@example.test>' }, 'messageId', 'message_id'],
  ] as Array<[Verb, string, object | undefined, string, string]>)('as a value: %s %s', async (verb, path, body, oldName, newName) => {
    const res = await send(verb, path, body);
    expect([res.status, res.body.error.message]).toEqual([400, `${oldName} is no longer accepted; use ${newName}.`]);
    expect(sent).toEqual([]);
    permissions = [];
    expect((await send(verb, path, body)).status).toBe(403);
  });
});

describe('every route keeps its permission check', () => {
  it.each(REPLIES)('%s %s', async (verb, path, body) => {
    permissions = [];
    const res = await send(verb, path, body);
    // A person may read their own security details; nobody else's.
    expect([res.status, sent]).toEqual([403, []]);
  });
});
