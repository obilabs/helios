/**
 * The lifecycle routes take and send snake_case fields only: each field a
 * screen sends reaches its column, a request under an old name is refused with
 * 400 and the new name (after the permission check, before validation), and
 * every reply has exactly the field names listed here. Settings stored by an
 * earlier build under the old names are refused as well, before the first step.
 *
 * The real router and services run; the database answers one full row of each
 * table. The old names are written out here on purpose: the test must not take
 * them from the list it checks.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

type Row = Record<string, any>;
const ORG = 'org-1';
const AT = '2026-12-01T00:00:00.000Z';

const ONBOARDING_ROW: Row = {
  id: 't1', organization_id: ORG, name: 'Staff', description: 'For staff', department_id: 'd1', timeline: null,
  google_license_sku: 'sku-1', google_org_unit_path: '/Staff', google_services: { gmail: true }, create_in_microsoft: true, microsoft_license_sku: 'ms-1',
  group_ids: ['g1'], shared_drive_access: [{ drive_id: 'sd1', drive_name: 'Team', role: 'reader' }], calendar_subscriptions: ['c1'], signature_template_id: 's1',
  default_job_title: 'Analyst', default_manager_id: 'p9', send_welcome_email: true, welcome_email_subject: 'Hi', welcome_email_body: 'Body',
  is_active: true, is_default: false, created_by: 'u1', created_at: AT, updated_at: AT,
};
/** What a template holds beside its id and dates: field sent -> column stored. */
const ONBOARDING_FIELDS = [
  'department_id', 'google_license_sku', 'google_org_unit_path', 'google_services', 'create_in_microsoft', 'microsoft_license_sku', 'group_ids', 'shared_drive_access',
  'calendar_subscriptions', 'signature_template_id', 'default_job_title', 'default_manager_id', 'send_welcome_email', 'welcome_email_subject', 'welcome_email_body', 'is_active', 'is_default',
];
const OFFBOARDING_VALUES: Row = {
  drive_action: 'archive', drive_transfer_to_person_id: 'p1', drive_archive_shared_drive_id: 'sd1', drive_delete_after_days: 11,
  email_action: 'forward_user', email_forward_to_person_id: 'p2', email_forward_duration_days: 12, email_auto_reply_message: 'Gone', email_auto_reply_subject: 'Left',
  email_auto_reply_enabled: true, email_delegate_enabled: false, email_release_address: true, email_release_prefix: 'left', email_release_group_enabled: false,
  email_release_group_name: 'Mail for {{first_name}}', calendar_decline_future_meetings: false, calendar_transfer_meeting_ownership: false,
  calendar_transfer_to_manager: false, calendar_transfer_to_person_id: 'p3', remove_from_all_groups: false, remove_from_shared_drives: false, revoke_oauth_tokens: false,
  revoke_app_passwords: false, sign_out_all_devices: false, reset_password: false, remove_signature: false, set_offboarding_signature: true, offboarding_signature_text: 'Bye',
  wipe_mobile_devices: true, wipe_requires_confirmation: false, account_action: 'suspend_immediately', delete_account: true, delete_after_days: 13, license_action: 'keep',
  notify_manager: false, notify_it_admin: false, notify_hr: true, notification_email_addresses: ['hr@example.test'], notification_message: 'Note', is_active: false, is_default: true,
};
/** For a new template: the settings Helios does not carry out cannot be on (offboarding-not-carried-out.test.ts). */
const NEW_OFFBOARDING_VALUES: Row = {
  ...OFFBOARDING_VALUES, drive_action: 'transfer_user', email_forward_duration_days: null, set_offboarding_signature: false,
  wipe_mobile_devices: false, delete_account: false, notify_hr: false, notification_email_addresses: [],
};
const COLUMN: Record<string, string> = {
  drive_transfer_to_person_id: 'drive_transfer_to_user_id', email_forward_to_person_id: 'email_forward_to_user_id', calendar_transfer_to_person_id: 'calendar_transfer_to_user_id',
};
const column = (field: string) => COLUMN[field] ?? field;
const OFFBOARDING_ROW: Row = {
  id: 't2', organization_id: ORG, name: 'Leaver', description: 'For leavers', timeline: null, created_by: 'u1', created_at: AT, updated_at: AT,
  ...Object.fromEntries(Object.entries(OFFBOARDING_VALUES).map(([k, v]) => [column(k), v])),
};
const ACTION_ROW: Row = {
  id: 'a1', organization_id: ORG, user_id: 'p1', target_email: 'pat@example.test', target_first_name: 'Pat', target_last_name: 'Lee', target_personal_email: 'pat@home.test',
  action_type: 'offboard', onboarding_template_id: 't1', offboarding_template_id: 't2', action_config: { drive_action: 'keep' }, config_overrides: { drive_action: 'keep' },
  scheduled_for: AT, is_recurring: true, recurrence_interval: 'monthly', recurrence_until: AT, last_recurrence_at: AT, status: 'pending', started_at: AT, completed_at: AT,
  total_steps: 3, completed_steps: 1, current_step: 'x', error_message: 'e', error_details: { a: 1 }, retry_count: 1, max_retries: 3, next_retry_at: AT, requires_approval: true,
  approved_by: 'u2', approved_at: AT, approval_notes: 'ok', rejected_by: 'u3', rejected_at: AT, rejection_reason: 'no', depends_on_action_id: 'a0', created_by: 'u1',
  created_at: AT, updated_at: AT, cancelled_by: 'u4', cancelled_at: AT, cancellation_reason: 'c',
};
const LOG_ROW: Row = {
  id: 'l1', organization_id: ORG, action_id: 'a1', user_id: 'p1', user_email: 'pat@example.test', action_type: 'offboard', action_step: 'suspend_account', step_description: 'd',
  step_order: 2, status: 'success', duration_ms: 5, details: { a: 1 }, api_request: { q: 1 }, api_response: { r: 1 }, target_resource_type: 'user', target_resource_id: 'g1',
  target_resource_name: 'Pat', error_message: 'e', error_code: 'c', error_details: { b: 1 }, is_retry: true, retry_attempt: 1, triggered_by: 'user', triggered_by_user_id: 'u1',
  executed_at: AT, ip_address: '203.0.113.7', user_agent: 'agent',
};
const FEED_ROW: Row = {
  id: 'l1', organization_id: ORG, action_id: 'a1', user_id: 'p1', user_email: 'pat@example.test', user_display_name: 'Pat Lee', action_type: 'offboard', action_step: 'suspend_account',
  step_description: 'd', status: 'success', executed_at: AT, triggered_by: 'user', triggered_by_name: 'Ada',
};
const SUMMARY_ROW: Row = {
  action_id: 'a1', organization_id: ORG, user_id: 'p1', target_email: 'pat@example.test', action_type: 'offboard', action_status: 'completed', scheduled_for: AT, started_at: AT,
  completed_at: AT, total_steps: '3', successful_steps: '1', failed_steps: '1', skipped_steps: '1', total_duration_ms: '9', last_error: 'e',
};
/** The reply for a row: the same names, but for those that name a person. */
const reply = (row: Row, renamed: Record<string, string>) => Object.fromEntries(Object.entries(row).map(([k, v]) => [renamed[k] ?? k, v]));

