/**
 * The signature and open-tracking routes take and send snake_case fields only:
 * what the screens send is read, a request under an old name is refused with
 * 400 and the new name, and every reply has exactly the field names listed
 * here.
 *
 * The real routers and services run; the database is a stand-in that answers
 * one row with every column they read. The same reads against a real database
 * are in db/signatures-lists-on-core.db.test.ts and
 * db/signature-media-on-core.db.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';
import { mailboxesAt } from './helpers/mailbox-account.js';

type Row = Record<string, any>;

const ORG = '00000000-0000-4000-8000-000000000001';
const ID = '40000000-0000-4000-8000-000000000001';
const T = '40000000-0000-4000-8000-000000000002';
const P = '40000000-0000-4000-8000-000000000003';
const START = new Date('2026-12-01T00:00:00Z');
const END = new Date('2099-12-31T00:00:00Z');

/** One row with every column these routes read. */
const ROW: Row = {
  id: ID, organization_id: ORG, name: 'Standard', description: 'The usual one', email: 'pat@example.test', user_email: 'pat@example.test',
  person_email: 'pat@example.test', person_name: 'Pat Lee', user_id: P, first_name: 'Pat', last_name: 'Lee', department: 'Ops', department_name: 'Ops',
  template_id: T, template_name: 'Standard', template_status: 'active', template_html: '<p>Pat</p>', html_content: '<p>{{first_name}}</p>',
  plain_text_content: '{{first_name}}', merge_fields: ['first_name'], assignment_id: ID, assignment_type: 'user', assignment_source: 'user', assignment_count: '2',
  target_id: P, target_value: '/ops', target_name: 'Pat Lee', priority: 5, is_active: true, source: 'user', affected_users: 3,
  banner_url: 'https://img.example.test/b.png', banner_link: 'https://example.test', banner_alt_text: 'Banner', start_date: START, end_date: END, timezone: 'UTC',
  tracking_enabled: true, tracking_options: { opens: true, unique: true, geo: false }, status: 'draft', auto_revert: true, launched_at: START, completed_at: END,
  created_by: P, created_by_name: 'Ada', created_by_email: 'ada@example.test', created_at: START, updated_at: START, enrolled_user_count: 4,
  total_opens: '4', unique_opens: '2', unique_recipients: 2, top_performer_user_id: P, top_performer_opens: 3, active_users: '2', tracked_users: '5',
  day: START, day_of_week: '1', date: START, hour: '9', open_count: '5', opens: '4', unique: '2', country_code: 'CA', percentage: 100, desktop: '2', mobile: '1', tablet: '1',
  device_type: 'desktop', users: '3', last_activity: START, count: '3', total: '3', sync_status: 'synced', sync_error: 'Template not found', sync_attempts: 1,
  current_template_id: T, last_synced_at: START, last_sync_attempt_at: START, google_signature_hash: 'x', rendered_html: '<p>Pat</p>',
  person_count: 3, synced: 2, pending: 1, failed: 0, error: 0, skipped: 0, no_assignment: 1, current_signature_template_id: T, usage_count: 0,
};

let row: Row = ROW;
const sent: Array<{ sql: string; params: any[] }> = [];
const query = async (text: string, params: any[] = []): Promise<{ rows: Row[]; rowCount: number }> => {
  const sql = text.replace(/\s+/g, ' ').trim();
  sent.push({ sql, params });
  if (/SELECT key, value FROM organization_settings/.test(sql)) return { rows: [{ key: 'tracking_retention_days', value: '30' }], rowCount: 1 };
  return { rows: [row], rowCount: 1 };
};
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query, inTransaction: async (work: () => Promise<unknown>) => work() },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { setUserSignature: async () => pushed },
}));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../lib/mailbox-account.js', () => mailboxesAt('ann@acme.example'));
let pushed: { success: boolean; error?: string } = { success: true };
let permissions = ['admin:full'];
const session = (req: any, _res: any, next: any) => {
  req.user = { userId: P, email: 'ada@example.test', organizationId: ORG, permissions };
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({ requireAuth: session, authenticateToken: session }));