const sent: Array<{ sql: string; params: any[] }> = [];
let rows: Record<string, Row> = {};
jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    query: async (text: string, params: any[] = []) => {
      const sql = text.replace(/\s+/g, ' ').trim();
      sent.push({ sql, params });
      const table = sql.match(/(?:FROM|INTO|UPDATE) (\w+)/)?.[1] ?? '';
      const row = /COUNT\(\*\)/.test(sql) ? { count: '1' } : rows[table];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    },
    inTransaction: async (work: () => Promise<unknown>) => work(),
  },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const checkTarget = jest.fn<(actor: string, target: string) => Promise<any>>();
jest.unstable_mockModule('../lib/account-guard.js', () => ({ ...targetRuleAllowsAll, checkTarget }));
let permissions = ['admin:full'];
const session = (req: any, _res: any, next: any) => { req.user = { userId: 'u1', email: 'ada@example.test', organizationId: ORG, permissions }; next(); };
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));

const { userOnboardingService } = await import('../services/user-onboarding.service.js');
const { userOffboardingService } = await import('../services/user-offboarding.service.js');
const { scheduledActionService } = await import('../services/scheduled-action.service.js');
const { default: routes } = await import('../routes/lifecycle.routes.js');
const app = express();
app.use(express.json());
app.use('/l', routes);

const ran: any = {
  success: true, errors: [], stepsCompleted: ['a'], stepsFailed: ['b'], stepsSkipped: ['c'], userId: 'p1', googleUserId: 'g1', welcomeEmail: { outcome: 'sent', message: 'm' },
};
const onTemplate = jest.spyOn(userOnboardingService, 'executeFromTemplate');
const onConfig = jest.spyOn(userOnboardingService, 'executeOnboarding');
const offTemplate = jest.spyOn(userOffboardingService, 'executeFromTemplate');
const offConfig = jest.spyOn(userOffboardingService, 'executeOffboardingFromConfig');

beforeEach(() => {
  permissions = ['admin:full'];
  sent.length = 0;
  checkTarget.mockReset().mockImplementation(async (_actor, target) => ({ ok: true, personId: target }));
  rows = {
    onboarding_templates: ONBOARDING_ROW, offboarding_templates: OFFBOARDING_ROW, scheduled_user_actions: ACTION_ROW,
    user_lifecycle_logs: LOG_ROW, lifecycle_activity_feed: FEED_ROW, lifecycle_action_summary: SUMMARY_ROW,
    // Whoever scheduled an action still holds everything.
    accounts: { account_status: 'active', person_deleted_at: null, permissions: ['admin:full'] },
  };
  for (const spy of [onTemplate, onConfig, offTemplate, offConfig]) spy.mockReset().mockResolvedValue(ran);
});

/** column -> value of the last INSERT or UPDATE sent to a table. */
function written(table: string): Row {
  const { sql, params } = [...sent].reverse().find((s) => new RegExp(`^(INSERT INTO|UPDATE) ${table}\\b`).test(s.sql))!;
  const at = (ref: string) => params[Number(ref.slice(1)) - 1];
  if (sql.startsWith('UPDATE')) return Object.fromEntries([...sql.matchAll(/(\w+) = (\$\d+)/g)].map((m) => [m[1], at(m[2])]));
  const [, columns, values] = sql.match(/\(([^)]*)\) VALUES \(([^)]*)\)/)!;
  const refs = values.split(',').map((v) => v.trim());
  return Object.fromEntries(columns.split(',').map((c, i) => [c.trim(), at(refs[i])]));
}
const asStored = (v: unknown) => (typeof v === 'object' && v !== null && !(Array.isArray(v) && v.every((x) => typeof x === 'string')) ? JSON.stringify(v) : v);

const ACTION_REPLY = reply(ACTION_ROW, { user_id: 'person_id' });
const LOG_REPLY = reply(LOG_ROW, { user_id: 'person_id', user_email: 'person_email', triggered_by_user_id: 'triggered_by_person_id' });
const OFFBOARDING_REPLY = reply(OFFBOARDING_ROW, Object.fromEntries(Object.entries(COLUMN).map(([a, b]) => [b, a])));