const app = express();
app.use(express.json());
app.use(session);
// In the order of api-mount.ts: the longer paths first.
for (const [path, file] of [
  ['/signatures/v2/assignments', 'signature-assignments'], ['/signatures/sync', 'signature-sync'],
  ['/signatures/campaigns', 'signature-campaigns'], ['/signatures', 'signatures'], ['', 'tracking-analytics'],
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
  sent.length = 0;
  row = ROW;
  pushed = { success: true };
  permissions = ['admin:full'];
});

const S = '/signatures';
const A = `${S}/v2/assignments`;
const C = `${S}/campaigns`;
const Y = `${S}/sync`;
const AT = '/admin/tracking';
const active = { status: 'active' };

const RULE = 'assignment_type created_at created_by id is_active organization_id priority target_id target_value template_id updated_at';
const CAMPAIGN = 'auto_revert banner_alt_text banner_link banner_url completed_at created_at created_by description end_date geo id launched_at '
  + 'name opens organization_id start_date status template_id timezone tracking_enabled tracking_options unique updated_at';
/** Two lists of names as one, sorted. */
const plus = (names: string, more: string) => [...names.split(' '), ...more.split(' ')].sort().join(' ');

/** Every route whose reply had a camelCase name: what it answers now. */
const REPLIES: Array<[Verb, string, object | undefined, Row, string]> = [
  ['get', `${S}/merge-fields`, undefined, {}, 'Contact Organization Personal Professional Social category database_column description display_name example key'],
  ['get', `${S}/merge-fields/list`, undefined, {}, 'category database_column description display_name example key'],
  ['post', `${S}/templates/validate`, { html_content: '<p>{{first_name}}</p>' }, {}, 'invalid_fields is_valid merge_fields'],
  ['post', `${S}/templates/preview`, { html_content: '<p>{{first_name}} {{shoe_size}}</p>', person_id: P }, {}, 'html merge_fields_used message missing_fields note plain_text tracking_enabled tracking_info'],
  ['get', A, undefined, {}, RULE],
  ['get', `${A}?include_details=true`, undefined, {}, plus(RULE, 'affected_person_count target_name template_name template_status')],
  ['get', `${A}/${ID}`, undefined, {}, RULE],
  ['put', `${A}/${ID}`, { is_active: false }, {}, RULE],
  ['get', `${A}/user/${P}/effective`, undefined, {}, 'assignment_id banner_alt_text banner_link banner_url organization_id person_id source template_id'],
  ['get', `${A}/effective/all`, undefined, {}, 'assignment_id banner_alt_text banner_link banner_url organization_id person_id source template_id'],
  ['post', `${A}/preview`, { assignment_type: 'user', target_id: P }, {}, 'count department email first_name last_name people person_id'],
  ['get', `${Y}/status`, undefined, {}, 'error failed last_synced_at no_assignment pending person_count skipped synced'],
  ['get', `${Y}/users`, undefined, {}, 'assignment_source email first_name id last_name last_sync_attempt_at last_synced_at sync_attempts sync_error sync_status template_id template_name'],
  ['get', `${Y}/users/${P}`, undefined, {}, 'assignment_id assignment_source current_template_id google_signature_hash id last_sync_attempt_at last_synced_at organization_id person_id rendered_html sync_attempts sync_error sync_status'],
  ['post', `${Y}/deploy`, undefined, {}, 'failure_count person_count skipped_count success_count'],
  ['post', `${Y}/deploy/all`, undefined, {}, 'failure_count person_count skipped_count success_count'],
  ['post', `${Y}/users/${P}`, undefined, {}, 'person_email person_id status success'],
  ['post', `${Y}/retry`, undefined, {}, 'failure_count retried success_count'],
  ['get', C, undefined, {}, CAMPAIGN],
  ['get', `${C}?include_details=true`, undefined, {}, plus(CAMPAIGN, 'assignment_count created_by_email created_by_name enrolled_person_count template_name template_status')],
  ['get', `${C}/${ID}`, undefined, {}, CAMPAIGN],
  ['post', C, { name: 'Winter', template_id: T, start_date: '2098-01-01', end_date: '2098-02-01' }, {}, CAMPAIGN],
  ['put', `${C}/${ID}`, { name: 'Winter' }, {}, CAMPAIGN],
  ['post', `${C}/${ID}/launch`, undefined, {}, plus(CAMPAIGN, 'campaign queued_person_count')],
  ['post', `${C}/${ID}/pause`, undefined, active, CAMPAIGN],
  ['get', `${C}/${ID}/assignments`, undefined, {}, 'assignment_type created_at id target_id target_value'],
  ['post', `${C}/${ID}/assignments`, { assignment_type: 'user', target_id: P }, {}, 'assignment_type created_at id target_id target_value'],
  ['get', `${C}/${ID}/affected-users`, undefined, {}, 'email first_name last_name person_id'],
  ['get', `${C}/${ID}/stats`, undefined, {}, 'top_performer_opens top_performer_person_id total_opens unique_opens unique_recipients'],
  ['get', `${C}/${ID}/opens-by-day`, undefined, {}, 'day total_opens unique_opens'],
  ['get', `${C}/${ID}/geo-distribution`, undefined, {}, 'country_code opens percentage'],
  ['get', '/tracking/my-stats', undefined, {}, 'avg_opens by_device day desktop direction hour mobile opens peak_hours percentage tablet this_month this_week today trend unique'],
  ['get', `${AT}/organization-stats`, undefined, {}, 'active_person_count avg_opens_per_person by_department daily_stats date department email name opens person_count person_id top_performers total_opens tracked_person_count unique_opens'],
  ['get', `${AT}/trend`, undefined, {}, 'active_person_count current_period opens previous_period trend unique_opens'],
  ['get', `${AT}/peak-hours`, undefined, {}, 'avg_opens day hour'],
  ['get', `${AT}/inactive-users`, undefined, {}, 'email last_activity name person_id'],
  ['get', '/settings/tracking', undefined, {}, 'campaign_tracking_enabled exclude_bots retention_days show_user_dashboard user_tracking_enabled'],
  ['put', '/settings/tracking', { retention_days: 30 }, {}, 'campaign_tracking_enabled exclude_bots retention_days show_user_dashboard user_tracking_enabled'],
];