describe('lifecycle replies: exactly these names', () => {
  it.each([
    ['/onboarding-templates/t1', { ...ONBOARDING_ROW, timeline: expect.anything() }],
    ['/offboarding-templates/t2', { ...OFFBOARDING_REPLY, timeline: expect.anything() }],
    ['/scheduled-actions/a1', ACTION_REPLY],
    ['/actions/a1/summary', { ...reply(SUMMARY_ROW, { user_id: 'person_id' }), total_steps: 3, successful_steps: 1, failed_steps: 1, skipped_steps: 1, total_duration_ms: 9 }],
  ])('GET %s', async (path, body) => {
    const res = await request(app).get(`/l${path}`);
    expect(res.status).toBe(200);
    const want = { ...body } as Row;
    const got = { ...res.body.data };
    if ('timeline' in want) { delete want.timeline; delete got.timeline; }
    expect(got).toEqual(want);
  });

  it.each([
    ['/logs?action_id=a1', LOG_REPLY],
    ['/logs?person_id=p1', LOG_REPLY],
    ['/logs', reply(FEED_ROW, { user_id: 'person_id', user_email: 'person_email', user_display_name: 'person_display_name' })],
    ['/logs/errors', LOG_REPLY],
    ['/scheduled-actions', ACTION_REPLY],
    ['/scheduled-actions/pending-approval', ACTION_REPLY],
  ])('GET %s', async (path, item) => {
    const res = await request(app).get(`/l${path}`);
    expect([res.status, res.body.data]).toEqual([200, [item]]);
  });

  it('a run: person_id, google_workspace_id, welcome_email and the steps', async () => {
    const res = await request(app).post('/l/onboard').send({ email: 'a@b.test', first_name: 'A', last_name: 'B' });
    expect(res.body.data).toEqual({
      succeeded: true, errors: [], steps_completed: ['a'], steps_failed: ['b'], steps_skipped: ['c'], person_id: 'p1', google_workspace_id: 'g1', welcome_email: ran.welcomeEmail,
    });
  });
});

describe('lifecycle requests: each field reaches its column', () => {
  const onboarding = Object.fromEntries(ONBOARDING_FIELDS.map((f) => [f, f === 'is_active' ? false : f === 'is_default' ? true : f === 'send_welcome_email' ? false : ONBOARDING_ROW[f]]));

  it.each<[string, string, string, Row]>([
    ['post', '/onboarding-templates', 'onboarding_templates', onboarding],
    ['put', '/onboarding-templates/t1', 'onboarding_templates', onboarding],
    ['post', '/offboarding-templates', 'offboarding_templates', NEW_OFFBOARDING_VALUES],
    ['put', '/offboarding-templates/t2', 'offboarding_templates', OFFBOARDING_VALUES],
  ])('%s %s', async (verb, path, table, fields) => {
    const res = await (request(app) as any)[verb](`/l${path}`).send({ name: 'N', ...fields });
    expect(res.status).toBeLessThan(300);
    const got = written(table);
    for (const [field, value] of Object.entries(fields)) expect([field, got[column(field)]]).toEqual([field, asStored(value)]);
  });

  it('PUT /scheduled-actions/:id', async () => {
    const body = { scheduled_for: '2027-01-04T09:00:00.000Z', config_overrides: { drive_action: 'transfer_manager' }, requires_approval: false, approval_notes: 'later' };
    expect((await request(app).put('/l/scheduled-actions/a1').send(body)).status).toBe(200);
    expect(written('scheduled_user_actions')).toMatchObject({
      scheduled_for: new Date(body.scheduled_for), config_overrides: JSON.stringify(body.config_overrides), action_config: JSON.stringify({ drive_action: 'transfer_manager' }), requires_approval: false, approval_notes: 'later',
    });
  });

  it('POST /onboard, scheduled: the person, the template and the settings are stored', async () => {
    const res = await request(app).post('/l/onboard').send({
      template_id: 't1', email: 'new@example.test', first_name: 'New', last_name: 'One', personal_email: 'new@home.test', department_id: 'd7', scheduled_for: AT, config_overrides: { google_license_sku: 'sku-2' },
    });
    expect(res.status).toBe(201);
    const row = written('scheduled_user_actions');
    expect(row).toMatchObject({
      target_email: 'new@example.test', target_first_name: 'New', target_last_name: 'One', target_personal_email: 'new@home.test', action_type: 'onboard', onboarding_template_id: 't1', scheduled_for: new Date(AT),
    });
    expect(JSON.parse(row.config_overrides)).toEqual({ department_id: 'd7', google_license_sku: 'sku-2' });
    expect(JSON.parse(row.action_config)).toMatchObject({
      department_id: 'd7', google_license_sku: 'sku-2', group_ids: ['g1'], reports_to_id: 'p9', job_title_name: 'Analyst', shared_drive_access: ONBOARDING_ROW.shared_drive_access,
    });
  });

  it('POST /offboard, scheduled', async () => {
    const res = await request(app).post('/l/offboard').send({ person_id: 'p1', template_id: 't2', scheduled_for: AT, config_overrides: { delete_after_days: 5 } });
    expect(res.status).toBe(201);
    expect(written('scheduled_user_actions')).toMatchObject({ user_id: 'p1', action_type: 'offboard', offboarding_template_id: 't2', config_overrides: '{"delete_after_days":5}' });
  });

  it('POST /onboard now: from a template, and without one', async () => {
    const body = { email: 'new@example.test', first_name: 'New', last_name: 'One', personal_email: 'new@home.test', department_id: 'd7', config_overrides: { group_ids: ['g2'] } };
    await request(app).post('/l/onboard').send({ ...body, template_id: 't1' });
    expect(onTemplate).toHaveBeenCalledWith(ORG, 't1',
      expect.objectContaining({ email: 'new@example.test', firstName: 'New', lastName: 'One', personalEmail: 'new@home.test', departmentId: 'd7' }),
      expect.objectContaining({ configOverrides: { group_ids: ['g2'] } }));
    await request(app).post('/l/onboard').send({ ...body, config_overrides: undefined });
    expect(onConfig.mock.calls[0][1]).toEqual({
      email: 'new@example.test', first_name: 'New', last_name: 'One', personal_email: 'new@home.test', department_id: 'd7',
      group_ids: [], shared_drive_access: [], calendar_subscriptions: [], send_welcome_email: true,
    });
  });

  it('POST /offboard now: from a template, and from a raw config', async () => {
    await request(app).post('/l/offboard').send({ person_id: 'p1', template_id: 't2', last_day: AT, config_overrides: { reset_password: true } });
    expect(offTemplate).toHaveBeenCalledWith(ORG, 't2', 'p1', expect.objectContaining({ lastDay: new Date(AT), configOverrides: { reset_password: true } }));
    await request(app).post('/l/offboard').send({ config: { person_email: 'pat@example.test', drive_action: 'keep' } });
    // The person the target rule found goes with the address (the stand-in rule's id is the address).
    expect(offConfig.mock.calls[0][1]).toEqual({ person_id: 'pat@example.test', person_email: 'pat@example.test', drive_action: 'keep' });
  });

  it('the refusals name the new fields', async () => {
    const said = async (path: string, body: Row) => {
      const res = await request(app).post(`/l${path}`).send(body);
      return [res.status, res.body.error.message];
    };
    const badDate = 'scheduled_for is not a valid date. Use an ISO date such as 2026-12-01T09:00:00Z.';
    expect(await said('/onboard', { template_id: 't1', email: 'a@b.test', first_name: 'A', last_name: 'B', scheduled_for: 'x' })).toEqual([400, badDate]);
    expect(await said('/offboard', { person_id: 'p1', template_id: 't2', scheduled_for: 'x' })).toEqual([400, badDate]);
    expect(await said('/offboard', { template_id: 't2' })).toEqual([400, 'person_id is required.']);
    expect(await said('/offboard', { config: { drive_action: 'keep' } })).toEqual([400, 'config.person_email is required.']);
    checkTarget.mockClear();
    expect(await said('/offboard', { person_id: 'p1', config: { person_email: 'sam@example.test' } }))
      .toEqual([400, 'person_id and config.person_email name different people. Send one of them.']);
    expect(checkTarget.mock.calls.map((c) => c[1])).toEqual(['p1', 'sam@example.test']);
  });

  it('list filters: is_active, action_type, person_id, from_date, to_date', async () => {
    for (const path of ['/onboarding-templates?is_active=false', '/offboarding-templates?is_active=false']) {
      sent.length = 0;
      await request(app).get(`/l${path}`);
      expect([path, sent[0].sql.includes('is_active = $2'), sent[0].params[1]]).toEqual([path, true, false]);
    }
    sent.length = 0;
    await request(app).get(`/l/scheduled-actions?action_type=offboard&person_id=p1&from_date=${AT}&to_date=${AT}`);
    expect(sent[0].sql).toContain('action_type = $2 AND user_id = $3 AND scheduled_for >= $4 AND scheduled_for <= $5');
    for (const path of ['/logs?action_type=offboard', '/logs?person_id=p1&action_type=offboard']) {
      sent.length = 0;
      await request(app).get(`/l${path}`);
      expect([path, /action_type = \$\d/.test(sent[0].sql), sent[0].params.includes('offboard')]).toEqual([path, true, true]);
    }
  });
});