describe('every reply has the snake_case names', () => {
  it.each(REPLIES)('%s %s', async (verb, path, body, change, names) => {
    row = { ...ROW, ...change };
    const res = await send(verb, path, body);
    expect([res.status, res.body.error]).toEqual([expect.any(Number), undefined]);
    expect(namesOf(res.body.data).join(' ')).toBe(names);
    // The stand-in answers its columns whatever a statement asks for, so a camelCase alias is looked for here
    // (the pixel token lookup is inside the sync and answers nothing).
    expect(sent.filter((q) => !/FROM signature_user_tracking/.test(q.sql) && /\b[Aa][Ss] "?[a-z]+[A-Z]/.test(q.sql))).toEqual([]);
  });
});

describe("a person's deployed signature", () => {
  it('answers the person as person_id, person_email and person_name', async () => {
    row = { id: ID, user_id: P, current_template_id: T, sync_error: null, person_email: 'pat@example.test', person_name: 'Pat Lee' };
    const res = await send('get', `${S}/users/${P}`);
    expect([res.status, res.body]).toEqual([200, { data: { id: ID, person_id: P, current_template_id: T, sync_error: null, person_email: 'pat@example.test', person_name: 'Pat Lee' } }]);
    expect(sent[0].sql).toMatch(/ as person_email, .* as person_name /);
  });
});

describe('what the screens send is read', () => {
  it('the preview renders for the person it names', async () => {
    const res = await send('post', `${S}/templates/preview`, { html_content: '<p>{{first_name}} {{shoe_size}}</p>', person_id: P });
    expect(res.status).toBe(200);
    expect(sent.some((q) => q.params.includes(P))).toBe(true);
    expect(res.body.data).toMatchObject({ merge_fields_used: ['first_name', 'shoe_size'], missing_fields: ['shoe_size'] });
  });

  it('every tracking setting is stored under its own key', async () => {
    // The whole object, as the Tracking settings screen saves it.
    const settings = { user_tracking_enabled: false, campaign_tracking_enabled: true, retention_days: 60, show_user_dashboard: false, exclude_bots: true };
    expect((await send('put', '/settings/tracking', settings)).status).toBe(200);
    const stored = sent.filter((q) => /INSERT INTO organization_settings/.test(q.sql)).map((q) => q.params.slice(1));
    expect(stored).toEqual([
      ['tracking_user_enabled', 'false'], ['tracking_campaign_enabled', 'true'], ['tracking_retention_days', '60'],
      ['tracking_show_user_dashboard', 'false'], ['tracking_exclude_bots', 'true'],
    ]);
  });

  it('a stored setting is read back under its new name', async () => {
    expect((await send('get', '/settings/tracking')).body).toEqual({
      data: { user_tracking_enabled: true, campaign_tracking_enabled: true, retention_days: 30, show_user_dashboard: true, exclude_bots: true },
    });
  });

  it('a bad retention period names the field', async () => {
    const res = await send('put', '/settings/tracking', { retention_days: 3 });
    expect([res.status, res.body.error.code, res.body.error.details.fields[0].field]).toEqual([400, 'validation_failed', 'retention_days']);
  });

  it('a failed sync names the person', async () => {
    pushed = { success: false, error: 'refused' };
    const res = await send('post', `${Y}/users/${P}`);
    expect([res.status, res.body.error.code]).toEqual([400, 'sync_failed']);
    expect(res.body.error.details).toMatchObject({ person_id: P, person_email: 'pat@example.test' });
  });
});

describe('an old name is refused', () => {
  const PREVIEW = `${S}/templates/preview`;
  const OLD: Array<[Verb, string, string, string, unknown]> = [
    ['post', PREVIEW, 'user_id', 'person_id', P],
    ['post', PREVIEW, 'userId', 'person_id', P],
    ['put', '/settings/tracking', 'userTrackingEnabled', 'user_tracking_enabled', false],
    ['put', '/settings/tracking', 'campaignTrackingEnabled', 'campaign_tracking_enabled', false],
    ['put', '/settings/tracking', 'retentionDays', 'retention_days', 30],
    ['put', '/settings/tracking', 'showUserDashboard', 'show_user_dashboard', false],
    ['put', '/settings/tracking', 'excludeBots', 'exclude_bots', false],
  ];

  it.each(OLD)('%s %s: %s', async (verb, path, oldName, newName, value) => {
    const message = `${oldName} is no longer accepted; use ${newName}.`;
    const inBody = await send(verb, path, { html_content: '<p></p>', exclude_bots: true, [oldName]: value });
    expect([inBody.status, inBody.body.error.message]).toEqual([400, message]);
    const inQuery = await send(verb, `${path}?${oldName}=1`, { html_content: '<p></p>', exclude_bots: true });
    expect([inQuery.status, inQuery.body.error.message]).toEqual([400, message]);
    expect(sent).toEqual([]);

    // Someone who may not call the route is told that, and nothing about names.
    permissions = [];
    const refused = await send(verb, path, { [oldName]: value });
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).not.toContain(oldName);
    expect(JSON.stringify(refused.body)).not.toContain(newName);
  });
});