const camel = (name: string) => name.replace(/_(\w)/g, (_m, c: string) => c.toUpperCase());
const WAS: Record<string, string> = {
  person_id: 'userId', person_email: 'userEmail', drive_transfer_to_person_id: 'driveTransferToUserId',
  email_forward_to_person_id: 'emailForwardToUserId', calendar_transfer_to_person_id: 'calendarTransferToUserId',
};
const old = (name: string) => WAS[name] ?? camel(name);

const ONBOARD_CONFIG = [
  'first_name', 'last_name', 'personal_email', 'temp_password',
  ...ONBOARDING_FIELDS.filter((f) => !['default_job_title', 'default_manager_id', 'is_active', 'is_default'].includes(f)),
];
const OFFBOARD_CONFIG = [
  'person_id', 'person_email', 'manager_email', 'last_day', 'email_forward_address', 'delegate_email', 'cancel_future_events', 'offboarded_group_email',
  'org_unit_path', 'preserve_with_vault', 'vault_matter_name', 'delete_immediately',
  ...Object.keys(OFFBOARDING_VALUES).filter((f) => !['drive_delete_after_days', 'wipe_requires_confirmation', 'is_active', 'is_default'].includes(f)),
];
const nest = (key: string) => (body: Row): Row => ({ [key]: body });
const top = (body: Row): Row => body;

describe('lifecycle requests under an old name', () => {
  it.each<[string, string, string[], (body: Row) => Row]>([
    ['post', '/onboarding-templates', ONBOARDING_FIELDS, top],
    ['put', '/onboarding-templates/t1', ONBOARDING_FIELDS, top],
    ['post', '/onboarding-templates', ['drive_id', 'drive_name'], (b) => ({ shared_drive_access: [{ role: 'reader' }, b] })],
    ['put', '/onboarding-templates/t1', ['drive_id', 'drive_name'], (b) => ({ shared_drive_access: [b] })],
    ['post', '/offboarding-templates', Object.keys(OFFBOARDING_VALUES), top],
    ['put', '/offboarding-templates/t2', Object.keys(OFFBOARDING_VALUES), top],
    ['post', '/onboard', ['template_id', 'first_name', 'last_name', 'personal_email', 'department_id', 'scheduled_for', 'config_overrides'], top],
    ['post', '/onboard', ONBOARD_CONFIG, nest('config_overrides')],
    ['post', '/onboard', ['drive_id', 'drive_name'], (b) => ({ config_overrides: { shared_drive_access: [b] } })],
    ['post', '/offboard', ['person_id', 'template_id', 'scheduled_for', 'last_day', 'config_overrides'], top],
    ['post', '/offboard', OFFBOARD_CONFIG, nest('config')],
    ['post', '/offboard', OFFBOARD_CONFIG, nest('config_overrides')],
    ['put', '/scheduled-actions/a1', ['scheduled_for', 'config_overrides', 'requires_approval', 'approval_notes'], top],
    ['put', '/scheduled-actions/a1', [...new Set([...ONBOARD_CONFIG, ...OFFBOARD_CONFIG])], nest('config_overrides')],
    ['put', '/scheduled-actions/a1', ['drive_id', 'drive_name'], (b) => ({ config_overrides: { shared_drive_access: [b] } })],
  ])('%s %s: refused with the new name; nothing is written or run', async (verb, path, names, wrap) => {
    for (const name of names) {
      const res = await (request(app) as any)[verb](`/l${path}`).send(wrap({ [old(name)]: 'x' }));
      expect([name, res.status, res.body]).toEqual([name, 400, { error: { code: 'invalid_request', message: `${old(name)} is no longer accepted; use ${name}.` } }]);
    }
    expect(sent.filter((s) => /^(INSERT|UPDATE)/.test(s.sql))).toEqual([]);
    for (const spy of [onTemplate, onConfig, offTemplate, offConfig]) expect(spy).not.toHaveBeenCalled();

    permissions = ['directory:read'];
    const refused = await (request(app) as any)[verb](`/l${path}`).send(wrap({ [old(names[0])]: 'x' }));
    expect(refused.status).toBe(403);
  });

  it.each([
    ['/onboarding-templates', ['is_active']],
    ['/offboarding-templates', ['is_active']],
    ['/scheduled-actions', ['action_type', 'person_id', 'from_date', 'to_date']],
    ['/logs', ['person_id', 'action_id', 'action_type']],
  ])('GET %s filters', async (path, names) => {
    for (const name of names) {
      const res = await request(app).get(`/l${path}?${old(name)}=x`);
      expect([name, res.status, res.body.error?.message]).toEqual([name, 400, `${old(name)} is no longer accepted; use ${name}.`]);
    }
    permissions = [];
    expect((await request(app).get(`/l${path}?${old(names[0])}=x`)).status).toBe(403);
  });
});

describe('settings an earlier build stored under the old names', () => {
  /** What the worker does with one due action. */
  const run = async (row: Row) => {
    rows.scheduled_user_actions = { ...ACTION_ROW, ...row };
    const action = await scheduledActionService.getAction('a1', ORG);
    return (scheduledActionService as any).executeAction(action) as Promise<Row>;
  };

  it('a scheduled onboarding is refused for good, naming the old field, and nothing runs', async () => {
    for (const config of [...ONBOARD_CONFIG.map((n) => ({ [old(n)]: 'x' })), { shared_drive_access: [{ driveId: 'sd1', role: 'reader' }] }]) {
      const res = await run({ action_type: 'onboard', user_id: null, action_config: config });
      const name = 'shared_drive_access' in config ? 'driveId' : Object.keys(config)[0];
      expect(res).toEqual({ success: false, refused: true, error: expect.stringContaining(`its settings use ${name}, which is no longer read. Nothing was done.`) });
    }
    expect(onConfig).not.toHaveBeenCalled();
  });

  it('a scheduled offboarding with old overrides is refused; one that only kept a copy of the template runs from the template', async () => {
    for (const name of OFFBOARD_CONFIG) {
      const res = await run({ config_overrides: { [old(name)]: 'x' } });
      expect(res).toMatchObject({ success: false, refused: true, error: expect.stringContaining(`its settings use ${old(name)}, `) });
    }
    expect(offTemplate).not.toHaveBeenCalled();
    await run({ config_overrides: {}, action_config: { driveAction: 'archive' } });
    expect(offTemplate).toHaveBeenCalledWith(ORG, 't2', 'p1', expect.objectContaining({ configOverrides: {} }));
  });

  it('a refused action is not tried again', async () => {
    const retry = jest.spyOn(scheduledActionService as any, 'scheduleRetry');
    const action = { ...ACTION_REPLY, retry_count: 0 };
    await (scheduledActionService as any).recordOutcome(action, { success: false, refused: true, error: 'x' });
    expect(retry).not.toHaveBeenCalled();
  });

  it('a new scheduled onboarding hands each stored setting to the run', async () => {
    const config = { ...Object.fromEntries(ONBOARD_CONFIG.filter((f) => ONBOARDING_ROW[f] !== undefined).map((f) => [f, ONBOARDING_ROW[f]])), job_title_name: 'Analyst', reports_to_id: 'p9' } as Row;
    await run({ action_type: 'onboard', user_id: null, action_config: config });
    const { create_in_microsoft: _m, microsoft_license_sku: _s, ...passed } = config; // not passed on by a scheduled run (as before)
    expect(onConfig.mock.calls[0][1]).toEqual({ email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', personal_email: 'pat@home.test', ...passed });
  });

  it('a template whose shared drives have the old names stops the onboarding before its first step', async () => {
    onConfig.mockRestore();
    const res = await userOnboardingService.executeOnboarding(ORG, {
      email: 'new@example.test', first_name: 'New', last_name: 'One', group_ids: [], calendar_subscriptions: [], send_welcome_email: false,
      shared_drive_access: [{ driveId: 'sd1', role: 'reader' } as any],
    });
    expect(res).toMatchObject({ success: false, stepsCompleted: [], errors: [expect.stringContaining('driveId, which is no longer read; use drive_id.')] });
    expect(sent.some((s) => /INTO people/.test(s.sql))).toBe(false);
  });

  it('an offboarding policy with an old name stops the offboarding before its first step', async () => {
    offConfig.mockRestore();
    offTemplate.mockRestore();
    rows.people = rows.person_directory = { id: 'p1', organization_id: ORG, email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee' };
    for (const name of ['target_org_unit_path', 'offboarded_group_email', 'auto_reply_template', 'auto_reply_subject', 'delete_after_days', 'cancel_future_events']) {
      rows.organization_settings = { value: JSON.stringify({ [camel(name)]: 'x' }) };
      for (const start of [
        () => userOffboardingService.executeOffboardingFromConfig(ORG, { person_email: 'pat@example.test' }),
        () => userOffboardingService.executeFromTemplate(ORG, 't2', 'p1'),
      ]) {
        const res = await start();
        expect(res).toMatchObject({ success: false, stepsCompleted: [], errors: [expect.stringContaining(`uses ${camel(name)}, which is no longer read; use ${name}.`)] });
      }
    }
  });

  it('a release record with the old names stops that step with nothing changed', async () => {
    rows.user_lifecycle_logs = { status: 'success', details: { googleId: 'g1', oldEmail: 'pat@example.test', newEmail: 'left.pat@example.test' } };
    const res = await (userOffboardingService as any).releaseAddress(ORG, { person_email: 'left.pat@example.test' }, { id: 'g1', primaryEmail: 'left.pat@example.test' });
    expect(res).toMatchObject({ success: false, google_workspace_id: 'g1', error: expect.stringContaining('does not read that record. Helios changed nothing.') });
    expect(sent).toHaveLength(1);
    expect(sent[0].sql).toContain("details->>'google_workspace_id' = $2 AND COALESCE(details->>'new_email', '') <> ''");
    expect(sent[0].sql).toContain("details->>'googleId' = $2 AND COALESCE(details->>'newEmail', '') <> ''");
  });
});
