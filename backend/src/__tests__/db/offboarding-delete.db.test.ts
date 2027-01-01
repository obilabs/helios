/**
 * An offboarding that ends in "delete now": the account is deleted, at Google
 * and at Microsoft, only when everything the run was asked to keep is
 * confirmed; a try that is repeated does not redo what is done; and a person
 * made again gets back what they had before the offboarding. Through the real
 * routes, the real scheduler and a real database (CI "Seed Schema Contract"
 * job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * The sign-in cookie, Google and Microsoft are stood in for. Google here keeps
 * groups, suspension, org unit and deletion, and every call is recorded.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);
process.env['HELIOS_TRANSFER_POLL_INTERVAL_MS'] = '0';
process.env['HELIOS_TRANSFER_POLL_WINDOW_MS'] = '5';

const org = randomUUID();
const domain = `delete-${org.slice(0, 8)}.example`;
const workspaceAdmin = `workspace-admin@${domain}`;
const at = (name: string) => `${name}@${domain}`;

interface GoogleUser { id: string; primaryEmail: string; aliases: string[]; suspended: boolean; orgUnitPath: string; groups: string[]; deleted?: boolean }
const directory = new Map<string, GoogleUser>();
/** The groups at Google, by address: what they were made with, and their settings. */
const groups = new Map<string, { description?: string; settings: object }>();
const microsoft = new Set<string>();
/** The accounts Microsoft keeps for 30 days after their deletion, with whether sign-in was blocked. */
const deletedAtMicrosoft = new Set<string>();
const blockedAtMicrosoft = new Set<string>();
let holdersAtMicrosoft: { kind: string; id: string; display_name: string | null }[] = [];
/** Addresses with a licence, besides the admin's. */
const licensed = new Set<string>();
let calls: { method: string; args: any }[] = [];
/** What a method does instead of answering: an error to throw, or another answer; for the calls `only` picks. */
const instead = new Map<string, { answer: () => unknown; only?: (args: any) => boolean; times?: number }>();
const error = (code: number, message: string) => Object.assign(new Error(message), { code, statusCode: code, response: { status: code, data: { error: { code, message } } } });
const fails = (method: string, code = 503, over: { only?: (args: any) => boolean; times?: number } = {}) =>
  instead.set(method, { answer: () => { throw error(code, `stand-in ${code}`); }, ...over });
/** Google's answer to a request for a token with a permission nobody authorised. */
const NOT_AUTHORISED = 'unauthorized_client: Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.';
const notAuthorised = (method: string) => instead.set(method, { answer: () => {
  throw Object.assign(new Error(NOT_AUTHORISED), { status: 401, response: { status: 401, data: { error: 'unauthorized_client', error_description: NOT_AUTHORISED.slice(21) } } });
} });
const answersWith = (method: string, answer: () => unknown, only?: (args: any) => boolean) => instead.set(method, { answer, only });
const answers = (method: string, answer: unknown) => answersWith(method, () => answer);
const answersFor = (method: string, only: (args: any) => boolean, answer: unknown) => answersWith(method, () => answer, only);

const find = (key: string, deleted = false): GoogleUser => {
  const k = String(key).toLowerCase();
  const user = [...directory.values()].find((u) => !!u.deleted === deleted && (u.id === k || u.primaryEmail === k || u.aliases.includes(k)));
  if (!user) throw error(404, 'Resource Not Found: userKey');
  return user;
};
let newAccounts = 0;
/** Google's answer about a transfer that is through: each application asked for has a status. */
let transferred: string[] = [];
/** What Google lists of an account's transfers, besides the one the run asked for. */
let listed: unknown[] = [];
const through = (statuses: Record<string, string> = {}, overall = 'completed') => ({ overallTransferStatusCode: overall,
  applicationDataTransfers: transferred.map((applicationId) => ({ applicationId, applicationTransferStatus: statuses[applicationId] ?? 'completed' })) });
const [DRIVE, CALENDAR] = ['55656082996', '435070579839'];
const google: Record<string, (args: any) => unknown> = {
  'users.get': ({ userKey }) => { const u = find(userKey); return { ...u, aliases: [...u.aliases], groups: undefined, name: { givenName: 'G', familyName: 'User' } }; },
  'users.update': ({ userKey, requestBody }) => {
    const user = find(userKey);
    if (requestBody.primaryEmail) { user.aliases.push(user.primaryEmail); user.primaryEmail = requestBody.primaryEmail; }
    if ('suspended' in requestBody) user.suspended = requestBody.suspended;
    if (requestBody.orgUnitPath) user.orgUnitPath = requestBody.orgUnitPath;
    return {};
  },
  'users.aliases.delete': ({ userKey, alias }) => { const u = find(userKey); u.aliases = u.aliases.filter((a) => a !== alias); return {}; },
  'users.delete': ({ userKey }) => { const u = find(userKey); u.deleted = true; u.groups = []; return {}; },
  'users.undelete': ({ userKey, requestBody }) => { const u = find(userKey, true); u.deleted = false; u.orgUnitPath = requestBody.orgUnitPath; return {}; },
  'users.insert': ({ requestBody }) => {
    if (groups.has(requestBody.primaryEmail)) throw error(409, 'Entity already exists.');
    const id = `77${String(Date.now()).slice(-9)}${String(++newAccounts).padStart(8, '0')}`;
    directory.set(id, { id, primaryEmail: requestBody.primaryEmail, aliases: [], suspended: false, orgUnitPath: requestBody.orgUnitPath ?? '/', groups: [] });
    return { id };
  },
  'groups.list': ({ userKey }) => ({ groups: find(userKey).groups.map((email) => ({ id: email, email, name: email })) }),
  // The directory asks by groupKey, the settings by groupUniqueId.
  'groups.get': ({ groupKey, groupUniqueId }) => {
    const email = groupKey ?? groupUniqueId;
    const group = groups.get(email);
    if (!group) throw error(404, 'Resource Not Found: groupKey');
    return groupKey ? { id: email, email, description: group.description } : group.settings;
  },
  'groups.patch': ({ groupUniqueId, requestBody }) => { Object.assign(groups.get(groupUniqueId)!.settings, requestBody); return {}; },
  'groups.insert': ({ requestBody: { email, description } }) => {
    if (groups.has(email)) throw error(409, 'Entity already exists.');
    groups.set(email, { description, settings: {} });
    return { id: email, email };
  },
  'members.delete': ({ groupKey, memberKey }) => { const u = find(memberKey); u.groups = u.groups.filter((g) => g !== groupKey); return {}; },
  'members.insert': ({ groupKey, requestBody }) => {
    const user = [...directory.values()].find((u) => !u.deleted && u.primaryEmail === requestBody.email);
    if (user) user.groups.push(groupKey);
    return {};
  },
  'tokens.list': () => ({ items: [] }),
  'events.list': () => ({ items: [] }),
  'transfers.insert': ({ requestBody }) => { transferred = requestBody.applicationDataTransfers.map((a: any) => a.applicationId); return { id: 'transfer-1' }; },
  'transfers.get': () => through(),
  'transfers.list': () => ({ dataTransfers: listed }),
  'matters.create': () => ({ matterId: 'matter-1' }),
  'matters.holds.create': () => ({ holdId: 'hold-1' }),
  // An edition with Vault in it (Business Plus).
  'licenseAssignments.listForProduct': ({ productId }) => (productId === 'Google-Apps' ? { items: [workspaceAdmin, ...licensed].map((userId) => ({ productId, skuId: '1010020025', userId })) } : {}),
};
async function call(method: string, args: any): Promise<unknown> {
  calls.push({ method, args });
  const other = instead.get(method);
  if (other && (other.only?.(args) ?? true)) {
    if (other.times !== undefined && --other.times < 1) instead.delete(method);
    return other.answer();
  }
  const answer = await google[method]?.(args);
  return answer === undefined ? {} : answer;
}
function recorder(path: string[] = []): any {
  return new Proxy((): undefined => undefined, {
    get: (_t, key): any => (typeof key === 'symbol' || key === 'then' ? undefined : recorder([...path, key])),
    apply: async (_t, _self, args) => ({ data: await call(path.join('.'), args[0]) }),
  });
}
jest.unstable_mockModule('googleapis', () => ({ google: new Proxy({}, { get: () => () => recorder() }) }));
jest.unstable_mockModule('google-auth-library', () => ({ JWT: class { async authorize() { return {}; } } }));
const { microsoftGraphService } = await import('../../services/microsoft-graph.service.js');
const graph = (method: string) => async (id: string) => call(`microsoft.${method}`, { id });
Object.assign(google, {
  'microsoft.readAccount': ({ id }: any): unknown => (microsoft.has(id) ? { id, sign_in_name: `${id}@${domain}`, proxy_addresses: [], is_account_enabled: !blockedAtMicrosoft.has(id) } : null),
  'microsoft.getUserLicenses': () => [{ skuId: 'sku-1' }],
  'microsoft.disableUser': ({ id }: any) => { blockedAtMicrosoft.add(id); },
  'microsoft.enableUser': ({ id }: any) => { blockedAtMicrosoft.delete(id); },
  'microsoft.deleteUser': ({ id }: any) => { microsoft.delete(id); deletedAtMicrosoft.add(id); },
  'microsoft.readDeletedAccount': ({ id }: any) => (deletedAtMicrosoft.has(id) ? { deleted_at: '2026-12-01T10:00:00Z' } : null),
  'microsoft.restoreDeletedAccount': ({ id }: any) => { deletedAtMicrosoft.delete(id); microsoft.add(id); },
});
Object.assign(microsoftGraphService, {
  initialize: async () => true, readAccount: graph('readAccount'),
  disableUser: graph('disableUser'), enableUser: graph('enableUser'), getUserLicenses: async () => [{ skuId: 'sku-1' }], removeLicense: graph('removeLicense'), deleteUser: graph('deleteUser'),
  readDeletedAccount: graph('readDeletedAccount'), restoreDeletedAccount: graph('restoreDeletedAccount'), addressHolders: async () => holdersAtMicrosoft,
});
jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  auth: { api: { getSession: async ({ headers }: { headers: Headers }) => {
    const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
    return id ? { user: { id, email: at(id), organizationId: org }, session: { token: `t-${id}` } } : null;
  } } },
}));

const { db } = await import('../../database/connection.js');

run('An offboarding that deletes the account (real database)', () => {
  interface Person { id: string; email: string; googleId: string; microsoftId: string }
  let owner: Person;
  let manager: Person;
  let templateId: string;
  let app: Express;
  let processDue: () => Promise<unknown>;
  let service: any;
  let times: { limit_ms: number; retry_ms: number };
  let made = 0;

  async function person(name: string, has: { account?: boolean; google?: boolean; microsoft?: boolean; groups?: string[]; orgUnit?: string } = {}): Promise<Person> {
    const p: Person = { id: randomUUID(), email: at(`${name}-${++made}`), googleId: `1${String(Date.now()).slice(-9)}${String(made).padStart(11, '0')}`, microsoftId: randomUUID() };
    await db.query(`INSERT INTO people (id, organization_id, person_type, first_name, last_name, email, reports_to_id) VALUES ($1, $2, 'staff', $3, 'Test', $4, $5)`,
      [p.id, org, name, p.email, manager?.id ?? null]);
    const { createAccount } = await import('../../lib/accounts.js');
    if (has.account !== false) await createAccount({ personId: p.id, organizationId: org, email: p.email, status: 'active' });
    const link = (source: string, externalId: string) => db.query(
      `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, $3, $4, $5)`, [org, p.id, source, externalId, p.email]);
    if (has.google !== false) {
      directory.set(p.googleId, { id: p.googleId, primaryEmail: p.email, aliases: [], suspended: false, orgUnitPath: has.orgUnit ?? '/Staff', groups: [...(has.groups ?? [])] });
      await link('google_workspace', p.googleId);
    }
    if (has.microsoft) { microsoft.add(p.microsoftId); await link('microsoft_365', p.microsoftId); }
    return p;
  }

  const as = (who: Person) => ({ Cookie: `session=${who.id}` });
  const offboard = (body: object) => request(app).post('/r/offboard').set(as(owner)).send(body);
  const DELETE_NOW = { delete_account: true, delete_immediately: true };
  const logOf = async (p: Person, step?: string) => (await db.query(
    `SELECT action_step, status, step_description, error_message, details FROM user_lifecycle_logs
      WHERE organization_id = $1 AND user_id = $2 AND ($3::text IS NULL OR action_step = $3) ORDER BY executed_at, step_order`, [org, p.id, step ?? null])).rows;
  const isDeletedInHelios = async (p: Person) => (await db.query('SELECT deleted_at FROM people WHERE id = $1', [p.id])).rows[0].deleted_at !== null;
  const statusOf = async (p: Person) => (await db.query('SELECT status FROM accounts WHERE id = $1', [p.id])).rows[0].status;
  const called = (method: string) => calls.filter((c) => c.method === method);
  const deletes = () => calls.filter((c) => ['users.delete', 'microsoft.deleteUser'].includes(c.method)).length;
  const action = async (id: string) => (await db.query('SELECT status, retry_count, error_message FROM scheduled_user_actions WHERE id = $1', [id])).rows[0];
  const makeDue = (id: string) => db.query(`UPDATE scheduled_user_actions SET scheduled_for = now() - interval '1 minute' WHERE id = $1`, [id]);

  /** Schedules the offboarding; `stored` puts settings in the row as they are, past the checks of the route. */
  async function schedule(p: Person, config_overrides: object, stored?: object): Promise<string> {
    const res = await offboard({ person_id: p.id, template_id: templateId, config_overrides, scheduled_for: '2031-01-01T09:00:00Z' });
    expect(res.status).toBe(201);
    if (stored) await db.query('UPDATE scheduled_user_actions SET config_overrides = $2 WHERE id = $1', [res.body.data.id, JSON.stringify(stored)]);
    await makeDue(res.body.data.id);
    return res.body.data.id;
  }
  /** Runs until the action is no longer tried again. */
  async function settle(id: string) {
    let row = await action(id);
    for (let i = 0; i < 6 && row.status === 'pending'; i++) { await processDue(); row = await action(id); }
    return row;
  }

  /** The three ways an offboarding is started. Each gives what it failed at and what it said. */
  const WAYS: Record<string, (p: Person, settings: any) => Promise<{ failed: string[]; said: string }>> = {
    'a template, now': async (p, config_overrides) => {
      const { body } = await offboard({ person_id: p.id, template_id: templateId, config_overrides });
      return { failed: body.data?.steps_failed, said: body.data?.errors.join('\n') };
    },
    'a raw config': async (p, settings) => {
      const { body } = await offboard({ config: { person_email: p.email, manager_email: manager.email, account_action: 'suspend_immediately', ...settings } });
      return { failed: body.data?.steps_failed, said: body.data?.errors.join('\n') };
    },
    'a scheduled action': async (p, settings) => {
      const row = await settle(await schedule(p, settings));
      const last = (await logOf(p)).filter((l: any) => l.status === 'failed').map((l: any) => l.action_step);
      return { failed: [...new Set<string>(last)], said: row.error_message };
    },
  };

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query('INSERT INTO organizations (id, name, domain) VALUES ($1, $2, $3)', [org, 'Offboarding delete', domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    await db.query(`INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain) VALUES ($1, $2, $3, $4)`,
      [org, JSON.stringify({ client_email: at('robot'), private_key: 'stand-in' }), workspaceAdmin, domain]);
    directory.set('900000000000000000001', { id: '900000000000000000001', primaryEmail: workspaceAdmin, aliases: [], suspended: false, orgUnitPath: '/', groups: [] });
    owner = await person('owner');
    await bootstrapOwner(owner.id, org);
    manager = await person('manager');
    templateId = (await db.query(
      `INSERT INTO offboarding_templates (organization_id, name, drive_action, email_action, account_action, remove_from_all_groups, revoke_oauth_tokens,
         sign_out_all_devices, reset_password, calendar_decline_future_meetings, calendar_transfer_meeting_ownership, remove_signature)
       VALUES ($1, 'Plain', 'keep', 'keep', 'suspend_immediately', true, false, true, true, false, false, false) RETURNING id`, [org])).rows[0].id;
    app = express();
    app.use(express.json());
    app.use('/r', (await import('../../routes/lifecycle.routes.js')).default);
    app.use('/o', (await import('../../routes/organization.routes.js')).default);
    service = (await import('../../services/user-offboarding.service.js')).userOffboardingService;
    times = (await import('../../lib/restore-microsoft.js')).RESTORE_TIMES;
    times.retry_ms = 5;
    const { scheduledActionService } = await import('../../services/scheduled-action.service.js');
    // Only this organization's due actions: the database is shared with other suites.
    const pending = scheduledActionService.getPendingActions.bind(scheduledActionService);
    jest.spyOn(scheduledActionService, 'getPendingActions').mockImplementation((_all, limit) => pending(org, limit));
    processDue = () => scheduledActionService.processPendingActions(50);
  });
  beforeEach(() => { calls = []; listed = []; instead.clear(); holdersAtMicrosoft = []; });
  afterAll(async () => { await db.close(); });

  describe('deletes only what it kept', () => {
    const TRANSFER = { drive_action: 'transfer_manager' };
    const running = { overallTransferStatusCode: 'inProgress', applicationDataTransfers: [] as unknown[] };
    /** Each step that keeps data, and each way it can end other than confirmed. */
    const NOT_CONFIRMED: [string, object, string, (leaver: Person) => void][] = [
      ['the transfer is refused', TRANSFER, 'transfer_drive_files', () => fails('transfers.insert', 403)],
      ['the new owner cannot be read', TRANSFER, 'transfer_drive_files', () => fails('users.get', 404, { only: (a) => a.userKey === manager.googleId || a.userKey === manager.email })],
      ['the transfer has no id', TRANSFER, 'transfer_drive_files', () => answers('transfers.insert', {})],
      ['the transfer is still running', TRANSFER, 'transfer_drive_files', () => answers('transfers.get', running)],
      ['the transfer has a status nobody knows', TRANSFER, 'transfer_drive_files', () => answers('transfers.get', {})],
      ['the transfer cannot be followed', TRANSFER, 'transfer_drive_files', () => fails('transfers.get')],
      ['the transfer failed', TRANSFER, 'transfer_drive_files', () => answers('transfers.get', { overallTransferStatusCode: 'failed' })],
      ['one part of the transfer failed', TRANSFER, 'transfer_drive_files', () => answersWith('transfers.get', () => through({ [DRIVE]: 'failed' }))],
      ['one part of the transfer failed, in capitals', TRANSFER, 'transfer_drive_files', () => answersWith('transfers.get', () => through({ [DRIVE]: 'FAILED' }))],
      ['the transfer is finished and one part of it is not', { ...TRANSFER, calendar_transfer_meeting_ownership: true }, 'transfer_drive_files', () => answersWith('transfers.get', () => through({ [DRIVE]: 'inProgress' }))],
      ['the transfer is finished and a part nobody asked for is not', TRANSFER, 'transfer_drive_files', () => answersWith('transfers.get', () => { transferred = [DRIVE, 'another-app']; return through({ 'another-app': 'pending' }); })],
      ['the transfer is finished and says nothing about its parts', TRANSFER, 'transfer_drive_files', () => answers('transfers.get', { overallTransferStatusCode: 'completed' })],
      ['the transfer is finished with an empty list of parts', TRANSFER, 'transfer_drive_files', () => answers('transfers.get', { overallTransferStatusCode: 'completed', applicationDataTransfers: [] })],
      ['the transfer is finished and leaves out the calendar', { ...TRANSFER, calendar_transfer_meeting_ownership: true }, 'transfer_calendar_events', () => answersWith('transfers.get', () => { transferred = [DRIVE]; return through(); })],
      ['Google answers with another account than the one linked to the new owner', TRANSFER, 'transfer_drive_files', () => answersFor('users.get', (a) => a.userKey === manager.googleId, { id: '990000000000000000009', primaryEmail: manager.email })],
      ['the calendar goes with a transfer still running', { ...TRANSFER, calendar_transfer_meeting_ownership: true }, 'transfer_calendar_events', () => answers('transfers.get', running)],
      ['the calendar was to go without the files', { calendar_transfer_meeting_ownership: true }, 'transfer_calendar_events', () => undefined],
      ['nobody was chosen for the calendar', { ...TRANSFER, calendar_transfer_meeting_ownership: true, calendar_transfer_to_manager: false }, 'transfer_calendar_events', () => undefined],
      ['the old address could not be released', { email_release_address: true }, 'release_address', () => fails('users.update', 503, { only: (a) => !!a.requestBody.primaryEmail })],
      ['the old address is someone else\'s group', { email_release_address: true }, 'release_address', (p) => { groups.set(p.email, { settings: {} }); }],
      ['Google did not take a setting of the group on the old address', { email_release_address: true }, 'release_address', () => fails('groups.patch', 403)],
    ];
    for (const [way, start] of Object.entries(WAYS)) {
      it.each(NOT_CONFIRMED)(`${way}: %s, so the account stays at both providers, suspended`, async (_what, settings, step, arrange) => {
        const leaver = await person('leaver', { microsoft: true });
        arrange(leaver);
        const { failed, said } = await start(leaver, { ...settings, ...DELETE_NOW });
        expect(deletes()).toBe(0);
        expect(failed).toEqual(expect.arrayContaining(['delete_account', 'm365_offboard']));
        expect(said).toMatch(new RegExp(`The Google Workspace account was not deleted, because .*${step} \\(`));
        expect(said).toMatch(new RegExp(`The Microsoft 365 account was not deleted, because .*${step} \\(`));
        const rows = await logOf(leaver, 'delete_account');
        expect(rows.every((r: any) => r.status === 'failed')).toBe(true);
        expect(rows.at(-1)).toMatchObject({ error_message: expect.stringContaining(step), details: { deleted: false, unconfirmed_steps: expect.arrayContaining([step]) } });
        expect([directory.get(leaver.googleId)!.suspended, called('microsoft.disableUser').length > 0, await isDeletedInHelios(leaver), await statusOf(leaver)])
          .toEqual([true, true, false, 'suspended']);
      });
    }

    it.each([
      ['archiving the files', { drive_action: 'archive' }, 'transfer_drive_files'],
      ['keeping the files for a number of days', { drive_action: 'delete' }, 'transfer_drive_files'],
      ['archiving the mailbox', { email_action: 'archive' }, 'archive_mailbox'],
      ['a Vault hold', { preserve_with_vault: true }, 'preserve_vault'],
    ])('stored settings that ask for %s: a scheduled run does not delete and is not repeated', async (_what, stored, step) => {
      const leaver = await person('leaver', { microsoft: true });
      const row = await settle(await schedule(leaver, {}, { ...stored, ...DELETE_NOW }));
      expect([row.status, row.retry_count, deletes()]).toEqual(['failed', 0, 0]);
      expect(row.error_message).toMatch(new RegExp(`The Google Workspace account was not deleted, because .*${step} \\(`));
      expect(directory.get(leaver.googleId)!.suspended).toBe(true);
    });

    it('an address released earlier with something left undone is not confirmed by asking again', async () => {
      const leaver = await person('leaver', { microsoft: true });
      fails('groups.patch', 403);
      await WAYS['a raw config'](leaver, { email_release_address: true });
      instead.clear();
      for (const _run of [1, 2]) {
        const { failed, said } = await WAYS['a raw config'](leaver, { email_release_address: true, ...DELETE_NOW });
        expect([failed.includes('delete_account'), deletes()]).toEqual([true, 0]);
        expect(said).toMatch(/release_address \(the earlier release of the address left something undone/);
      }
    });

    it('an address released completely earlier is confirmed', async () => {
      const leaver = await person('leaver');
      await WAYS['a raw config'](leaver, { email_release_address: true });
      await WAYS['a raw config'](leaver, { email_release_address: true, ...DELETE_NOW });
      expect(deletes()).toBe(1);
    });

    it.each(['keep_active', 'suspend_immediately'])('kept back with account_action %s: suspended, and the log says when that is why', async (account_action) => {
      const leaver = await person('leaver', { microsoft: true });
      answers('transfers.get', running);
      await WAYS['a raw config'](leaver, { ...TRANSFER, ...DELETE_NOW, account_action, license_action: 'remove_immediately' });
      expect([directory.get(leaver.googleId)!.suspended, called('microsoft.disableUser').length, called('microsoft.removeLicense').length, deletes()]).toEqual([true, 1, 0, 0]);
      expect((await logOf(leaver, 'suspend_account')).map((l: any) => [l.status, l.step_description]))
        .toEqual([['success', account_action === 'keep_active' ? 'Suspended because the account was not deleted.' : null]]);
    });

    it('a transfer finished in capitals is confirmed', async () => {
      const leaver = await person('leaver');
      answersWith('transfers.get', () => through({ [DRIVE]: 'COMPLETED', [CALENDAR]: 'Completed' }, 'COMPLETED'));
      await WAYS['a raw config'](leaver, { ...TRANSFER, calendar_transfer_meeting_ownership: true, ...DELETE_NOW });
      expect(directory.get(leaver.googleId)!.deleted).toBe(true);
    });

    const part = (applicationTransferStatus?: string) => ({ applicationId: DRIVE, applicationTransferStatus });
    const lists = (...transfers: object[]) => () => { listed = transfers.map((t, i) => ({ id: `other-${i + 1}`, ...t })); };
    const UNFINISHED: [string, () => void, RegExp][] = [
      ['one is running', lists({ overallTransferStatusCode: 'completed', applicationDataTransfers: [part('completed')] }, { overallTransferStatusCode: 'inProgress', applicationDataTransfers: [part('inProgress')] }), /a transfer of files from this account \(other-2\).*"gw transfer status other-2"/],
      ['a part of one is running', lists({ overallTransferStatusCode: 'completed', applicationDataTransfers: [part('completed'), part('pending')] }), /\(other-1\)/],
      ['a part of a failed one is running', lists({ overallTransferStatusCode: 'failed', applicationDataTransfers: [part('failed'), part('inProgress')] }), /\(other-1\)/],
      ['one says nothing of its parts', lists({ overallTransferStatusCode: 'completed' }), /\(other-1\)/],
      ['one has a status nobody knows', lists({}), /\(other-1\)/],
      ['two are running', lists({}, {}), /2 transfers of files .*\(other-1, other-2\)/],
      ['the list cannot be read', () => fails('transfers.list', 403), /could not ask Google .*Hand over Drive and Calendar/],
      ['the list goes on', () => answers('transfers.list', { dataTransfers: [], nextPageToken: 'more' }), /did not list all of them/],
    ];
    for (const [way, start] of Object.entries(WAYS)) {
      it.each(UNFINISHED)(`${way}, transfers nobody asked this run for: %s, so the account stays at both, suspended`, async (_what, arrange, why) => {
        const leaver = await person('leaver', { microsoft: true });
        arrange();
        const { failed, said } = await start(leaver, DELETE_NOW);
        expect([deletes(), called('transfers.list').map((c) => c.args.oldOwnerUserId)]).toEqual([0, [leaver.googleId]]);
        expect(failed).toEqual(expect.arrayContaining(['delete_account', 'm365_offboard']));
        expect(said).toMatch(why);
        expect(said).toContain(`Once it is safe, run "gw offboard ${leaver.email} --delete" in the Developer Console in Helios.`);
        expect([directory.get(leaver.googleId)!.suspended, called('microsoft.disableUser').length, await isDeletedInHelios(leaver), await statusOf(leaver)]).toEqual([true, 1, false, 'suspended']);
      });
    }

    const NOT_SEEN = /^Helios could not look at transfers of files that were started outside Helios: the permission "Hand over Drive and Calendar" is not granted\.$/m;
    it.each(Object.entries(WAYS))('%s, the permission for transfers not granted, and none asked for: deleted, and the reply, the log and the event say what was not looked at', async (_way, start) => {
      const leaver = await person('leaver', { microsoft: true });
      notAuthorised('transfers.list');
      const { said } = await start(leaver, DELETE_NOW);
      expect([directory.get(leaver.googleId)!.deleted, microsoft.has(leaver.microsoftId)]).toEqual([true, false]);
      expect(said).toMatch(NOT_SEEN);
      expect(await logOf(leaver, 'delete_account')).toEqual([expect.objectContaining({
        status: 'success', step_description: expect.stringMatching(NOT_SEEN), details: expect.objectContaining({ transfers_checked: false }) })]);
      const event = await db.query(`SELECT metadata FROM security_events WHERE user_id = $1 AND event_type = 'user.offboarded'`, [leaver.id]);
      expect(event.rows).toEqual([{ metadata: expect.objectContaining({ success: true, transfersNotSeen: expect.stringMatching(NOT_SEEN) }) }]);
    });

    it.each<[string, object]>([
      ['the files', { drive_action: 'transfer_manager' }], ['the calendar', { calendar_transfer_meeting_ownership: true }],
    ])('the permission is not granted, and the run was to hand over %s: suspended, not deleted', async (_what, settings) => {
      const leaver = await person('leaver', { microsoft: true });
      for (const method of ['transfers.list', 'transfers.insert']) notAuthorised(method);
      const { said } = await WAYS['a raw config'](leaver, { ...settings, ...DELETE_NOW });
      expect([deletes(), directory.get(leaver.googleId)!.suspended]).toEqual([0, true]);
      expect(said).not.toMatch(NOT_SEEN);
    });

    describe('the permission is not granted, and Helios started a transfer before', () => {
      /** A run that hands over the files and deletes nothing, with Google's answer about the transfer. */
      const handedOver = async (arrange: () => void) => {
        const leaver = await person('leaver', { microsoft: true });
        arrange();
        await WAYS['a raw config'](leaver, TRANSFER);
        instead.clear();
        calls = [];
        notAuthorised('transfers.list');
        return leaver;
      };
      const left = (p: Person) => [deletes(), !!directory.get(p.googleId)!.deleted, directory.get(p.googleId)!.suspended];

      it.each(Object.entries(WAYS))('%s: suspended, and the reply names the transfer, the reason and both ways out', async (_way, start) => {
        const leaver = await handedOver(() => answers('transfers.get', running));
        const { failed, said } = await start(leaver, DELETE_NOW);
        expect([failed.includes('delete_account'), ...left(leaver)]).toEqual([true, 0, false, true]);
        expect(said).toMatch(/Helios started a transfer of files from this account, or from one that had its address before, \(transfer-1, asked for on \d{4}-\d\d-\d\d\) and has no record that it has finished\. Helios cannot ask Google, because the permission "Hand over Drive and Calendar" is not granted\. Grant that permission in Google and try again, or delete the person in Helios with "Delete in Google"/);
        expect(said).not.toMatch(NOT_SEEN);
      });

      it.each<[string, () => void]>([
        ['completed', () => undefined], ['failed', () => answers('transfers.get', { overallTransferStatusCode: 'failed' })],
        ['was refused', () => fails('transfers.insert', 403)], ['was not authorised', () => notAuthorised('transfers.insert')],
      ])('it %s: deleted', async (_what, arrange) => {
        const leaver = await handedOver(arrange);
        const { said } = await WAYS['a raw config'](leaver, DELETE_NOW);
        expect(directory.get(leaver.googleId)!.deleted).toBe(true);
        expect(said).toMatch(NOT_SEEN);
      });

      it.each([['still moves files', 'inProgress', [0, false]], ['is done', 'completed', [1, true]]])('one part of it failed and the other %s', async (_what, drive, after) => {
        const leaver = await handedOver(() => answers('transfers.get', { overallTransferStatusCode: 'failed', applicationDataTransfers: [
          { applicationId: CALENDAR, applicationTransferStatus: 'failed' }, { applicationId: DRIVE, applicationTransferStatus: drive }] }));
        await WAYS['a raw config'](leaver, { ...DELETE_NOW, account_action: 'keep_active' });
        expect([called('users.delete').length, !!directory.get(leaver.googleId)!.deleted]).toEqual(after);
      });

      it('Google did not say whether it took it: suspended', async () => {
        const leaver = await handedOver(() => fails('transfers.insert', 503));
        const { said } = await WAYS['a raw config'](leaver, DELETE_NOW);
        expect(left(leaver)).toEqual([0, false, true]);
        expect(said).toMatch(/Helios started a transfer of files from this account, or from one that had its address before, \(asked for on /);
      });

      it('the records cannot be read: suspended', async () => {
        const leaver = await handedOver(() => undefined);
        const query = db.query.bind(db);
        const spy = jest.spyOn(db, 'query').mockImplementation(((sql: string, ...rest: any[]) => (
          /FROM user_lifecycle_logs[^]*transfer_drive_files/.test(sql) ? Promise.reject(new Error('stand-in: not readable')) : (query as any)(sql, ...rest))) as any);
        try {
          const { said } = await WAYS['a raw config'](leaver, DELETE_NOW);
          expect(left(leaver)).toEqual([0, false, true]);
          expect(said).toMatch(/Helios could not read its own records of transfers of files from this account\..*"Delete in Google"/);
        } finally { spy.mockRestore(); }
      });
    });

    it('a transfer is on record, with the account it is from, before Google is asked for it; one that cannot be recorded is not asked for', async () => {
      const { securityAudit } = await import('../../services/security-audit.service.js');
      const rows = async (p: Person) => (await db.query(
        `SELECT action, outcome, target_name, changes_before, changes_after FROM audit_logs WHERE organization_id = $1 AND target_type = 'google_account' AND target_id = $2 ORDER BY chain_seq`, [org, p.googleId])).rows;
      const leaver = await person('leaver');
      let before: any[] = [];
      answersWith('transfers.insert', () => rows(leaver).then((found) => { before = found; transferred = [DRIVE]; return { id: 'transfer-1' }; }) as unknown);
      await WAYS['a raw config'](leaver, TRANSFER);
      expect(before).toEqual([expect.objectContaining({
        action: 'data_transfer.create.requested', target_name: leaver.email, changes_before: { new_owner_id: manager.googleId, application_ids: [DRIVE] } })]);
      expect((await rows(leaver)).slice(1).map((r: any) => [r.action, r.outcome, r.changes_after.transfer_id])).toEqual([
        ['data_transfer.create', 'success', 'transfer-1'], ['data_transfer.finish', 'success', 'transfer-1']]);

      const other = await person('leaver');
      calls = [];
      instead.clear();
      const write = securityAudit.logRequired.bind(securityAudit);
      const spy = jest.spyOn(securityAudit, 'logRequired').mockImplementation(async (entry: any) => {
        if (entry.action === 'data_transfer.create.requested') throw new Error('stand-in: not written');
        return write(entry);
      });
      try { await WAYS['a raw config'](other, { ...TRANSFER, ...DELETE_NOW }); } finally { spy.mockRestore(); }
      expect([called('transfers.insert').length, deletes(), directory.get(other.googleId)!.suspended]).toEqual([0, 0, true]);
    });

    it('a transfer that was confirmed, and then the permission is gone: suspended, not deleted', async () => {
      const leaver = await person('leaver');
      notAuthorised('transfers.list');
      const { said } = await WAYS['a raw config'](leaver, { ...TRANSFER, ...DELETE_NOW });
      expect([deletes(), directory.get(leaver.googleId)!.suspended]).toEqual([0, true]);
      expect(said).toMatch(/could not ask Google whether files/);
    });

    it.each<[string, () => void]>([
      ['a refusal that only mentions it', () => { throw Object.assign(new Error(NOT_AUTHORISED), { code: 401, response: { status: 401, data: { error: { message: NOT_AUTHORISED } } } }); }],
      ['another refusal of the token', () => { throw Object.assign(new Error('invalid_grant: Invalid email or User ID'), { response: { status: 400, data: { error: 'invalid_grant' } } }); }],
      ['a token that lacks the permission', () => { throw Object.assign(new Error('Insufficient Permission'), { code: 403, response: { status: 403, data: { error: { errors: [{ reason: 'insufficientPermissions' }] } } } }); }],
    ])('any other failure to read the list, %s: suspended, not deleted', async (_what, answer) => {
      const leaver = await person('leaver');
      answersWith('transfers.list', answer);
      await WAYS['a raw config'](leaver, DELETE_NOW);
      expect([deletes(), directory.get(leaver.googleId)!.suspended]).toEqual([0, true]);
    });

    it('Google never answers for the list: given up after five seconds, and suspended', async () => {
      const leaver = await person('leaver');
      answersWith('transfers.list', () => new Promise(() => undefined));
      const began = Date.now();
      let waited = 0;
      answersWith('users.update', () => { waited ||= Date.now() - began; return google['users.update']({ userKey: leaver.googleId, requestBody: { suspended: true } }); }, (a) => a.requestBody.suspended === true);
      const { said } = await WAYS['a raw config'](leaver, DELETE_NOW);
      expect([deletes(), directory.get(leaver.googleId)!.suspended]).toEqual([0, true]);
      expect(said).toMatch(/could not ask Google whether files of this account are still being transferred: Google did not answer in time\)/);
      expect(waited).toBeGreaterThanOrEqual(4_900);
      expect(waited).toBeLessThan(15_000);
    });

    it('transfers that are over do not hold it back, and without a deletion nobody asks', async () => {
      const leaver = await person('leaver');
      lists({ overallTransferStatusCode: 'COMPLETED', applicationDataTransfers: [part('Completed'), part('failed')] }, { overallTransferStatusCode: 'failed' })();
      await WAYS['a raw config'](leaver, {});
      expect(called('transfers.list')).toEqual([]);
      await WAYS['a raw config'](leaver, DELETE_NOW);
      expect([called('transfers.list').length, directory.get(leaver.googleId)!.deleted]).toEqual([1, true]);
    });

    it('"Delete in Google" on the person, outside an offboarding, deletes without asking for the list', async () => {
      const leaver = await person('leaver');
      lists({ overallTransferStatusCode: 'inProgress' })();
      expect((await request(app).delete(`/o/users/${leaver.id}`).set(as(owner)).send({ google_action: 'delete' })).status).toBe(200);
      expect([directory.get(leaver.googleId)!.deleted, called('transfers.list')]).toEqual([true, []]);
    });

    it('held back with only a Google account: the reply names the person\'s own deletion in Helios', async () => {
      const leaver = await person('leaver');
      lists({ overallTransferStatusCode: 'inProgress' })();
      expect((await WAYS['a raw config'](leaver, DELETE_NOW)).said).toContain('Once it is safe, delete the person in Helios with "Delete in Google".');
      expect(deletes()).toBe(0);
    });

    it('everything confirmed: deleted at both, after the steps that keep data', async () => {
      const leaver = await person('leaver', { microsoft: true });
      const { failed } = await WAYS['a raw config'](leaver, { ...TRANSFER, calendar_transfer_meeting_ownership: true, email_release_address: true, ...DELETE_NOW });
      expect(failed).toEqual([]);
      const order = calls.map((c) => c.method);
      const last = Math.max(order.lastIndexOf('transfers.get'), order.lastIndexOf('groups.insert'));
      expect(last).toBeGreaterThan(-1);
      expect(order.indexOf('microsoft.deleteUser')).toBeGreaterThan(last);
      expect(order.indexOf('users.delete')).toBeGreaterThan(last);
      expect([directory.get(leaver.googleId)!.deleted, microsoft.has(leaver.microsoftId), await isDeletedInHelios(leaver)]).toEqual([true, false, true]);
    });

    it('a step that keeps nothing does not hold the deletion back, and the run is not repeated', async () => {
      const leaver = await person('leaver');
      fails('users.signOut');
      const row = await settle(await schedule(leaver, DELETE_NOW));
      expect([row.status, row.retry_count, called('users.delete').length, directory.get(leaver.googleId)!.deleted]).toEqual(['failed', 0, 1, true]);
    });

    it('nothing asked to be kept: "delete now" deletes, whatever the snapshot has', async () => {
      const leaver = await person('leaver');
      fails('groups.list', 403);
      await WAYS['a raw config'](leaver, DELETE_NOW);
      expect(directory.get(leaver.googleId)!.deleted).toBe(true);
    });

    it('a transfer in a run that deletes nothing: accepted is enough, as the row says', async () => {
      const leaver = await person('leaver');
      answers('transfers.get', running);
      const res = await offboard({ person_id: leaver.id, template_id: templateId, config_overrides: TRANSFER });
      expect([res.status, res.body.data?.steps_failed]).toEqual([200, []]);
      expect((await logOf(leaver, 'transfer_drive_files'))[0].details).toMatchObject({ transfer_confirmed: false, transfer_id: 'transfer-1' });
    });

    it('the files are never given to the person who is leaving', async () => {
      const leaver = await person('leaver');
      const { failed, said } = await WAYS['a raw config'](leaver, { drive_action: 'transfer_user', drive_transfer_to_person_id: leaver.id, ...DELETE_NOW });
      expect([failed, called('transfers.insert'), deletes()]).toEqual([['transfer_drive_files', 'delete_account'], [], 0]);
      expect(said).toContain('the person who is leaving');
    });
  });

  describe('someone with only a Microsoft 365 account', () => {
    const only = () => person('leaver', { google: false, microsoft: true });
    const heliosRows = async (p: Person) => (await logOf(p, 'delete_helios_account')).map((l: any) => l.status);
    /** Only what can be done without a Google account: the run can then end as completed. */
    const ALONE = { remove_from_all_groups: false, sign_out_all_devices: false, reset_password: false, ...DELETE_NOW };
    const KEPT = /^The person was not deleted in Helios/m;

    it.each(Object.keys(WAYS))('%s: deleted at Microsoft, and then in Helios', async (way) => {
      const leaver = await only();
      let before: boolean | undefined;
      answersWith('microsoft.deleteUser', async () => { before = await isDeletedInHelios(leaver); microsoft.delete(leaver.microsoftId); });
      const { failed, said } = await WAYS[way]!(leaver, DELETE_NOW);
      expect([failed, before, microsoft.has(leaver.microsoftId), await isDeletedInHelios(leaver), await heliosRows(leaver)]).toEqual([[], false, false, true, ['success']]);
      expect(said ?? '').not.toMatch(KEPT);
    });

    it.each<[string, object, () => void]>([
      ['Microsoft refuses it', {}, () => fails('microsoft.deleteUser', 403)],
      ['Microsoft does not answer', {}, () => answersWith('microsoft.deleteUser', () => { throw new Error('timeout'); })],
      ['Microsoft does not say whether the account exists', {}, () => fails('microsoft.readAccount')],
      ['it is not there, and Microsoft does not say whether it is deleted', {}, () => { answers('microsoft.readAccount', null); fails('microsoft.readDeletedAccount'); }],
      ['the deletion is kept back', { drive_action: 'transfer_manager' }, () => undefined],
    ])('%s: the person is kept, and the reply and the log say so', async (_what, settings, arrange) => {
      const leaver = await only();
      arrange();
      const { failed, said } = await WAYS['a template, now'](leaver, { ...settings, ...DELETE_NOW });
      expect([failed, await isDeletedInHelios(leaver), await heliosRows(leaver), microsoft.has(leaver.microsoftId)]).toEqual([['m365_offboard'], false, ['skipped'], true]);
      expect(said).toMatch(KEPT);
    });

    it('Helios has no connection to Microsoft: the person is kept', async () => {
      const leaver = await only();
      const connected = jest.spyOn(microsoftGraphService, 'initialize').mockResolvedValue(false);
      try {
        expect((await WAYS['a template, now'](leaver, DELETE_NOW)).said).toMatch(KEPT);
      } finally { connected.mockRestore(); Object.assign(microsoftGraphService, { initialize: async () => true }); }
      expect(await isDeletedInHelios(leaver)).toBe(false);
    });

    const answerLost = (p: Person) => answersWith('microsoft.deleteUser', () => { microsoft.delete(p.microsoftId); deletedAtMicrosoft.add(p.microsoftId); throw new Error('timeout'); });
    it('no answer though Microsoft deleted it: looked at again, and done', async () => {
      const leaver = await only();
      answerLost(leaver);
      const id = await schedule(leaver, ALONE);
      await processDue();
      expect([(await action(id)).status, called('microsoft.deleteUser').length, await isDeletedInHelios(leaver)]).toEqual(['completed', 1, true]);
    });

    it('no answer, and it cannot be looked at either: not confirmed, and the next try finds it deleted', async () => {
      const leaver = await only();
      answerLost(leaver);
      fails('microsoft.readDeletedAccount', 503, { times: 1 });
      const id = await schedule(leaver, ALONE);
      await processDue();
      expect([(await action(id)).status, await isDeletedInHelios(leaver)]).toEqual(['pending', false]);
      expect((await logOf(leaver, 'm365_offboard'))[0].error_message).toMatch(/Microsoft 365 did not confirm whether the account was deleted \(timeout\)/);
      expect([(await settle(id)).status, called('microsoft.deleteUser').length, await isDeletedInHelios(leaver)]).toEqual(['completed', 1, true]);
    });

    it.each(Object.keys(WAYS))('%s, deleted at Microsoft before: done, and the reply and the log say so', async (way) => {
      const leaver = await only();
      microsoft.delete(leaver.microsoftId);
      deletedAtMicrosoft.add(leaver.microsoftId);
      const { failed, said } = await WAYS[way]!(leaver, ALONE);
      expect([failed, deletes(), await isDeletedInHelios(leaver)]).toEqual([[], 0, true]);
      const ALREADY = /^This Microsoft 365 account was deleted already on 2026-12-01; Microsoft keeps it until about 2026-12-31\.$/m;
      if (way !== 'a scheduled action') expect(said).toMatch(ALREADY);
      expect((await logOf(leaver, 'm365_offboard'))[0]).toMatchObject({ status: 'success', step_description: expect.stringMatching(ALREADY) });
    });

    it('deleted at Microsoft before, and the files are not confirmed kept: the reply says both', async () => {
      const leaver = await only();
      microsoft.delete(leaver.microsoftId);
      deletedAtMicrosoft.add(leaver.microsoftId);
      const { failed, said } = await WAYS['a template, now'](leaver, { drive_action: 'transfer_manager', ...DELETE_NOW });
      expect([failed, await isDeletedInHelios(leaver)]).toEqual([['m365_offboard'], false]);
      expect(said).toMatch(/was deleted already on 2026-12-01; .*What was to be kept first is not confirmed: transfer_drive_files/);
    });

    it.each<[string, { id?: string; email?: string | null; state?: string }, (id: string) => void, RegExp | null]>([
      ['marked deleted, and alive', { state: 'deleted' }, () => undefined, /Google still has an account for this person \(.*on record only as deleted/],
      ['marked deleted, and gone', { state: 'deleted' }, (id) => { directory.delete(id); }, null],
      ['marked deleted, and Google does not answer', { state: 'deleted' }, () => fails('users.get'), /could not tell whether it still exists/],
      ['marked deleted, gone, and made again under the address', { state: 'deleted' }, (id) => {
        const { primaryEmail } = directory.get(id)!;
        directory.delete(id);
        directory.set('880000000000000000001', { id: '880000000000000000001', primaryEmail, aliases: [], suspended: false, orgUnitPath: '/', groups: [] });
      }, /Google has another account at this person's address \(leaver-.*\), which is not linked to them in Helios\./],
      ['an address, and alive', { id: 'address' }, () => undefined, /Google still has an account .*not an account id/],
      ['an address nobody has any more', { id: 'address' }, (id) => { directory.delete(id); }, null],
      ['a text, with the address of an account', { id: 'imported-7' }, () => undefined, /Google still has an account/],
      ['a text, and Google does not answer', { id: 'imported-8' }, () => fails('users.get'), /could not tell/],
    ])('a Google link that is %s', async (_what, link, arrange, why) => {
      const leaver = await person('leaver', { microsoft: true });
      await db.query(`UPDATE platform_accounts SET platform_state = $2, external_id = COALESCE($3, external_id) WHERE person_id = $1 AND source = 'google_workspace'`,
        [leaver.id, link.state ?? 'active', link.id === 'address' ? leaver.email : link.id ?? null]);
      arrange(leaver.googleId);
      const { said } = await WAYS['a template, now'](leaver, DELETE_NOW);
      expect([await isDeletedInHelios(leaver), microsoft.has(leaver.microsoftId), called('users.delete').length]).toEqual([!why, false, 0]);
      if (why) {
        expect(said).toMatch(why);
        expect(said).toMatch(KEPT);
      }
    });

    it('their old Google account is gone, and someone else has the address at Google now: deleted', async () => {
      const [leaver, other] = [await person('leaver', { microsoft: true }), await person('other')];
      await db.query(`UPDATE platform_accounts SET platform_state = 'deleted' WHERE person_id = $1 AND source = 'google_workspace'`, [leaver.id]);
      directory.delete(leaver.googleId);
      directory.get(other.googleId)!.aliases.push(leaver.email);
      await WAYS['a template, now'](leaver, DELETE_NOW);
      expect([await isDeletedInHelios(leaver), called('users.delete').length]).toEqual([true, 0]);
    });

    it('Helios kept the person after all: the step failed, and the reply says so', async () => {
      const leaver = await only();
      const nothing = jest.spyOn(service, 'updateHeliosUserStatus').mockResolvedValue(undefined);
      const { failed, said } = await WAYS['a template, now'](leaver, DELETE_NOW);
      nothing.mockRestore();
      expect([failed, await isDeletedInHelios(leaver)]).toEqual([['delete_helios_account'], false]);
      expect(said).toMatch(/was deleted, but the person was not deleted in Helios: Helios kept the person/);
    });

    it('sign-in could not be turned off and Microsoft deleted the account: done, and the person goes', async () => {
      const leaver = await only();
      fails('microsoft.disableUser');
      const { failed, said } = await WAYS['a template, now'](leaver, DELETE_NOW);
      expect([failed, microsoft.has(leaver.microsoftId), await isDeletedInHelios(leaver)]).toEqual([[], false, true]);
      expect(said).not.toMatch(/Microsoft|not deleted/);
    });

    it('deleted with another step failed: not tried again; restored since, a further try stops', async () => {
      const leaver = await only();
      const { userOffboardingService } = await import('../../services/user-offboarding.service.js');
      const suspend = jest.spyOn(userOffboardingService as any, 'suspendHeliosAccount').mockRejectedValueOnce(new Error('stand-in'));
      const id = await schedule(leaver, { ...DELETE_NOW, account_action: 'suspend_immediately' });
      await processDue();
      expect(suspend).toHaveBeenCalledTimes(1);
      suspend.mockRestore();
      expect(await action(id)).toMatchObject({ status: 'failed', retry_count: 0 });
      expect(await isDeletedInHelios(leaver)).toBe(true);
      await db.query('SELECT helios_restore_person($1, NULL)', [leaver.id]);
      await db.query(`UPDATE scheduled_user_actions SET status = 'pending', retry_count = 1 WHERE id = $1`, [id]);
      calls = [];
      await processDue();
      expect((await action(id)).error_message).toMatch(/^The person was restored in Helios\./);
      expect([calls.filter((c) => c.method.startsWith('microsoft.')), await isDeletedInHelios(leaver)]).toEqual([[], false]);
    });

    it('someone whose Google account cannot be read has another account: kept', async () => {
      const leaver = await person('leaver', { microsoft: true });
      directory.delete(leaver.googleId);
      const { said } = await WAYS['a template, now'](leaver, DELETE_NOW);
      expect(said).toMatch(KEPT);
      expect(await isDeletedInHelios(leaver)).toBe(false);
    });

    it('tried again: what is done is not repeated', async () => {
      const leaver = await only();
      fails('microsoft.deleteUser', 503, { times: 1 });
      const id = await schedule(leaver, ALONE);
      expect([(await settle(id)).status, called('microsoft.deleteUser').length, await isDeletedInHelios(leaver)]).toEqual(['completed', 2, true]);
      await makeDue(id);
      await processDue();
      const again = await WAYS['a template, now'](leaver, DELETE_NOW);
      expect([called('microsoft.deleteUser').length, again.failed ?? [], await isDeletedInHelios(leaver)]).toEqual([2, expect.not.arrayContaining(['delete_helios_account']), true]);
    });

    it('the person could not be deleted the first time: the next try does that, and nothing at Microsoft', async () => {
      const leaver = await only();
      const once = jest.spyOn(service, 'updateHeliosUserStatus').mockRejectedValueOnce(new Error('stand-in'));
      const id = await schedule(leaver, ALONE);
      await processDue();
      expect([(await action(id)).status, await isDeletedInHelios(leaver)]).toEqual(['pending', false]);
      expect((await settle(id)).status).toBe('completed');
      once.mockRestore();
      expect([called('microsoft.deleteUser').length, await isDeletedInHelios(leaver), await heliosRows(leaver)]).toEqual([1, true, ['failed', 'success']]);
    });

    it('made active while Microsoft deletes the account: the person stays', async () => {
      const leaver = await only();
      const id = await schedule(leaver, ALONE);
      answersWith('microsoft.deleteUser', async () => { microsoft.delete(leaver.microsoftId); await db.query(`UPDATE scheduled_user_actions SET status = 'cancelled' WHERE id = $1`, [id]); });
      await processDue();
      expect([await isDeletedInHelios(leaver), (await logOf(leaver, 'stop_offboarding')).map((l: any) => l.status)]).toEqual([false, ['failed']]);
    });

    it.each([['Google Workspace', {}], ['Microsoft 365 alone', { google: false, microsoft: true }]])('with %s: their sessions end and their unused setup links go', async (_what, has) => {
      const leaver = await person('leaver', has);
      const session = randomUUID();
      await db.query(`INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
        VALUES ($1, $2, $1, now() + interval '1 hour', 'helios', 'web', 'credential')`, [session, leaver.id]);
      await db.query(`INSERT INTO password_setup_tokens (account_id, token, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`,
        [leaver.id, session, session.replace(/-/g, '').repeat(2)]);
      await offboard({ config: { person_email: leaver.email, account_action: 'keep_active', ...DELETE_NOW } });
      const left = async (sql: string) => (await db.query(sql, [leaver.id])).rows.length;
      expect([await isDeletedInHelios(leaver), await left('SELECT 1 FROM auth_sessions WHERE account_id = $1 AND ended_at IS NULL'),
        await left('SELECT 1 FROM password_setup_tokens WHERE account_id = $1')]).toEqual([true, 0, 0]);
    });

    it.each([['Google Workspace', {}], ['Microsoft 365 alone', { google: false, microsoft: true }]])('with %s: someone people report to is not offboarded', async (_what, has) => {
      const boss = await person('boss', has);
      const report = await person('report');
      await db.query('UPDATE people SET reports_to_id = $2 WHERE id = $1', [report.id, boss.id]);
      const { failed } = await WAYS['a template, now'](boss, DELETE_NOW);
      expect([failed, deletes(), await isDeletedInHelios(boss)]).toEqual([['validate_config'], 0, false]);
    });


    it('is not deleted when files were to be transferred: there is no Google account to transfer from', async () => {
      const leaver = await person('leaver', { google: false, microsoft: true });
      const res = await offboard({ person_id: leaver.id, template_id: templateId, config_overrides: { drive_action: 'transfer_manager', ...DELETE_NOW } });
      expect([deletes(), res.body.data.steps_failed, called('microsoft.disableUser').length]).toEqual([0, ['m365_offboard'], 1]);
      expect(res.body.data.errors.join('\n')).toMatch(/The Microsoft 365 account was not deleted, because .*transfer_drive_files \(No Google Workspace account/);
    });
  });

  describe('a Vault hold and "delete now"', () => {
    const BOTH = { preserve_with_vault: true, ...DELETE_NOW };
    const refused = { code: 'invalid_request', message: expect.stringMatching(/cannot be combined.*suspend the account.*transfer the files/s) };
    const deletingTemplate = async () => (await db.query(
      `INSERT INTO offboarding_templates (organization_id, name, delete_account) VALUES ($1, 'Deletes', true) RETURNING id`, [org])).rows[0].id;
    const put = (id: string, config_overrides: object) => request(app).put(`/r/scheduled-actions/${id}`).set(as(owner)).send({ config_overrides });

    it('is refused wherever it is asked for, with what to choose instead', async () => {
      const leaver = await person('leaver');
      const template_id = await deletingTemplate();
      const perRun = { preserve_with_vault: true, delete_immediately: true };
      const later = { scheduled_for: '2031-01-01T09:00:00Z' };
      for (const body of [
        { config: { person_email: leaver.email, ...BOTH } },
        { person_id: leaver.id, template_id: templateId, config_overrides: BOTH },
        { person_id: leaver.id, template_id: templateId, config_overrides: BOTH, ...later },
        // The template says to delete, the run says at once and on hold.
        { person_id: leaver.id, template_id, config_overrides: perRun },
        { person_id: leaver.id, template_id, config_overrides: perRun, ...later },
      ]) {
        const res = await offboard(body);
        expect([res.status, res.body.error]).toEqual([400, expect.objectContaining(refused)]);
      }
      const made = await request(app).post('/r/offboarding-templates').set(as(owner)).send({ name: 'Both', ...BOTH });
      expect([made.status, made.body.error]).toEqual([400, expect.objectContaining(refused)]);
      const changed = await request(app).put(`/r/offboarding-templates/${templateId}`).set(as(owner)).send(BOTH);
      expect([changed.status, changed.body.error]).toEqual([400, expect.objectContaining(refused)]);
      const scheduled = await offboard({ person_id: leaver.id, template_id, config_overrides: { delete_immediately: true }, ...later });
      expect((await put(scheduled.body.data.id, perRun)).body.error).toEqual(expect.objectContaining(refused));
      expect([calls, await logOf(leaver)]).toEqual([[], []]);
    });

    it('each alone is taken', async () => {
      const leaver = await person('leaver');
      const hold = await offboard({ person_id: leaver.id, template_id: templateId, config_overrides: { preserve_with_vault: true } });
      expect([hold.status, hold.body.data?.steps_failed, called('matters.holds.create').length]).toEqual([200, [], 2]);
      const both = await offboard({ person_id: leaver.id, template_id: templateId, config_overrides: DELETE_NOW });
      expect([both.status, directory.get(leaver.googleId)!.deleted]).toEqual([200, true]);
    });

    it('a stored action that has both can be read, kept as it is and corrected', async () => {
      const leaver = await person('leaver');
      const id = (await offboard({ person_id: leaver.id, template_id: templateId, scheduled_for: '2031-01-01T09:00:00Z' })).body.data.id;
      await db.query('UPDATE scheduled_user_actions SET config_overrides = $2 WHERE id = $1', [id, JSON.stringify(BOTH)]);
      const read = await request(app).get(`/r/scheduled-actions/${id}`).set(as(owner));
      expect([read.status, read.body.data?.config_overrides]).toEqual([200, BOTH]);
      expect((await put(id, { ...BOTH, reset_password: false })).status).toBe(200);
      expect((await put(id, { preserve_with_vault: true })).status).toBe(200);
      expect((await put(id, BOTH)).status).toBe(400);
    });

    it('run with both: the hold is placed, the person suspended, nothing deleted', async () => {
      const leaver = await person('leaver');
      const row = await settle(await schedule(leaver, {}, BOTH));
      expect([row.status, row.retry_count, deletes(), called('matters.holds.create').length, directory.get(leaver.googleId)!.suspended]).toEqual(['failed', 0, 0, 2, true]);
      expect(row.error_message).toMatch(/preserve_vault \(the account is on a Vault hold/);
    });
  });

  describe('a scheduled run that is tried again', () => {
    const count = () => ({ passwords: calls.filter((c) => c.method === 'users.update' && c.args.requestBody.password).length, signOuts: called('users.signOut').length, transfers: called('transfers.insert').length });
    const snapshots = async (p: Person) => (await db.query('SELECT id FROM user_google_snapshots WHERE user_id = $1', [p.id])).rows.length;

    it('does what failed, and reports what was done before as done earlier', async () => {
      const leaver = await person('leaver', { groups: [at('team')] });
      fails('users.update', 503, { only: (a) => !!a.requestBody.orgUnitPath, times: 1 });
      const row = await settle(await schedule(leaver, { drive_action: 'transfer_manager', org_unit_path: '/Former' }));
      expect([row.status, row.retry_count, row.error_message]).toEqual(['completed', 1, null]);
      expect([count(), await snapshots(leaver)]).toEqual([{ passwords: 1, signOuts: 1, transfers: 1 }, 1]);
      expect(directory.get(leaver.googleId)!.orgUnitPath).toBe('/Former');
      const log = await logOf(leaver);
      for (const step of ['snapshot_account', 'transfer_drive_files', 'remove_from_groups', 'sign_out_devices', 'reset_password', 'suspend_account']) {
        expect(log.filter((l: any) => l.action_step === step).map((l: any) => [l.status, l.step_description])).toEqual([
          ['success', null], ['skipped', expect.stringMatching(/^Done by an earlier try/)]]);
      }
      expect(log.filter((l: any) => l.action_step === 'move_to_org_unit').map((l: any) => l.status)).toEqual(['failed', 'success']);
    });

    it('an address that was released is not released again', async () => {
      const leaver = await person('leaver');
      fails('users.signOut', 503, { times: 1 });
      expect((await settle(await schedule(leaver, { email_release_address: true }))).status).toBe('completed');
      expect((await logOf(leaver, 'release_address')).map((l: any) => [l.status, l.step_description])).toEqual([
        ['success', null], ['skipped', expect.stringMatching(/^Done by an earlier try/)]]);
    });

    it('deletes once the transfer that failed is confirmed, and repeats nothing else', async () => {
      const leaver = await person('leaver', { microsoft: true });
      fails('transfers.insert', 503, { times: 1 });
      const row = await settle(await schedule(leaver, { drive_action: 'transfer_manager', ...DELETE_NOW }));
      expect([row.status, row.retry_count, count(), directory.get(leaver.googleId)!.deleted, microsoft.has(leaver.microsoftId), await isDeletedInHelios(leaver)])
        .toEqual(['completed', 1, { passwords: 1, signOuts: 1, transfers: 2 }, true, false, true]);
    });

    it('a transfer an earlier try left running is not asked for again, and still holds the deletion back', async () => {
      const leaver = await person('leaver');
      answers('transfers.get', { overallTransferStatusCode: 'inProgress' });
      fails('users.signOut', 503, { times: 1 });
      const row = await settle(await schedule(leaver, { drive_action: 'transfer_manager', ...DELETE_NOW }));
      expect([row.status, row.retry_count, count().transfers, count().signOuts, deletes()]).toEqual(['failed', 1, 1, 2, 0]);
      expect(row.error_message).toMatch(/not reported the transfer \(transfer-1\) as finished/);
    });

    it('a transfer Google accepted and Helios could not follow is not asked for again', async () => {
      const leaver = await person('leaver');
      fails('transfers.get');
      fails('users.signOut', 503, { times: 1 });
      const row = await settle(await schedule(leaver, { drive_action: 'transfer_manager' }));
      expect([row.status, row.retry_count, count().transfers]).toEqual(['failed', 1, 1]);
      expect(row.error_message).toMatch(/^Google accepted the transfer \(transfer-1\)/);
    });

    it('a snapshot that is not complete is not taken again, and still fails the run', async () => {
      const leaver = await person('leaver');
      fails('groups.list', 403, { times: 1 });
      fails('users.signOut', 503, { times: 1 });
      const row = await settle(await schedule(leaver, {}));
      expect([row.status, row.retry_count, await snapshots(leaver), count()]).toEqual(['failed', 1, 1, { passwords: 1, signOuts: 2, transfers: 0 }]);
      expect(row.error_message).toMatch(/^The snapshot was taken without the group memberships/);
    });

    it('with other settings, or another account linked since, everything is done again', async () => {
      for (const change of ['settings', 'account']) {
        calls = [];
        const leaver = await person('leaver');
        fails('users.signOut', 503, { times: 1 });
        const id = await schedule(leaver, { drive_action: 'transfer_manager' });
        await processDue();
        if (change === 'settings') await db.query(`UPDATE scheduled_user_actions SET config_overrides = config_overrides || '{"org_unit_path": "/Former"}' WHERE id = $1`, [id]);
        else {
          const other = await person('other');
          await db.query(`DELETE FROM platform_accounts WHERE person_id = $1`, [other.id]);
          await db.query(`UPDATE platform_accounts SET external_id = $2 WHERE person_id = $1`, [leaver.id, other.googleId]);
        }
        expect((await settle(id)).status).toBe('completed');
        expect(count()).toEqual({ passwords: 2, signOuts: 2, transfers: 2 });
      }
    });

    it('someone without a Helios account, linked to another Google account since: that one is offboarded, and is not taken for them being back', async () => {
      const leaver = await person('leaver', { account: false });
      fails('users.signOut', 503, { times: 1 });
      const id = await schedule(leaver, {});
      await processDue();
      const other = await person('other');
      const { storeAccountLink } = await import('../../lib/account-link.js');
      await db.inTransaction(() => storeAccountLink(org, leaver.id, { source: 'google_workspace', externalId: other.googleId, email: other.email, replaces: leaver.googleId, takenFrom: [other.id], suspends: false }));
      expect((await settle(id)).status).toBe('completed');
      expect([directory.get(other.googleId)!.suspended, count()]).toEqual([true, { passwords: 2, signOuts: 2, transfers: 0 }]);
    });

    it('another Microsoft 365 account linked since: that one is offboarded too, and nothing at Google is repeated', async () => {
      const leaver = await person('leaver', { microsoft: true });
      fails('users.signOut', 503, { times: 1 });
      const id = await schedule(leaver, {});
      await processDue();
      expect(called('microsoft.disableUser').map((c) => c.args.id)).toEqual([leaver.microsoftId]);
      const other = randomUUID();
      microsoft.add(other);
      await db.query(`UPDATE platform_accounts SET external_id = $2 WHERE person_id = $1 AND source = 'microsoft_365'`, [leaver.id, other]);
      expect((await settle(id)).status).toBe('completed');
      expect(called('microsoft.disableUser').map((c) => c.args.id)).toEqual([leaver.microsoftId, other]);
      expect(count()).toEqual({ passwords: 1, signOuts: 2, transfers: 0 });
    });

    it('the clock of the database going back between or during the tries changes nothing', async () => {
      const leaver = await person('leaver');
      fails('users.signOut', 503, { times: 2 });
      const id = await schedule(leaver, { drive_action: 'transfer_manager' });
      await processDue();
      // Every row of the first try in the wrong order, and later than the second try.
      await db.query(`UPDATE user_lifecycle_logs SET executed_at = now() + interval '1 hour' - step_order * interval '1 minute' WHERE action_id = $1`, [id]);
      await processDue();
      await db.query(`UPDATE user_lifecycle_logs SET executed_at = now() - interval '1 day' WHERE action_id = $1 AND retry_attempt = 1`, [id]);
      expect((await settle(id)).status).toBe('completed');
      expect(count()).toEqual({ passwords: 1, signOuts: 3, transfers: 1 });
    });

    it('the tries count in their order, not in the order of the times of their rows', async () => {
      const leaver = await person('leaver');
      // Failed in the first try and done in the second; the sign-out needs a third.
      fails('users.update', 503, { only: (a) => !!a.requestBody.password, times: 1 });
      fails('users.signOut', 503, { times: 2 });
      const id = await schedule(leaver, {});
      await processDue();
      await processDue();
      const tries = await db.query(`SELECT status FROM user_lifecycle_logs WHERE action_id = $1 AND action_step = 'reset_password' ORDER BY retry_attempt`, [id]);
      expect(tries.rows.map((l: any) => l.status)).toEqual(['failed', 'success']);
      await db.query(`UPDATE user_lifecycle_logs SET executed_at = now() - retry_attempt * interval '1 day' WHERE action_id = $1`, [id]);
      expect((await settle(id)).status).toBe('completed');
      expect(count()).toEqual({ passwords: 2, signOuts: 3, transfers: 0 });
    });

    it('suspended at Google and not in Helios: not done, so done again', async () => {
      const leaver = await person('leaver');
      const id = await schedule(leaver, {});
      const helios = jest.spyOn(service, 'updateHeliosUserStatus').mockRejectedValueOnce(new Error('stand-in: the database is away'));
      try {
        await processDue();
        expect((await logOf(leaver, 'suspend_account')).map((l: any) => l.status).sort()).toEqual(['failed', 'success']);
        expect(await statusOf(leaver)).toBe('active');
        // Whichever of the two rows seems the later one.
        await db.query(`UPDATE user_lifecycle_logs SET executed_at = executed_at + interval '1 minute' WHERE action_id = $1 AND action_step = 'suspend_account' AND status = 'success'`, [id]);
        expect((await settle(id)).status).toBe('completed');
        expect([await statusOf(leaver), calls.filter((c) => c.method === 'users.update' && c.args.requestBody.suspended).length]).toEqual(['suspended', 2]);
      } finally { helios.mockRestore(); }
    });

    it('settings changed and changed back between tries: everything is done again', async () => {
      const leaver = await person('leaver');
      fails('users.signOut', 503, { times: 2 });
      const id = await schedule(leaver, {});
      const set = (value: string) => db.query(`UPDATE scheduled_user_actions SET config_overrides = $2 WHERE id = $1`, [id, value]);
      await processDue();
      await set('{"org_unit_path": "/Former"}');
      await processDue();
      await set('{}');
      expect((await settle(id)).status).toBe('completed');
      expect(count().passwords).toBe(3);
    });

    it('deleted at Google and refused by Microsoft: the next try deletes at Microsoft only', async () => {
      const leaver = await person('leaver', { microsoft: true });
      fails('microsoft.deleteUser', 503, { times: 1 });
      const row = await settle(await schedule(leaver, { drive_action: 'transfer_manager', ...DELETE_NOW }));
      expect([row.status, row.error_message, called('users.delete').length, microsoft.has(leaver.microsoftId), count().transfers]).toEqual(['completed', null, 1, false, 1]);
    });

    it('a run that recurs is another run', async () => {
      const leaver = await person('leaver');
      const id = await schedule(leaver, {});
      expect((await settle(id)).status).toBe('completed');
      await db.query(`UPDATE scheduled_user_actions SET status = 'pending', last_recurrence_at = now() WHERE id = $1`, [id]);
      expect((await settle(id)).status).toBe('completed');
      expect(count().passwords).toBe(2);
    });
  });

  describe('someone who is back, or was removed, before the offboarding is through', () => {
    const user = (p: Person) => directory.get(p.googleId)!;
    const patch = (p: Person, status: string) => request(app).patch(`/o/users/${p.id}/status`).set(as(owner)).send({ status });
    const remove = (p: Person, google_action: string) => request(app).delete(`/o/users/${p.id}`).set(as(owner)).send({ google_action });
    const whole = async (id: string) => (await db.query('SELECT status, cancellation_reason, cancelled_by, error_message FROM scheduled_user_actions WHERE id = $1', [id])).rows[0];
    const stops = async (p: Person) => (await logOf(p, 'stop_offboarding')).map((l: any) => [l.status, l.step_description ?? l.error_message]);
    /** One try behind it: the person is suspended, the sign-out is still to be done, and the action waits. */
    async function halfDone(settings: object = {}, has: Parameters<typeof person>[1] = { microsoft: true }) {
      const p = await person('leaver', has);
      fails('users.signOut', 503, { times: 9 });
      const id = await schedule(p, settings);
      await processDue();
      expect((await action(id)).status).toBe('pending');
      instead.clear();
      calls = [];
      return { p, id };
    }
    const untouched = () => calls.filter((c) => /^users\.(update|delete|signOut)$|^microsoft\.(disable|delete)/.test(c.method));
    /** A whole day of tries later. */
    const later = async () => { calls = []; for (let i = 0; i < 4; i++) await processDue(); };

    it('made active in Helios: the offboarding is cancelled with the reason, and the person left alone', async () => {
      const { p, id } = await halfDone();
      const { status, body } = await patch(p, 'active');
      expect([status, body.data.cancelled_offboardings]).toEqual([200, [id]]);
      expect((await patch(p, 'active')).body.data.cancelled_offboardings).toEqual([]);
      expect(await whole(id)).toMatchObject({ status: 'cancelled', cancellation_reason: 'The person was made active again.', cancelled_by: owner.id });
      expect(await stops(p)).toEqual([['skipped', 'The person was made active again.']]);
      await later();
      expect([untouched(), await statusOf(p)]).toEqual([[], 'active']);
    });

    const stateOf = async (p: Person) => Object.fromEntries((await db.query('SELECT source, platform_state FROM platform_accounts WHERE person_id = $1', [p.id]))
      .rows.map((r: any) => [r.source, r.platform_state]));
    const [GOOGLE_REFUSES, MICROSOFT_REFUSES] = [
      () => fails('users.update', 503, { only: (a) => a.requestBody.suspended === false }), () => fails('microsoft.enableUser')];
    it.each<[string, () => void, string, object]>([
      ['Microsoft', MICROSOFT_REFUSES, 'on Microsoft 365: .*\\. Google Workspace did it: the account is active there\\.', { google_workspace: 'active', microsoft_365: 'active' }],
      ['Google', GOOGLE_REFUSES, 'on Google Workspace: .*\\. Microsoft 365 did it: the account is active there\\.', { google_workspace: 'suspended', microsoft_365: 'active' }],
    ])('made active, and %s refuses: what the other one did is recorded and said, and the offboarding is cancelled', async (_who, refuses, said, state) => {
      const { p, id } = await halfDone();
      refuses();
      const { status, body } = await patch(p, 'active');
      expect([status, body.error.details.cancelled_offboardings]).toEqual([502, [id]]);
      expect(body.error.message).toMatch(new RegExp(`${said} The offboarding that was under way for this person was cancelled\\.$`));
      expect(await stateOf(p)).toEqual(state);
      expect(await whole(id)).toMatchObject({ status: 'cancelled', cancellation_reason: 'The person was made active again.' });
      const audited = await db.query(`SELECT changes_after FROM audit_logs WHERE target_id = $1 AND outcome = 'partial'`, [p.id]);
      expect(audited.rows).toEqual([{ changes_after: expect.objectContaining({ cancelled_offboardings: [id] }) }]);
      instead.clear();
      await later();
      expect(untouched()).toEqual([]);
    });

    it('made active, and both refuse: no state is recorded, and the offboarding is cancelled all the same', async () => {
      const { p, id } = await halfDone();
      GOOGLE_REFUSES();
      MICROSOFT_REFUSES();
      const { status, body } = await patch(p, 'active');
      expect([status, body.error.details.cancelled_offboardings, body.error.details.offboarding_cancelled]).toEqual([502, [id], true]);
      expect(await stateOf(p)).toMatchObject({ google_workspace: 'suspended' });
      expect(body.error.message).not.toMatch(/did it/);
      expect(body.error.message).toMatch(/The offboarding that was under way for this person was cancelled\.$/);
      expect((await db.query(`SELECT changes_after FROM audit_logs WHERE target_id = $1 AND outcome = 'failure'`, [p.id])).rows)
        .toEqual([{ changes_after: expect.objectContaining({ cancelled_offboardings: [id] }) }]);
      expect(await whole(id)).toMatchObject({ status: 'cancelled', cancellation_reason: 'The person was made active again.' });
      instead.clear();
      await later();
      expect(untouched()).toEqual([]);
    });

    it('made active by an edit of the person, or by a scheduled action: the same', async () => {
      const edited = await halfDone({}, {});
      user(edited.p).suspended = false;
      await db.query(`UPDATE platform_accounts SET platform_state = 'active' WHERE person_id = $1`, [edited.p.id]);
      expect((await request(app).put(`/o/users/${edited.p.id}`).set(as(owner)).send({ is_active: true })).status).toBe(200);
      expect((await whole(edited.id)).status).toBe('cancelled');
      const scheduled = await halfDone({}, {});
      await db.query(`UPDATE platform_accounts SET platform_state = 'active' WHERE person_id = $1`, [scheduled.p.id]);
      await db.query(`INSERT INTO scheduled_user_actions (organization_id, user_id, action_type, scheduled_for, created_by) VALUES ($1, $2, 'unsuspend', now() - interval '2 days', $3)`, [org, scheduled.p.id, owner.id]);
      await processDue();
      expect((await whole(scheduled.id)).status).toBe('cancelled');
    });

    it('removed from Helios or restored by a scheduled action: the same', async () => {
      const act = (p: Person, type: string) => db.query(
        `INSERT INTO scheduled_user_actions (organization_id, user_id, action_type, scheduled_for, created_by) VALUES ($1, $2, $3, now() - interval '2 days', $4)`, [org, p.id, type, owner.id]);
      const p = await person('leaver');
      const planned = (await offboard({ person_id: p.id, template_id: templateId, scheduled_for: '2031-01-01T09:00:00Z' })).body.data.id;
      await act(p, 'delete');
      await processDue();
      expect(await whole(planned)).toMatchObject({ status: 'cancelled', cancellation_reason: expect.stringMatching(/^The person was removed from Helios/) });
      const gone = await person('leaver', { microsoft: true });
      fails('microsoft.deleteUser', 503, { times: 1 });
      const id = await schedule(gone, DELETE_NOW);
      await processDue();
      await act(gone, 'restore');
      await processDue();
      expect([(await whole(id)).cancellation_reason, microsoft.has(gone.microsoftId)]).toEqual(['The person was restored in Helios.', true]);
    });

    it('the status change does not go through: the offboarding is not cancelled either', async () => {
      const { p, id } = await halfDone({}, {});
      await db.query(`UPDATE platform_accounts SET platform_state = 'active' WHERE person_id = $1`, [p.id]);
      const { reinstateAccount } = await import('../../lib/accounts.js');
      const change = db.inTransaction(async () => { expect(await reinstateAccount(p.id)).toEqual({ active: true, asked: true, stopped: [id] }); throw new Error('stand-in'); });
      await expect(change).rejects.toThrow('stand-in');
      expect([(await whole(id)).status, await statusOf(p)]).toEqual(['pending', 'suspended']);
    });

    it('saving someone who was active all along cancels nothing; asking for them to be active does', async () => {
      const p = await person('leaver');
      fails('users.signOut', 503, { times: 9 });
      const id = await schedule(p, { account_action: 'keep_active' });
      await processDue();
      expect((await request(app).put(`/o/users/${p.id}`).set(as(owner)).send({ is_active: true })).status).toBe(200);
      expect((await action(id)).status).toBe('pending');
      const { status, body } = await patch(p, 'active');
      expect([status, body.data.cancelled_offboardings, body.data.offboarding_cancelled, (await action(id)).status]).toEqual([200, [id], true, 'cancelled']);
      expect((await patch(p, 'active')).body.data.offboarding_cancelled).toBe(false);
    });

    it('active all along: an offboarding of someone who was never suspended suspends and deletes', async () => {
      const p = await person('leaver');
      expect((await settle(await schedule(p, DELETE_NOW))).status).toBe('completed');
      expect(user(p).deleted).toBe(true);
      // Its first try stopped short of the deletion, and nobody was made active since.
      const again = await person('leaver');
      fails('users.delete', 503, { times: 1 });
      expect((await settle(await schedule(again, DELETE_NOW))).status).toBe('completed');
      expect(user(again).deleted).toBe(true);
    });

    const plan = async (p: Person) => (await offboard({ person_id: p.id, template_id: templateId, scheduled_for: '2031-01-01T09:00:00Z' })).body.data.id;
    const PLANNED = 'An offboarding of this person is still planned for 2031-01-01 09:00 UTC. If they are to stay, cancel it under Scheduled Actions.';

    it.each<[string, () => void, number]>([
      ['every provider does it', () => undefined, 200], ['both providers refuse', () => { GOOGLE_REFUSES(); MICROSOFT_REFUSES(); }, 502],
    ])('an offboarding planned for later stays when the person is made active and %s; the reply says so, and it runs on its day', async (_what, arrange, expected) => {
      const p = await person('leaver', { microsoft: true });
      expect((await patch(p, 'suspended')).status).toBe(200);
      const id = await plan(p);
      arrange();
      const { status, body } = await patch(p, 'active');
      const said = body.data ?? body.error.details;
      expect([status, said.cancelled_offboardings, said.offboarding_cancelled, said.planned_offboardings])
        .toEqual([expected, [], false, [{ id, scheduled_for: '2031-01-01T09:00:00.000Z' }]]);
      if (body.error) expect(body.error.message).toMatch(new RegExp(`\\. ${PLANNED.replace(/\./g, '\\.')}$`));
      expect((await whole(id)).status).toBe('pending');
      instead.clear();
      await makeDue(id);
      await later();
      expect([(await action(id)).status, user(p).suspended]).toEqual(['completed', true]);
    });

    it('one between tries and one planned for later: the first is cancelled, the other stays, and both are said', async () => {
      const { p, id } = await halfDone();
      const later1 = await plan(p);
      GOOGLE_REFUSES();
      const { body } = await patch(p, 'active');
      expect([body.error.details.cancelled_offboardings, body.error.details.planned_offboardings.map((a: any) => a.id)]).toEqual([[id], [later1]]);
      expect(body.error.message.endsWith(`The offboarding that was under way for this person was cancelled. ${PLANNED}`)).toBe(true);
    });

    it('made active by an edit of the person: what is planned stays, and their details say so', async () => {
      const p = await person('leaver');
      expect((await patch(p, 'suspended')).status).toBe(200);
      user(p).suspended = false;
      await db.query(`UPDATE platform_accounts SET platform_state = 'active' WHERE person_id = $1`, [p.id]);
      const id = await plan(p);
      const edit = () => request(app).put(`/o/users/${p.id}`).set(as(owner)).send({ is_active: true });
      const notices = async () => (await request(app).get(`/o/users/${p.id}/details`).set(as(owner))).body.data.notices.filter((n: any) => n.action === 'status');
      expect((await edit()).status).toBe(200);
      expect([(await action(id)).status, await notices()]).toEqual(['pending', [expect.objectContaining({ code: 'offboarding_planned', message: PLANNED })]]);
      // Saving someone who is active says nothing about it.
      expect((await edit()).status).toBe(200);
      expect(await notices()).toEqual([]);
    });

    it('made active or restored by a scheduled action, or restored by an admin: what is planned stays', async () => {
      const p = await person('leaver');
      const id = await plan(p);
      const act = async (type: string) => {
        await db.query(`INSERT INTO scheduled_user_actions (organization_id, user_id, action_type, scheduled_for, created_by) VALUES ($1, $2, $3, now() - interval '2 days', $4)`, [org, p.id, type, owner.id]);
        await processDue();
      };
      await act('unsuspend');
      expect((await action(id)).status).toBe('pending');
      for (const restore of [() => act('restore'), () => request(app).patch(`/o/users/${p.id}/restore`).set(as(owner)).send({})]) {
        expect((await remove(p, 'suspend')).status).toBe(200);
        await restore();
        expect([await isDeletedInHelios(p), (await action(id)).status]).toEqual([false, 'pending']);
      }
      // The restore's own notes, which the screens read right after it.
      const said = async () => (await request(app).get(`/o/users/${p.id}/details`).set(as(owner))).body.data.notices
        .filter((n: any) => n.action === 'restore' && n.code === 'offboarding_planned').map((n: any) => n.message);
      expect(await said()).toEqual([PLANNED]);
      await db.query(`UPDATE scheduled_user_actions SET status = 'cancelled' WHERE id = $1`, [id]);
      expect((await remove(p, 'suspend')).status).toBe(200);
      expect((await request(app).patch(`/o/users/${p.id}/restore`).set(as(owner)).send({})).status).toBe(200);
      expect(await said()).toEqual([]);
    });

    it('made active for a person who is offboarded at once: that run stops too, and the reply says so', async () => {
      const p = await person('leaver', { microsoft: true });
      let done: Promise<any> | undefined;
      answersWith('transfers.get', () => (done ??= patch(p, 'active').then((r) => r)).then(() => { calls = []; return through(); }) as unknown);
      const { failed, said } = await WAYS['a template, now'](p, { drive_action: 'transfer_manager', ...DELETE_NOW });
      expect((await done).body.data).toMatchObject({ cancelled_offboardings: [], offboarding_cancelled: true });
      expect([failed, untouched(), user(p).suspended]).toEqual([['stop_offboarding'], [], false]);
      expect(said).toMatch(/^The person was made active again\./);
      expect((await patch(p, 'active')).body.data.offboarding_cancelled).toBe(false);
    });

    it('a restore that Google refuses changes nothing, and the offboarding between tries stays', async () => {
      const p = await person('leaver', { microsoft: true });
      fails('microsoft.deleteUser', 503, { times: 1 });
      const id = await schedule(p, DELETE_NOW);
      await processDue();
      expect(await isDeletedInHelios(p)).toBe(true);
      fails('users.undelete', 503);
      const { status, body } = await request(app).patch(`/o/users/${p.id}/restore`).set(as(owner)).send({});
      expect([status >= 400, (await action(id)).status, await isDeletedInHelios(p)]).toEqual([true, 'pending', true]);
      expect(body.error.message).not.toMatch(/cancelled/);
    });

    it('suspended by one provider and refused by the other: their sessions and open sockets end', async () => {
      const p = await person('leaver', { microsoft: true });
      await db.query(`INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
        VALUES ($1, $2, $1, now() + interval '1 hour', 'helios', 'web', 'credential')`, [randomUUID(), p.id]);
      fails('microsoft.disableUser');
      const { accessEvents } = await import('../../lib/session-gate.js');
      const told: string[] = [];
      accessEvents.on('ended', (id: string) => { told.push(id); });
      expect((await patch(p, 'suspended')).status).toBe(502);
      // The open sockets are told, and the database has none left.
      expect(told).toContain(p.id);
      expect((await db.query('SELECT 1 FROM auth_sessions WHERE account_id = $1 AND ended_at IS NULL', [p.id])).rows).toEqual([]);
    });

    it.each([
      ['begun', async () => (await halfDone({ account_action: 'suspend_immediately' })).p],
      ['planned for later', async () => {
        const p = await person('leaver', { microsoft: true });
        await offboard({ person_id: p.id, template_id: templateId, config_overrides: DELETE_NOW, scheduled_for: '2031-01-01T09:00:00Z' });
        return p;
      }],
    ])('removed from Helios with the Google account kept, the offboarding %s: cancelled', async (_what, arrange) => {
      const p = await arrange();
      const id = (await db.query('SELECT id FROM scheduled_user_actions WHERE user_id = $1', [p.id])).rows[0].id;
      expect((await remove(p, 'keep')).status).toBe(200);
      const reason = 'The person was removed from Helios and their accounts were kept as they are.';
      expect(await whole(id)).toMatchObject({ status: 'cancelled', cancellation_reason: reason });
      expect(await stops(p)).toEqual([['skipped', reason]]);
      await makeDue(id);
      await later();
      expect([untouched(), user(p).deleted, microsoft.has(p.microsoftId)]).toEqual([[], undefined, true]);
    });

    it('removed from Helios and suspended or deleted at Google: a planned offboarding stays', async () => {
      for (const google_action of ['suspend', 'delete']) {
        const p = await person('leaver', { microsoft: true });
        const id = (await offboard({ person_id: p.id, template_id: templateId, scheduled_for: '2031-01-01T09:00:00Z' })).body.data.id;
        expect((await remove(p, google_action)).status).toBe(200);
        expect((await action(id)).status).toBe('pending');
      }
    });

    it('restored in Helios after a try that deleted them: the Microsoft account is left alone', async () => {
      const p = await person('leaver', { microsoft: true });
      fails('microsoft.deleteUser', 503, { times: 1 });
      const id = await schedule(p, DELETE_NOW);
      await processDue();
      expect([(await action(id)).status, await isDeletedInHelios(p)]).toEqual(['pending', true]);
      expect((await request(app).patch(`/o/users/${p.id}/restore`).set(as(owner)).send({})).status).toBe(200);
      expect(await whole(id)).toMatchObject({ status: 'cancelled', cancellation_reason: 'The person was restored in Helios.' });
      const { body } = await request(app).get(`/o/users/${p.id}/details`).set(as(owner));
      expect(body.data.notices).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'restore', code: 'offboarding_cancelled' })]));
      await later();
      expect(microsoft.has(p.microsoftId)).toBe(true);
    });

    // The checks of the run itself, for a change that did not cancel the action.
    it('found active again by the next try: nothing is done, and it is not tried again', async () => {
      for (const back of [
        async (p: Person) => { await db.query('SELECT helios_reinstate_account($1, false)', [p.id]); await db.query(`UPDATE platform_accounts SET platform_state = 'active' WHERE person_id = $1`, [p.id]); },
        // Only at Google, as the last sync recorded it.
        async (p: Person) => { await db.query(`UPDATE platform_accounts SET platform_state = 'active' WHERE person_id = $1`, [p.id]); },
        // And the settings changed since.
        async (p: Person) => {
          await db.query('SELECT helios_reinstate_account($1, false)', [p.id]);
          await db.query(`UPDATE platform_accounts SET platform_state = 'active' WHERE person_id = $1`, [p.id]);
          await db.query(`UPDATE scheduled_user_actions SET config_overrides = '{"org_unit_path": "/Former"}' WHERE user_id = $1`, [p.id]);
        },
      ]) {
        const { p, id } = await halfDone({}, {});
        await back(p);
        const row = await settle(id);
        expect([row.status, row.retry_count, untouched()]).toEqual(['failed', 1, []]);
        expect(row.error_message).toMatch(/^The person was made active again\. The offboarding stopped here/);
        expect(await stops(p)).toEqual([['failed', row.error_message]]);
      }
    });

    it('found restored by the next try: nothing more is deleted', async () => {
      const p = await person('leaver', { microsoft: true });
      fails('microsoft.deleteUser', 503, { times: 1 });
      const id = await schedule(p, DELETE_NOW);
      await processDue();
      await db.query('SELECT helios_restore_person($1, NULL)', [p.id]);
      const row = await settle(id);
      expect([row.status, microsoft.has(p.microsoftId)]).toEqual(['failed', true]);
      expect(row.error_message).toMatch(/^The person was restored in Helios\./);
    });

    /** While the run waits for the transfer: what happens then, and what the run may still do. */
    const during = async (p: Person, change: () => Promise<unknown>, settings: object = DELETE_NOW) => {
      const id = await schedule(p, { drive_action: 'transfer_manager', ...settings });
      let done: Promise<unknown> | undefined;
      answersWith('transfers.get', () => (done ??= change()).then(() => through()) as unknown);
      await processDue();
      return whole(id);
    };

    it('made active while the run is under way: not deleted, and the action stays cancelled', async () => {
      const p = await person('leaver', { microsoft: true });
      expect((await patch(p, 'suspended')).status).toBe(200);
      calls = [];
      const row = await during(p, async () => { expect((await patch(p, 'active')).status).toBe(200); calls = []; });
      expect(row).toMatchObject({ status: 'cancelled', cancellation_reason: 'The person was made active again.' });
      expect([deletes(), called('microsoft.disableUser').length, calls.filter((c) => c.args.requestBody?.suspended).length, await statusOf(p)]).toEqual([0, 0, 0, 'active']);
      expect((await stops(p)).map(([status]: string[]) => status)).toEqual(['skipped', 'failed']);
    });

    it('removed from Helios while a run is under way: not deleted, from a schedule or at once', async () => {
      const p = await person('leaver', { microsoft: true });
      expect((await during(p, async () => { expect((await remove(p, 'keep')).status).toBe(200); })).status).toBe('cancelled');
      expect([deletes(), user(p).suspended]).toEqual([0, false]);
      instead.clear();
      const now = await person('leaver', { microsoft: true });
      let done: Promise<unknown> | undefined;
      answersWith('transfers.get', () => (done ??= remove(now, 'keep').then((r) => r)).then(() => through()) as unknown);
      const { failed, said } = await WAYS['a template, now'](now, { drive_action: 'transfer_manager', ...DELETE_NOW });
      expect([failed, deletes(), user(now).suspended]).toEqual([['stop_offboarding'], 0, false]);
      expect(said).toMatch(/^The person was removed from Helios and their accounts were kept as they are\. The offboarding stopped here/);
    });

    it('cancelled while Google suspends the account: the Microsoft account is left alone', async () => {
      const p = await person('leaver', { microsoft: true });
      const id = await schedule(p, {});
      answersWith('users.update', () => db.query(`UPDATE scheduled_user_actions SET status = 'cancelled' WHERE id = $1`, [id]), (a) => a.requestBody.suspended === true);
      await processDue();
      expect([called('microsoft.disableUser').length, (await action(id)).status]).toEqual([0, 'cancelled']);
    });

    it('made active while Microsoft turns off the sign-in: not deleted at either', async () => {
      const p = await person('leaver', { microsoft: true });
      const id = await schedule(p, DELETE_NOW);
      answersWith('microsoft.disableUser', async () => { expect((await patch(p, 'active')).body.data.cancelled_offboardings).toEqual([id]); });
      await processDue();
      expect([deletes(), (await action(id)).status]).toEqual([0, 'cancelled']);
      expect((await logOf(p, 'm365_offboard')).map((l: any) => [l.status, l.error_message]))
        .toEqual([['failed', 'The Microsoft 365 account was not deleted. Sign-in to it had been turned off already.']]);
      expect((await stops(p)).map(([status]: string[]) => status).sort()).toEqual(['failed', 'skipped']);
    });

    it('made active between the Microsoft and the Google deletion: the Google account stays', async () => {
      const p = await person('leaver', { microsoft: true });
      const id = await schedule(p, { ...DELETE_NOW });
      answersWith('microsoft.deleteUser', () => db.query(`UPDATE scheduled_user_actions SET status = 'cancelled' WHERE id = $1`, [id]));
      await processDue();
      expect([called('users.delete').length, (await action(id)).status]).toEqual([0, 'cancelled']);
    });

    describe('while the account is read once more right before its deletion', () => {
      /** Does `change` when Google is asked for the account after it was suspended. */
      const atLastRead = (change: () => Promise<unknown>) => {
        let [args, done]: [any, boolean] = [null, false];
        answersWith('users.get', async () => {
          const mine = args;
          if (!done && called('users.update').some((c) => c.args.requestBody.suspended === true)) { done = true; await change(); }
          return google['users.get'](mine);
        }, (a) => { args = a; return true; });
      };

      it.each(Object.entries(WAYS))('%s: made active, so not deleted, and the reply says it was cancelled', async (_way, start) => {
        const p = await person('leaver');
        let reply: any;
        atLastRead(async () => { reply = await patch(p, 'active'); });
        await start(p, DELETE_NOW);
        expect([reply.status, reply.body.data.offboarding_cancelled, reply.body.data.offboarding_deletion_sent]).toEqual([200, true, false]);
        expect([deletes(), !!user(p).deleted, await isDeletedInHelios(p), await statusOf(p)]).toEqual([0, false, false, 'active']);
        expect((await stops(p)).at(-1)).toEqual(['failed', expect.stringMatching(/The offboarding stopped here/)]);
      });

      it('cancelled under Scheduled Actions: not deleted', async () => {
        const p = await person('leaver');
        const id = await schedule(p, DELETE_NOW);
        atLastRead(async () => { expect((await request(app).delete(`/r/scheduled-actions/${id}`).set(as(owner)).send({})).status).toBeLessThan(300); });
        await processDue();
        expect([deletes(), (await action(id)).status]).toEqual([0, 'cancelled']);
      });
    });

    describe('while a deletion is being sent', () => {
      const SENT = 'An offboarding had already sent the deletion of an account of this person, which cannot be stopped.';

      it('at Google, made active or cancelled: neither is said to have cancelled it, and the action says what it did', async () => {
        const p = await person('leaver');
        const id = await schedule(p, DELETE_NOW);
        const replies: any[] = [];
        answersWith('users.delete', async () => {
          replies.push(await request(app).delete(`/r/scheduled-actions/${id}`).set(as(owner)).send({}), await patch(p, 'active'),
            await request(app).put(`/o/users/${p.id}`).set(as(owner)).send({ is_active: true }));
          return google['users.delete']({ userKey: p.googleId });
        });
        await processDue();
        expect([replies[0].status, replies[0].body.error.message]).toEqual([400, expect.stringMatching(/already sent the deletion of an account, so it can no longer be cancelled/)]);
        expect(replies[1].body.data).toMatchObject({ cancelled_offboardings: [], offboarding_cancelled: false, offboarding_deletion_sent: true });
        expect([(await action(id)).status, await isDeletedInHelios(p)]).toEqual(['completed', true]);
        // Over, and its result stored: nothing is being carried out any more.
        const { deletionSent } = await import('../../lib/unfinished-offboardings.js');
        expect(deletionSent(p.id)).toBe(false);
      });

      it('at Google, and a provider refuses to make them active: the message says it too', async () => {
        const p = await person('leaver');
        let reply: any;
        answersWith('users.delete', async () => { GOOGLE_REFUSES(); reply = await patch(p, 'active'); return google['users.delete']({ userKey: p.googleId }); });
        await WAYS['a template, now'](p, DELETE_NOW);
        expect([reply.status, reply.body.error.message.endsWith(SENT)]).toEqual([502, true]);
      });

      it('at Microsoft, made active: the Google account stays, and the action is not tried again', async () => {
        const p = await person('leaver', { microsoft: true });
        const id = await schedule(p, DELETE_NOW);
        let reply: any;
        answersWith('microsoft.deleteUser', async () => { reply = await patch(p, 'active'); microsoft.delete(p.microsoftId); });
        await processDue();
        expect(reply.body.data).toMatchObject({ offboarding_cancelled: false, offboarding_deletion_sent: true });
        expect([called('users.delete').length, await action(id)]).toEqual([0, expect.objectContaining({ status: 'failed', error_message: expect.stringMatching(/The person was made active again\. The offboarding stopped here/) })]);
      });

      const cancel = (id: string) => request(app).delete(`/r/scheduled-actions/${id}`).set(as(owner)).send({});
      it.each([['takes', true], ['refuses', false]])('at Microsoft, which %s it, and somebody asks to cancel: the cancel is refused, and Google is left alone', async (_what, taken) => {
        const p = await person('leaver', { microsoft: true });
        const id = await schedule(p, { ...DELETE_NOW, account_action: 'keep_active' });
        let reply: any;
        answersWith('microsoft.deleteUser', async () => { reply = await cancel(id); if (!taken) throw error(503, 'stand-in 503'); microsoft.delete(p.microsoftId); });
        await processDue();
        await later();
        expect([reply.status, reply.body.error.message]).toEqual([400, expect.stringMatching(/It does nothing more after that/)]);
        expect([!!user(p).deleted, await isDeletedInHelios(p), await action(id)]).toEqual([false, false, expect.objectContaining({
          status: 'failed', error_message: expect.stringMatching(/Somebody asked for this scheduled offboarding to be cancelled\. The offboarding stopped here/),
        })]);
      });

      it('at Microsoft, and a sync takes that link away: the rest is done', async () => {
        const p = await person('leaver', { microsoft: true });
        answersWith('microsoft.deleteUser', () => db.query(`DELETE FROM platform_accounts WHERE person_id = $1 AND source = 'microsoft_365'`, [p.id]));
        expect((await WAYS['a template, now'](p, DELETE_NOW)).failed).toEqual([]);
        expect([!!user(p).deleted, await isDeletedInHelios(p)]).toEqual([true, true]);
      });

      it('edited to active, or restored, meanwhile: the notes for the admin say that it was sent', async () => {
        const said = async (p: Person, kind: string) => (await request(app).get(`/o/users/${p.id}/details`).set(as(owner))).body.data.notices
          .filter((n: any) => n.action === kind && n.code === 'offboarding_deletion_sent').map((n: any) => n.message);
        const edited = await person('leaver');
        answersWith('users.delete', async () => { await request(app).put(`/o/users/${edited.id}`).set(as(owner)).send({ is_active: true }); return google['users.delete']({ userKey: edited.googleId }); });
        await WAYS['a template, now'](edited, DELETE_NOW);
        expect(await said(edited, 'status')).toEqual([SENT]);
        instead.clear();
        const restored = await person('leaver', { microsoft: true });
        expect((await remove(restored, 'suspend')).status).toBe(200);
        answersWith('microsoft.deleteUser', async () => { expect((await request(app).patch(`/o/users/${restored.id}/restore`).set(as(owner)).send({})).status).toBe(200); });
        await WAYS['a template, now'](restored, DELETE_NOW);
        expect([await said(restored, 'restore'), !!user(restored).deleted]).toEqual([[SENT], false]);
      });

      it('the run of a scheduled action is known until its result is stored, any other until it ends', async () => {
        const { beginRun, actionStored, deletionSent, isRunning } = await import('../../lib/unfinished-offboardings.js');
        for (const [actionId, sent, known] of [['a-1', true, true], ['a-1', false, false], [undefined, true, false]] as const) {
          const run = beginRun('p-1', actionId);
          run.deletionSent = sent;
          run.end();
          expect([deletionSent('p-1'), isRunning('p-1')]).toEqual([known, false]);
          actionStored('a-1');
          expect(deletionSent('p-1')).toBe(false);
        }
      });

      it('Google refuses the deletion, and they were made active meanwhile: not tried again', async () => {
        const p = await person('leaver');
        const id = await schedule(p, { ...DELETE_NOW, account_action: 'keep_active' });
        answersWith('users.delete', async () => { await patch(p, 'active'); throw error(503, 'stand-in 503'); });
        await processDue();
        instead.clear();
        await later();
        expect([(await action(id)).status, called('users.delete').length, !!user(p).deleted]).toEqual(['failed', 0, false]);
      });
    });

    describe('what changed while the files moved', () => {
      let admin: Person;
      beforeAll(async () => {
        admin = await person('admin');
        await (await import('../../lib/role-store.js')).setBuiltInRole(admin.id, 'admin', owner.id);
      });
      const start: Record<string, (p: Person) => Promise<string>> = {
        'at once': async (p) => (await request(app).post('/r/offboard').set(as(admin)).send({ person_id: p.id, template_id: templateId, config_overrides: { drive_action: 'transfer_manager', ...DELETE_NOW } })).body.data.errors.join(),
        'from a schedule': async (p) => {
          const id = await schedule(p, { drive_action: 'transfer_manager', ...DELETE_NOW });
          await db.query('UPDATE scheduled_user_actions SET created_by = $2 WHERE id = $1', [id, admin.id]);
          return (await settle(id)).error_message;
        },
      };
      it.each(Object.entries(start))('%s: the person is an owner now, or has another account: neither suspended nor deleted', async (_way, go) => {
        const { grantRole } = await import('../../lib/accounts.js');
        const cases: [(p: Person) => Promise<unknown>, RegExp][] = [
          [(p) => grantRole(p.id, 'owner', owner.id), /^This person may not be offboarded any more: /],
          [(p) => db.query(`UPDATE platform_accounts SET external_id = '66' || right(external_id, 17) WHERE person_id = $1 AND source = 'google_workspace'`, [p.id]), /^The person was linked to another account, or unlinked/],
          [(p) => db.query(`DELETE FROM platform_accounts WHERE person_id = $1 AND source = 'microsoft_365'`, [p.id]), /^The person was linked to another account, or unlinked/],
        ];
        for (const [change, why] of cases) {
          const p = await person('leaver', { microsoft: true });
          let done = false;
          answersWith('transfers.get', async () => { if (!done) { done = true; await change(p); } return through(); });
          calls = [];
          expect(await go(p)).toMatch(why);
          expect([done, untouched(), await statusOf(p)]).toEqual([true, [], 'active']);
        }
      });
    });

    it('cancelled after the list of due actions was read: not run', async () => {
      const [first, second] = [await person('leaver'), await person('leaver')];
      const a = await schedule(first, {});
      const b = await schedule(second, {});
      await db.query(`UPDATE scheduled_user_actions SET scheduled_for = scheduled_for - interval '1 hour' WHERE id = $1`, [a]);
      answersWith('users.signOut', () => db.query(`UPDATE scheduled_user_actions SET status = 'cancelled' WHERE id = $1`, [b]));
      await processDue();
      expect([(await action(b)).status, await logOf(second), await statusOf(second)]).toEqual(['cancelled', [], 'active']);
    });
  });

  describe('restoring the person', () => {
    const restore = (p: Person, body: object = {}) => request(app).patch(`/o/users/${p.id}/restore`).set(as(owner)).send(body);
    const user = (p: Person) => directory.get(p.googleId)!;
    const detailsOf = async (p: Person) => (await request(app).get(`/o/users/${p.id}/details`).set(as(owner))).body.data;
    /** What the restore said of each provider. */
    const said = async (p: Person): Promise<Record<string, [string, string]>> => Object.fromEntries((await detailsOf(p)).notices
      .filter((n: any) => n.action === 'restore' && n.provider).map((n: any) => [n.provider, [n.outcome, n.message]]));
    const microsoftLink = async (p: Person) => (await db.query(`SELECT platform_state FROM platform_accounts WHERE person_id = $1 AND source = 'microsoft_365'`, [p.id])).rows[0]?.platform_state;
    const auditOf = async (p: Person) => (await db.query(`SELECT outcome, changes_after FROM audit_logs WHERE target_id = $1 AND action = 'person.restore' ORDER BY chain_seq DESC LIMIT 1`, [p.id])).rows[0];
    const gone = async (has: Parameters<typeof person>[1], settings: object = {}) => {
      const p = await person('back', { microsoft: true, ...has });
      await WAYS['a template, now'](p, { ...DELETE_NOW, account_action: 'keep_active', ...settings });
      expect(await isDeletedInHelios(p)).toBe(true);
      calls = [];
      return p;
    };
    const ALONE = { google: false };

    it('brings both accounts back, and says so of each', async () => {
      const p = await gone({});
      expect((await restore(p)).status).toBe(200);
      expect([user(p).deleted, microsoft.has(p.microsoftId), await isDeletedInHelios(p), await statusOf(p)]).toEqual([false, true, false, 'active']);
      expect(await said(p)).toEqual({
        google_workspace: ['restored', 'Their Google Workspace account was restored.'],
        microsoft_365: ['restored', 'Their Microsoft 365 account was restored, and Microsoft brings its mailbox, licences and groups back with it.'],
      });
      expect((await auditOf(p)).changes_after).toMatchObject({ google: { outcome: 'restored', suspended: false }, microsoft: { outcome: 'restored', suspended: false } });
    });

    it('suspended by the offboarding first: they come back suspended, and the notes say so and what to do', async () => {
      const p = await gone({}, { account_action: 'suspend_immediately' });
      expect((await restore(p)).status).toBe(200);
      expect([user(p).suspended, blockedAtMicrosoft.has(p.microsoftId), await statusOf(p)]).toEqual([true, true, 'suspended']);
      const notes = await said(p);
      expect(notes.google_workspace![1]).toMatch(/was restored\. It is suspended in Google, as it was when it was deleted: an offboarding does that first\. Make the person active to let them sign in again\.$/);
      expect(notes.microsoft_365![1]).toMatch(/Sign-in to it is blocked in Microsoft 365, as it was .* Make the person active to let them sign in again\.$/);
      expect((await request(app).patch(`/o/users/${p.id}/status`).set(as(owner)).send({ status: 'active' })).status).toBe(200);
      expect([user(p).suspended, blockedAtMicrosoft.has(p.microsoftId), await statusOf(p)]).toEqual([false, false, 'active']);
    });

    it('back, and neither says yet whether it is suspended: said', async () => {
      const p = await gone({});
      answersWith('users.undelete', () => { user(p).deleted = false; fails('users.get', 503); return {}; });
      answersWith('microsoft.restoreDeletedAccount', () => { deletedAtMicrosoft.delete(p.microsoftId); });
      expect((await restore(p)).status).toBe(200);
      expect(await said(p)).toEqual({
        google_workspace: ['restored', expect.stringMatching(/ Helios could not see whether it is suspended there; the next sync shows it\.$/)],
        microsoft_365: ['restored', expect.stringMatching(/ Helios could not see yet whether sign-in to it is blocked; the next sync shows it\.$/)],
      });
    });

    it('Microsoft alone, blocked there: suspended in Helios too', async () => {
      const p = await gone(ALONE, { account_action: 'suspend_immediately' });
      expect((await restore(p)).status).toBe(200);
      expect([await microsoftLink(p), await statusOf(p)]).toEqual(['suspended', 'suspended']);
    });

    it.each<[string, () => void, string, RegExp]>([
      ['the permission is missing', () => fails('microsoft.restoreDeletedAccount', 403), 'not_possible', /needs the application permission User\.DeleteRestore\.All with admin consent; .*Microsoft keeps it until about 2026-12-31\. You can restore it later/],
      ['another account has the address', () => { fails('microsoft.restoreDeletedAccount', 400); holdersAtMicrosoft = [{ kind: 'user', id: 'x', display_name: 'Someone Else' }]; }, 'not_possible', /belongs to another account \(Someone Else\) there now/],
      ['Microsoft refuses for a reason of its own', () => fails('microsoft.restoreDeletedAccount', 400), 'failed', /^Microsoft 365 did not restore their account\. Microsoft keeps it/],
      ['Microsoft does not answer', () => fails('microsoft.restoreDeletedAccount', 503), 'failed', /^Microsoft 365 did not restore their account\. Microsoft keeps it/],
    ])('%s: the rest is restored, and Microsoft 365 alone can be restored later', async (_what, arrange, outcome, why) => {
      for (const has of [{}, ALONE]) {
        const p = await gone(has, { account_action: 'suspend_immediately' });
        await db.query(`UPDATE platform_accounts SET platform_state = 'suspended' WHERE person_id = $1 AND source = 'microsoft_365'`, [p.id]);
        arrange();
        expect((await restore(p)).status).toBe(200);
        expect((await said(p)).microsoft_365).toEqual([outcome, expect.stringMatching(why)]);
        expect([await isDeletedInHelios(p), await microsoftLink(p), (await detailsOf(p)).microsoft_365_restorable]).toEqual([false, 'deleted', true]);
        // The account that is not there keeps nobody out, and stands in nobody's way.
        expect((await request(app).patch(`/o/users/${p.id}/status`).set(as(owner)).send({ status: 'active' })).status).toBe(200);
        expect(await statusOf(p)).toBe('active');
        const refused = await restore(p);
        expect([refused.status, refused.body.error.code, await microsoftLink(p)]).toEqual([409, 'microsoft_not_restored', 'deleted']);
        instead.clear();
        holdersAtMicrosoft = [];
        expect((await restore(p)).status).toBe(200);
        expect([microsoft.has(p.microsoftId), await microsoftLink(p), (await detailsOf(p)).microsoft_365_restorable, (await auditOf(p)).outcome])
          .toEqual([true, has === ALONE ? 'suspended' : 'active', false, 'success']);
        expect((await restore(p)).body.error.code).toBe('not_deleted');
      }
    });

    it.each([400, 403, 404, 409])('refused with %s because it is back already: said so, and the account stays linked', async (code) => {
      for (const has of [{}, ALONE]) {
        const p = await gone(has);
        answersWith('microsoft.restoreDeletedAccount', () => { deletedAtMicrosoft.delete(p.microsoftId); microsoft.add(p.microsoftId); throw error(code, 'refused'); });
        holdersAtMicrosoft = [{ kind: 'user', id: p.microsoftId, display_name: 'back Test' }];
        expect((await restore(p)).status).toBe(200);
        expect((await said(p)).microsoft_365).toEqual(['not_deleted', 'Their Microsoft 365 account is not deleted, so nothing was changed there.']);
        expect([await microsoftLink(p), (await detailsOf(p)).microsoft_365_restorable, (await auditOf(p)).changes_after.microsoft.outcome]).toEqual(['active', false, 'not_deleted']);
      }
    });

    it('two restores at once: both end with the account linked', async () => {
      const p = await gone(ALONE);
      answersWith('microsoft.restoreDeletedAccount', async () => {
        const first = deletedAtMicrosoft.delete(p.microsoftId);
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (!first) throw error(404, 'not among the deleted ones');
        microsoft.add(p.microsoftId);
      });
      const both = await Promise.all([restore(p), restore(p)]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      expect([await microsoftLink(p), (await detailsOf(p)).microsoft_365_restorable]).toEqual(['active', false]);
    });

    it('refused, with the account of the person as the only one with the address: nobody else is named', async () => {
      const p = await gone(ALONE);
      fails('microsoft.restoreDeletedAccount', 400);
      holdersAtMicrosoft = [{ kind: 'user', id: p.microsoftId.toUpperCase(), display_name: 'back Test' }];
      await restore(p);
      expect((await said(p)).microsoft_365).toEqual(['failed', expect.stringMatching(/^Microsoft 365 did not restore their account\. Microsoft keeps it/)]);
    });

    it('refused, and then Microsoft shows it neither there nor deleted: not confirmed, and the link stays', async () => {
      const p = await gone(ALONE);
      answersWith('microsoft.restoreDeletedAccount', () => { deletedAtMicrosoft.delete(p.microsoftId); throw error(404, 'refused'); });
      await restore(p);
      expect((await said(p)).microsoft_365).toEqual(['failed', expect.stringMatching(/^Microsoft 365 did not confirm/)]);
      expect([await microsoftLink(p), (await detailsOf(p)).microsoft_365_restorable]).toEqual(['active', true]);
    });

    it('not found for a moment before the restore: asked again, and not taken for gone', async () => {
      const p = await gone(ALONE);
      deletedAtMicrosoft.delete(p.microsoftId);
      instead.set('microsoft.readAccount', { answer: () => { microsoft.add(p.microsoftId); return null; }, times: 1 });
      await restore(p);
      expect([(await said(p)).microsoft_365![0], await microsoftLink(p)]).toEqual(['not_deleted', 'active']);
    });

    it('Microsoft takes too long: not confirmed, and nothing is sent afterwards', async () => {
      const p = await gone(ALONE);
      let answer = (_: unknown): void => undefined;
      answersWith('microsoft.readDeletedAccount', () => new Promise((resolve) => { answer = resolve; }));
      times.limit_ms = 50;
      try {
        expect((await restore(p)).status).toBe(200);
      } finally { times.limit_ms = 30_000; }
      expect((await said(p)).microsoft_365).toEqual(['failed', expect.stringMatching(/^Microsoft 365 did not confirm/)]);
      answer({ deleted_at: '2026-12-01T10:00:00Z' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect([called('microsoft.restoreDeletedAccount').length, (await detailsOf(p)).microsoft_365_restorable]).toEqual([0, true]);
    });

    it('what a restore could not see is remembered without its note, until a sync or a restore sees the account', async () => {
      const { setNotices } = await import('../../lib/person-notices.js');
      const { upsertPlatformAccount } = await import('../../lib/person-store.js');
      const p = await gone(ALONE);
      fails('microsoft.readAccount');
      await restore(p);
      setNotices(org, p.id, 'restore', []);
      expect((await detailsOf(p)).microsoft_365_restorable).toBe(true);
      instead.clear();
      expect([(await restore(p)).status, await microsoftLink(p), (await detailsOf(p)).microsoft_365_restorable]).toEqual([200, 'active', false]);
      await db.query(`UPDATE platform_accounts SET sync_status = 'restore_unconfirmed' WHERE person_id = $1`, [p.id]);
      await upsertPlatformAccount({ organization_id: org, source: 'microsoft_365', external_id: p.microsoftId, platform_state: 'active', sync_status: 'synced' });
      expect((await detailsOf(p)).microsoft_365_restorable).toBe(false);
    });

    it('someone with another Microsoft 365 account now: the old one is not offered', async () => {
      const p = await person('two', { google: false, microsoft: true });
      await db.query(`UPDATE platform_accounts SET platform_state = 'deleted' WHERE person_id = $1`, [p.id]);
      expect((await detailsOf(p)).microsoft_365_restorable).toBe(true);
      await db.query(`INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, 'microsoft_365', $3, $4)`, [org, p.id, randomUUID(), p.email]);
      expect((await detailsOf(p)).microsoft_365_restorable).toBe(false);
    });

    it('their address belongs to someone else in Helios now: refused before any account is made', async () => {
      const p = await gone({});
      directory.delete(p.googleId);
      const other = await person('newcomer', { account: false, google: false });
      await db.query('UPDATE people SET email = $2 WHERE id = $1', [other.id, p.email.toUpperCase()]);
      for (const body of [{}, { if_google_gone: 'new_account' }, { if_google_gone: 'without' }]) {
        const res = await restore(p, body);
        expect([res.status, res.body.error.code, res.body.error.message]).toEqual([409, 'address_in_use', expect.stringMatching(/belongs to newcomer Test in Helios now\. .* Nothing was changed\.$/)]);
      }
      expect([called('users.insert').length, called('users.undelete').length, called('microsoft.restoreDeletedAccount').length, await isDeletedInHelios(p)]).toEqual([0, 0, 0, true]);
    });

    it('the last address of their Google account belongs to someone else in Helios: no account is made with it', async () => {
      const p = await gone({});
      directory.delete(p.googleId);
      const other = await person('newcomer', { account: false, google: false });
      await db.query('UPDATE user_google_snapshots SET primary_email = $2 WHERE user_id = $1', [p.id, other.email]);
      const res = await restore(p, { if_google_gone: 'new_account' });
      expect([res.status, res.body.error.code, called('users.insert').length, await isDeletedInHelios(p)]).toEqual([409, 'address_in_use', 0, true]);
    });

    it('no answer, and it cannot be looked at either: not confirmed, and a later try finds it back', async () => {
      const p = await gone({});
      answersWith('microsoft.restoreDeletedAccount', () => { fails('microsoft.readDeletedAccount', 503); throw new Error('timeout'); });
      expect((await restore(p)).status).toBe(200);
      expect((await said(p)).microsoft_365).toEqual(['failed', expect.stringMatching(/^Microsoft 365 did not confirm whether their account was restored\. You can restore it later/)]);
      expect((await detailsOf(p)).microsoft_365_restorable).toBe(true);
      instead.clear();
      microsoft.add(p.microsoftId);
      deletedAtMicrosoft.delete(p.microsoftId);
      expect((await restore(p)).status).toBe(200);
      expect([await microsoftLink(p), (await detailsOf(p)).microsoft_365_restorable]).toEqual(['active', false]);
    });

    it('no answer though Microsoft restored it: looked at again, and restored', async () => {
      const p = await gone(ALONE);
      answersWith('microsoft.restoreDeletedAccount', () => { deletedAtMicrosoft.delete(p.microsoftId); microsoft.add(p.microsoftId); throw new Error('timeout'); });
      expect((await restore(p)).status).toBe(200);
      expect((await said(p)).microsoft_365![0]).toBe('restored');
    });

    it('Microsoft does not say whether it is deleted, or is not connected: nothing is changed there, and it can be tried again', async () => {
      const connected = jest.spyOn(microsoftGraphService, 'initialize');
      try {
        for (const arrange of [() => fails('microsoft.readAccount'), () => fails('microsoft.readDeletedAccount'), () => { connected.mockResolvedValue(false); }]) {
          const p = await gone(ALONE);
          arrange();
          expect((await restore(p)).status).toBe(200);
          expect((await said(p)).microsoft_365![0]).toBe('failed');
          expect([called('microsoft.restoreDeletedAccount').length, await microsoftLink(p), (await detailsOf(p)).microsoft_365_restorable]).toEqual([0, 'active', true]);
          instead.clear();
        }
      } finally { connected.mockRestore(); Object.assign(microsoftGraphService, { initialize: async () => true }); }
    });

    it('past the 30 days: said, unlinked, and no account is made', async () => {
      const p = await gone(ALONE);
      await db.query(`UPDATE platform_accounts SET platform_state = 'suspended' WHERE person_id = $1`, [p.id]);
      deletedAtMicrosoft.delete(p.microsoftId);
      expect((await restore(p)).status).toBe(200);
      expect((await said(p)).microsoft_365).toEqual(['not_possible', expect.stringMatching(/^Microsoft 365 no longer has their account: .*Helios keeps no copy.*helios m365 users create /)]);
      expect([await microsoftLink(p), await statusOf(p), (await detailsOf(p)).microsoft_365_restorable]).toEqual([undefined, 'active', false]);
    });

    it('not deleted at Microsoft: left as it is', async () => {
      const p = await person('back', { microsoft: true });
      expect((await request(app).delete(`/o/users/${p.id}`).set(as(owner)).send({ google_action: 'keep' })).status).toBe(200);
      expect((await restore(p)).status).toBe(200);
      expect([called('microsoft.restoreDeletedAccount').length, await said(p)]).toEqual([0, {
        google_workspace: ['not_deleted', expect.stringMatching(/was not deleted, so nothing was changed in Google\.$/)],
        microsoft_365: ['not_deleted', 'Their Microsoft 365 account is not deleted, so nothing was changed there.'],
      }]);
      // Blocked there all the same: said, without the reason a deleted account has.
      expect((await request(app).delete(`/o/users/${p.id}`).set(as(owner)).send({ google_action: 'keep' })).status).toBe(200);
      blockedAtMicrosoft.add(p.microsoftId);
      expect((await restore(p)).status).toBe(200);
      expect((await said(p)).microsoft_365![1]).toMatch(/nothing was changed there\. Sign-in to it is blocked in Microsoft 365\. To turn it on, run "helios m365 users enable /);
    });

    describe('Google no longer has the account', () => {
      const past = async () => { const p = await gone({}); directory.delete(p.googleId); return p; };

      it('nothing is changed until the request says what to do', async () => {
        const p = await past();
        const { status, body } = await restore(p);
        expect([status, body.error.code, body.error.details]).toEqual([409, 'new_google_account_needed', expect.objectContaining({ choices: ['new_account', 'without'] })]);
        expect(body.error.message).toMatch(/It is a new account, not a restore: the mail, files and calendar of the old one do not come back\. Nothing was changed\.$/);
        expect([called('users.insert').length, called('microsoft.restoreDeletedAccount').length, await isDeletedInHelios(p)]).toEqual([0, 0, true]);
        expect((await restore(p, { if_google_gone: 'yes' })).status).toBe(400);
      });

      it('a new account: the note and the audit say that it is one, and Microsoft 365 is restored', async () => {
        const p = await past();
        await db.query(`UPDATE platform_accounts SET platform_state = 'suspended' WHERE person_id = $1 AND source = 'google_workspace'`, [p.id]);
        expect((await restore(p, { if_google_gone: 'new_account' })).status).toBe(200);
        // The new one is not suspended, whatever the old one was.
        expect(await statusOf(p)).toBe('active');
        const notes = await said(p);
        expect(notes.google_workspace).toEqual(['new_account', expect.stringMatching(/^Google no longer had their account, so Helios made .* It is a new account, not a restore: the mail, files and calendar of the old one do not come back\. /)]);
        expect(notes.microsoft_365![0]).toBe('restored');
        expect((await auditOf(p)).changes_after.google).toMatchObject({ outcome: 'new_account', message: expect.stringMatching(/not a restore/) });
      });

      it('without one: the person comes back with none, and what the old one was keeps them out no longer', async () => {
        const p = await past();
        await db.query(`UPDATE platform_accounts SET platform_state = 'suspended' WHERE person_id = $1 AND source = 'google_workspace'`, [p.id]);
        expect((await restore(p, { if_google_gone: 'without' })).status).toBe(200);
        expect([called('users.insert').length, await isDeletedInHelios(p), await statusOf(p)]).toEqual([0, false, 'active']);
        expect((await db.query(`SELECT source FROM platform_accounts WHERE person_id = $1`, [p.id])).rows).toEqual([{ source: 'microsoft_365' }]);
        expect((await said(p)).google_workspace![0]).toBe('not_possible');
      });

      describe('and another one has the address', () => {
        /** Another Google account with their address, linked to nobody. */
        const taken = async () => {
          const p = await past();
          const id = `88${String(Date.now()).slice(-9)}${String(++made).padStart(8, '0')}`;
          directory.set(id, { id, primaryEmail: p.email, aliases: [], suspended: false, orgUnitPath: '/', groups: [] });
          return { p, id };
        };
        const googleLink = async (p: Person) => (await db.query(`SELECT external_id FROM platform_accounts WHERE person_id = $1 AND source = 'google_workspace'`, [p.id])).rows.map((r: any) => r.external_id);

        it('asked first, and a new account is not made either', async () => {
          const { p } = await taken();
          for (const body of [{}, { if_google_gone: 'new_account' }]) {
            const res = await restore(p, body);
            expect([res.status, res.body.error.code, res.body.error.details.choices]).toEqual([409, 'google_address_taken', ['link_existing', 'without']]);
            expect(res.body.error.message).toMatch(/is the address of another Google account now \(G User\)\. Link it only if it is theirs\./);
          }
          expect([called('users.insert').length, await googleLink(p), await isDeletedInHelios(p)]).toEqual([0, [p.googleId], true]);
        });

        it('without: not linked, and the note and the audit say who has the address', async () => {
          const { p } = await taken();
          expect((await restore(p, { if_google_gone: 'without' })).status).toBe(200);
          expect([await isDeletedInHelios(p), await googleLink(p)]).toEqual([false, []]);
          expect((await said(p)).google_workspace).toEqual(['not_possible', expect.stringMatching(/another Google account now \(G User\)\. It was not linked/)]);
          expect((await auditOf(p)).changes_after.google).toEqual({ outcome: 'not_possible', message: expect.stringMatching(/\(G User\); it was not linked\.$/) });
        });

        it('linked when asked for, and not called their old one', async () => {
          const { p, id } = await taken();
          expect((await restore(p, { if_google_gone: 'link_existing' })).status).toBe(200);
          expect([await isDeletedInHelios(p), await googleLink(p)]).toEqual([false, [id]]);
          expect((await said(p)).google_workspace).toEqual(['linked_existing', expect.stringMatching(/Google no longer has their account; the other Google account with this address \(G User\) is linked to them now/)]);
          expect((await auditOf(p)).changes_after.google).toMatchObject({ outcome: 'linked_existing', google_workspace_id: id });
        });

        it('linked to another person in Helios: only without, and that leaves the other one alone', async () => {
          const { p, id } = await taken();
          const other = await person('holder', { google: false });
          await db.query(`INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, 'google_workspace', $3, $4)`, [org, other.id, id, p.email]);
          for (const body of [{}, { if_google_gone: 'link_existing' }]) {
            const res = await restore(p, body);
            expect([res.status, res.body.error.code, res.body.error.details.choices, await isDeletedInHelios(p)]).toEqual([409, 'google_account_linked_elsewhere', ['without'], true]);
          }
          expect((await restore(p, { if_google_gone: 'without' })).status).toBe(200);
          expect([await isDeletedInHelios(p), await googleLink(p), await googleLink(other)]).toEqual([false, [], [id]]);
        });
      });

      it('no snapshot: only without one', async () => {
        const p = await past();
        await db.query('DELETE FROM user_google_snapshots WHERE user_id = $1', [p.id]);
        const { body } = await restore(p, { if_google_gone: 'new_account' });
        expect([body.error.code, body.error.details.choices, await isDeletedInHelios(p)]).toEqual(['past_restore_window', ['without'], true]);
      });

      it('the choice is not taken while Google still has the account', async () => {
        const p = await gone({});
        expect((await restore(p, { if_google_gone: 'without' })).status).toBe(200);
        expect([user(p).deleted, (await said(p)).google_workspace![0]]).toEqual([false, 'restored']);
      });
    });

    it('an offboarding that is stopped after Microsoft took the deletion: the person stays, and Microsoft 365 can be restored', async () => {
      const p = await person('stays', { microsoft: true });
      const { stopOffboardings, MADE_ACTIVE } = await import('../../lib/unfinished-offboardings.js');
      answersWith('microsoft.deleteUser', async () => { await stopOffboardings(p.id, { reason: MADE_ACTIVE }); microsoft.delete(p.microsoftId); deletedAtMicrosoft.add(p.microsoftId); });
      await WAYS['a template, now'](p, { ...DELETE_NOW, account_action: 'keep_active' });
      expect([user(p).deleted, await isDeletedInHelios(p), await statusOf(p), await microsoftLink(p), (await detailsOf(p)).microsoft_365_restorable]).toEqual([undefined, false, 'active', 'deleted', true]);
      expect((await restore(p)).status).toBe(200);
      expect([microsoft.has(p.microsoftId), await microsoftLink(p)]).toEqual([true, 'active']);
    });

    it('a suspension of an account that is deleted at Microsoft: said, and it can be restored', async () => {
      const p = await person('stays', { microsoft: true });
      microsoft.delete(p.microsoftId);
      deletedAtMicrosoft.add(p.microsoftId);
      const { failed, said: errors } = await WAYS['a template, now'](p, { account_action: 'suspend_immediately' });
      expect([failed, errors, called('microsoft.disableUser').length]).toEqual([['m365_offboard'], expect.stringMatching(/was deleted already.*Nothing was done there\. To bring it back, restore it from the Connections tab/), 0]);
      expect((await detailsOf(p)).microsoft_365_restorable).toBe(true);
    });
  });

  describe('a person whose Microsoft 365 account Helios has as deleted', () => {
    const linkOf = async (p: Person) => (await db.query(`SELECT platform_state FROM platform_accounts WHERE person_id = $1 AND source = 'microsoft_365'`, [p.id])).rows[0]?.platform_state;
    const marked = async (has: object = {}) => {
      const p = await person('marked', { microsoft: true, ...has });
      await db.query(`UPDATE platform_accounts SET platform_state = 'deleted' WHERE person_id = $1 AND source = 'microsoft_365'`, [p.id]);
      return p;
    };
    const suspend = (p: Person) => request(app).patch(`/o/users/${p.id}/status`).set(as(owner)).send({ status: 'suspended' });

    it('suspended: an account that is there after all is blocked, and linked again', async () => {
      for (const has of [{}, { google: false }]) {
        const p = await marked(has);
        expect((await suspend(p)).status).toBe(200);
        expect([blockedAtMicrosoft.has(p.microsoftId), await linkOf(p), await statusOf(p)]).toEqual([true, 'suspended', 'suspended']);
      }
    });

    it('suspended, and Microsoft does not say: refused, and not said to be done', async () => {
      const p = await marked({ google: false });
      fails('microsoft.readAccount');
      const res = await suspend(p);
      expect([res.status, res.body.error.code, res.body.error.details.platforms, await linkOf(p)]).toEqual([502, 'upstream_error', [expect.objectContaining({ platform: 'microsoft', success: false })], 'deleted']);
    });

    it('suspended, and Microsoft has it deleted: done, and nothing is sent there', async () => {
      const p = await marked();
      microsoft.delete(p.microsoftId);
      deletedAtMicrosoft.add(p.microsoftId);
      expect((await suspend(p)).status).toBe(200);
      expect([called('microsoft.disableUser').length, await linkOf(p), await statusOf(p)]).toEqual([0, 'deleted', 'suspended']);
    });

    it.each(Object.entries(WAYS))('%s, "delete now": an account that is there after all is deleted', async (_way, start) => {
      for (const has of [{}, { google: false }]) {
        const p = await marked(has);
        const { failed } = await start(p, DELETE_NOW);
        expect([failed, microsoft.has(p.microsoftId), deletedAtMicrosoft.has(p.microsoftId), await isDeletedInHelios(p)]).toEqual([[], false, true, true]);
      }
    });

    it('"delete now", and Microsoft does not say: that step fails, and it is done once Microsoft answers', async () => {
      const p = await marked({ google: false });
      fails('microsoft.readAccount');
      const { failed, said } = await WAYS['a template, now'](p, DELETE_NOW);
      expect([failed, said, await isDeletedInHelios(p)]).toEqual([['m365_offboard'], expect.stringMatching(/Microsoft/), false]);
      instead.clear();
      expect([(await WAYS['a template, now'](p, DELETE_NOW)).failed, microsoft.has(p.microsoftId), await isDeletedInHelios(p)]).toEqual([[], false, true]);
    });

    it('"delete now", and Helios has no connection to Microsoft: said, and not done', async () => {
      const p = await marked({ google: false });
      const connected = jest.spyOn(microsoftGraphService, 'initialize').mockResolvedValue(false);
      try {
        const { said } = await WAYS['a template, now'](p, DELETE_NOW);
        expect([said, await isDeletedInHelios(p)]).toEqual([expect.stringMatching(/no working connection to Microsoft 365/), false]);
      } finally { connected.mockRestore(); Object.assign(microsoftGraphService, { initialize: async () => true }); }
    });

    it('"delete now", and Microsoft has it deleted: the rest is done, and nothing is sent there', async () => {
      const p = await marked();
      microsoft.delete(p.microsoftId);
      deletedAtMicrosoft.add(p.microsoftId);
      expect((await WAYS['a template, now'](p, DELETE_NOW)).failed).toEqual([]);
      expect([called('microsoft.deleteUser').length, directory.get(p.googleId)!.deleted, await isDeletedInHelios(p)]).toEqual([0, true, true]);
    });
  });

  describe('deleting a person with a Google account whose answer is lost', () => {
    const remove = (p: Person) => request(app).delete(`/o/users/${p.id}`).set(as(owner)).send({ google_action: 'delete' });
    const lost = (p: Person) => answersWith('users.delete', () => { google['users.delete']!({ userKey: p.googleId }); throw new Error('timeout'); });

    it('Google has it no more: deleted', async () => {
      const p = await person('leaver');
      lost(p);
      expect([(await remove(p)).status, await isDeletedInHelios(p)]).toEqual([200, true]);
    });

    it.each([['gone', true, 200], ['still there', false, 502]])('Google answers that there is nothing to delete, and the account is %s', async (_what, goneThere, expected) => {
      const p = await person('leaver');
      answersWith('users.delete', () => { if (goneThere) google['users.delete']!({ userKey: p.googleId }); throw error(404, 'Resource Not Found: userKey'); });
      expect([(await remove(p)).status, await isDeletedInHelios(p)]).toEqual([expected, goneThere]);
    });

    it('Google cannot say: not confirmed, and the next try deletes the person', async () => {
      const p = await person('leaver');
      answersWith('users.delete', () => { google['users.delete']!({ userKey: p.googleId }); fails('users.get', 503); throw new Error('timeout'); });
      const { status, body } = await remove(p);
      expect([status, body.error.message, await isDeletedInHelios(p)]).toEqual([502, expect.stringMatching(/^Google did not confirm whether .* was deleted there\. Nothing was changed in Helios\. Try again/), false]);
      instead.clear();
      expect([(await remove(p)).status, await isDeletedInHelios(p)]).toEqual([200, true]);
    });

    it('Google still has it: not deleted', async () => {
      const p = await person('leaver');
      fails('users.delete', 503);
      const { status, body } = await remove(p);
      expect([status, body.error.message, await isDeletedInHelios(p)]).toEqual([502, expect.stringMatching(/^Google did not delete /), false]);
    });
  });

  describe('a raw config and per-run settings', () => {
    it('are not taken together: refused, with nothing done', async () => {
      const leaver = await person('leaver');
      const res = await offboard({ config: { person_email: leaver.email }, config_overrides: { account_action: 'keep_active' } });
      expect([res.status, res.body.error]).toEqual([400, expect.objectContaining({ code: 'invalid_request', message: expect.stringContaining('config_overrides goes with template_id') })]);
      expect([calls, await logOf(leaver)]).toEqual([[], []]);
      expect((await offboard({ config: { person_email: leaver.email, account_action: 'keep_active' }, config_overrides: {} })).status).toBe(200);
    });
  });

  describe('making someone again after Google has let go of the account', () => {
    const [team, board, fresh, former] = ['team', 'board', 'fresh', 'former'].map(at);
    const user = (p: Person) => directory.get(p.googleId)!;
    const remove = (p: Person, google_action = 'delete') => request(app).delete(`/o/users/${p.id}`).set(as(owner)).send({ google_action });
    const setActive = (p: Person) => request(app).patch(`/o/users/${p.id}/status`).set(as(owner)).send({ status: 'active' });
    const restore = (p: Person) => request(app).patch(`/o/users/${p.id}/restore`).set(as(owner)).send({ if_google_gone: 'new_account' });
    const offboardOnce = (p: Person, config_overrides: object = {}) => offboard({ person_id: p.id, template_id: templateId, config_overrides: { offboarded_group_email: former, org_unit_path: '/Former', ...config_overrides } });
    /** Deleted in Helios and at Google, past the 20 days, then restored: what the new account has. */
    async function madeAgain(p: Person): Promise<{ groups: string[]; address: string; orgUnit: string }> {
      const gone = await remove(p);
      expect(gone.status).toBe(200);
      const old = user(p).id;
      directory.delete(p.googleId);
      const res = await restore(p);
      expect([res.status, res.body.error]).toEqual([200, undefined]);
      const now = (await db.query(`SELECT external_id FROM platform_accounts WHERE person_id = $1 AND source = 'google_workspace'`, [p.id])).rows[0].external_id;
      expect(now).not.toBe(old);
      p.googleId = now;
      return { groups: [...user(p).groups].sort(), address: user(p).primaryEmail, orgUnit: user(p).orgUnitPath };
    }
    /** What Helios does to the Google account of someone set active again. */
    const reactivate = async (p: Person) => { expect((await setActive(p)).status).toBe(200); user(p).suspended = false; };

    it('offboarded once, then deleted: the groups, licence and org unit from before the offboarding', async () => {
      const p = await person('back', { groups: [team, board] });
      licensed.add(p.email);
      await offboardOnce(p);
      expect(user(p).groups).toEqual([former]);
      licensed.delete(p.email);
      expect(await madeAgain(p)).toEqual({ groups: [board, team], address: p.email, orgUnit: '/Staff' });
      expect(called('licenseAssignments.insert').map((c) => c.args)).toEqual([expect.objectContaining({ skuId: '1010020025', requestBody: { userId: p.email } })]);
    });

    it('offboarded several times: still the groups from before the first', async () => {
      const p = await person('back', { groups: [team, board] });
      fails('members.delete', 503, { only: (a) => a.groupKey === board, times: 1 });
      fails('users.update', 503, { only: (a) => a.requestBody.suspended === true, times: 1 });
      await offboardOnce(p);
      expect(user(p)).toMatchObject({ groups: [board, former], suspended: false });
      await offboardOnce(p);
      await offboardOnce(p);
      expect((await madeAgain(p)).groups).toEqual([board, team]);
    });

    it.each([
      ['set active in Helios', reactivate, [fresh]],
      ['set active in Helios, and suspended again since', async (p: Person) => { await reactivate(p); user(p).suspended = true; }, [fresh]],
      ['set active in Helios, with no groups given', reactivate, []],
      ['restored in Helios while active at Google, and suspended again since', async (p: Person) => {
        expect((await remove(p, 'keep')).status).toBe(200);
        user(p).suspended = false;
        expect((await restore(p)).status).toBe(200);
        user(p).suspended = true;
      }, [fresh]],
      ['unsuspended at Google', async (p: Person) => { user(p).suspended = false; }, [fresh]],
      ['unsuspended at Google, with no groups given', async (p: Person) => { user(p).suspended = false; }, []],
    ])('offboarded, %s, and offboarded again: the groups from before the second', async (_what, back, given) => {
      const p = await person('back', { groups: [team, board] });
      await offboardOnce(p);
      await back(p);
      user(p).groups = [...given];
      await offboardOnce(p);
      expect((await madeAgain(p)).groups).toEqual(given);
    });

    it('offboarded, back, then deleted without another offboarding: the groups they had last', async () => {
      const p = await person('back', { groups: [team] });
      await offboardOnce(p);
      user(p).suspended = false;
      user(p).groups = [fresh];
      expect((await madeAgain(p)).groups).toEqual([fresh]);
    });

    it('kept active by the offboarding: given a group since, they were back', async () => {
      const same = await person('back', { groups: [team] });
      await offboardOnce(same, { account_action: 'keep_active' });
      expect((await madeAgain(same)).groups).toEqual([team]);
      const given = await person('back', { groups: [team] });
      await offboardOnce(given, { account_action: 'keep_active' });
      user(given).groups = [former, fresh];
      expect((await madeAgain(given)).groups).toEqual([former, fresh].sort());
    });

    it('what a run did goes by the snapshot it took, whatever the clock said', async () => {
      const p = await person('back', { groups: [team] });
      await offboardOnce(p);
      await db.query(`UPDATE user_lifecycle_logs SET executed_at = executed_at - interval '1 hour' WHERE user_id = $1`, [p.id]);
      expect((await madeAgain(p)).groups).toEqual([team]);
      const kept = await person('back', { groups: [team] });
      await offboardOnce(kept, { account_action: 'keep_active' });
      await db.query(`UPDATE user_lifecycle_logs SET executed_at = executed_at - interval '1 hour' WHERE user_id = $1`, [kept.id]);
      expect((await madeAgain(kept)).groups).toEqual([team]);
    });

    it('suspended by the second try of a scheduled run: by the snapshot of the first', async () => {
      const p = await person('back', { groups: [team] });
      fails('users.update', 503, { only: (a) => a.requestBody.suspended === true, times: 1 });
      expect((await settle(await schedule(p, { offboarded_group_email: former }))).status).toBe('completed');
      user(p).suspended = false;
      expect((await madeAgain(p)).groups).toEqual([former]);
    });

    it('given a group while suspended: not back', async () => {
      const p = await person('back', { groups: [team] });
      await offboardOnce(p);
      user(p).groups.push(at('alumni'));
      expect((await madeAgain(p)).groups).toEqual([team]);
    });

    it('never offboarded: the last snapshot, also after a deletion Google refused', async () => {
      const p = await person('back', { groups: [team, board] });
      fails('users.delete', 503, { times: 1 });
      expect((await remove(p)).status).toBe(502);
      user(p).groups = [team];
      expect((await madeAgain(p)).groups).toEqual([team]);
    });

    it('a deletion Google refused before the offboarding: the groups the offboarding found', async () => {
      const p = await person('back', { groups: [team, board] });
      fails('users.delete', 503, { times: 1 });
      expect((await remove(p)).status).toBe(502);
      user(p).groups = [team];
      await offboardOnce(p);
      expect((await madeAgain(p)).groups).toEqual([team]);
    });

    it('made again, given other groups and deleted: not what they had two accounts ago', async () => {
      const p = await person('back', { groups: [team] });
      await offboardOnce(p);
      await madeAgain(p);
      user(p).groups = [fresh];
      expect((await madeAgain(p)).groups).toEqual([fresh]);
    });

    it('the address was released: the last address, for the old one is a group now', async () => {
      const p = await person('back', { groups: [team] });
      await offboardOnce(p, { email_release_address: true });
      expect(groups.has(p.email)).toBe(true);
      expect(await madeAgain(p)).toMatchObject({ groups: [team], address: `deprovisioned.${p.email}` });
    });

    it('Google still has the account: back into the org unit it was last in', async () => {
      const p = await person('back', { groups: [team] });
      await offboardOnce(p);
      expect((await remove(p)).status).toBe(200);
      expect((await restore(p)).status).toBe(200);
      expect(called('users.undelete').map((c) => c.args.requestBody)).toEqual([{ orgUnitPath: '/Former' }]);
      // Still suspended, so still gone: deleted once more, the groups are the first ones.
      expect((await madeAgain(p)).groups).toEqual([team]);
    });

    it('a snapshot without the groups says so', async () => {
      const p = await person('back', { groups: [team] });
      fails('groups.list', 403, { times: 1 });
      await offboardOnce(p);
      await remove(p);
      directory.delete(p.googleId);
      expect((await restore(p)).status).toBe(200);
      const details = await request(app).get(`/o/users/${p.id}/details`).set(as(owner));
      expect(JSON.stringify(details.body.data.notices)).toMatch(/not restored: the groups/);
    });
  });

  describe('who gets the files', () => {
    const newOwner = () => called('transfers.insert')[0]?.args.requestBody.newOwnerUserId;
    const raw = async (config: object) => {
      calls = [];
      const leaver = await person('leaver');
      const res = await offboard({ config: { person_email: leaver.email, account_action: 'keep_active', ...config } });
      return res.body.data;
    };

    it('is the linked account of the person chosen, whoever has their address now', async () => {
      const heir = await person('heir');
      directory.get(heir.googleId)!.primaryEmail = `renamed-${heir.email}`;
      const taker = await person('taker');
      directory.get(taker.googleId)!.aliases.push(heir.email);
      await raw({ drive_action: 'transfer_user', drive_transfer_to_person_id: heir.id });
      expect(newOwner()).toBe(heir.googleId);
      await raw({ drive_action: 'transfer_manager', manager_email: heir.email });
      expect(newOwner()).toBe(heir.googleId);
      expect(calls.some((c) => c.args?.userKey === heir.email)).toBe(false);
    });

    it('may be an owner', async () => {
      await raw({ drive_action: 'transfer_user', drive_transfer_to_person_id: owner.id });
      expect(newOwner()).toBe(owner.googleId);
    });

    it('is looked up by address when Helios does not know them, or has no account for them', async () => {
      directory.set('880000000000000000001', { id: '880000000000000000001', primaryEmail: at('outside-helios'), aliases: [], suspended: false, orgUnitPath: '/', groups: [] });
      await raw({ drive_action: 'transfer_manager', manager_email: at('outside-helios') });
      expect(newOwner()).toBe('880000000000000000001');
      const unlinked = await person('unlinked', { google: false });
      directory.set('880000000000000000002', { id: '880000000000000000002', primaryEmail: unlinked.email, aliases: [], suspended: false, orgUnitPath: '/', groups: [] });
      await raw({ drive_action: 'transfer_user', drive_transfer_to_person_id: unlinked.id });
      expect(newOwner()).toBe('880000000000000000002');
    });

    it('their account is gone at Google: not replaced by whoever has the address', async () => {
      const heir = await person('heir');
      directory.delete(heir.googleId);
      directory.set('880000000000000000003', { id: '880000000000000000003', primaryEmail: heir.email, aliases: [], suspended: false, orgUnitPath: '/', groups: [] });
      const reply = await raw({ drive_action: 'transfer_user', drive_transfer_to_person_id: heir.id });
      expect([newOwner(), reply.steps_failed]).toEqual([undefined, ['transfer_drive_files']]);
    });
  });

  describe('a template something still needs', () => {
    const template = async (kind: 'offboarding' | 'onboarding') => (await db.query(
      `INSERT INTO ${kind}_templates (organization_id, name) VALUES ($1, 'Needed') RETURNING id`, [org])).rows[0].id as string;
    const drop = (kind: string, id: string) => request(app).delete(`/r/${kind}-templates/${id}`).set(as(owner));
    const planned = async (p: Person, template_id: string) =>
      (await offboard({ person_id: p.id, template_id, scheduled_for: '2031-01-01T09:00:00Z' })).body.data.id as string;

    it('by a scheduled offboarding: not deleted, and the reply names who it is for; deleted once that is cancelled', async () => {
      const id = await template('offboarding');
      const p = await person('leaver');
      const waiting = await planned(p, id);
      const res = await drop('offboarding', id);
      expect([res.status, res.body.error]).toEqual([409, {
        code: 'template_in_use', details: { waiting: [{ kind: 'scheduled_offboarding', id: waiting, name: p.email }] },
        message: `This template was not deleted, because something still needs it: the scheduled offboarding of ${p.email}. Cancel the offboarding under Scheduled Actions, or let it finish.`,
      }]);
      await db.query(`UPDATE scheduled_user_actions SET status = 'in_progress' WHERE id = $1`, [waiting]);
      expect((await drop('offboarding', id)).status).toBe(409);
      await db.query(`UPDATE scheduled_user_actions SET status = 'cancelled' WHERE id = $1`, [waiting]);
      expect((await drop('offboarding', id)).status).toBe(204);
    });

    it.each(['offboarding', 'onboarding'] as const)('%s, by a request nobody has decided on: the same, until it is decided', async (kind) => {
      const id = await template(kind);
      const request_id = (await db.query(
        `INSERT INTO user_requests (organization_id, request_type, status, email, first_name, last_name, requested_by, template_id)
         VALUES ($1, $2, 'pending', $3, 'Ann', 'Lee', $4, $5) RETURNING id`, [org, kind.replace('ing', ''), at('ann'), owner.id, id])).rows[0].id;
      const res = await drop(kind, id);
      expect([res.status, res.body.error.details.waiting]).toEqual([409, [{ kind: 'request', id: request_id, name: at('ann') }]]);
      expect(res.body.error.message).toMatch(/\. Decide on the request under Requests, or let it finish\.$/);
      await db.query(`UPDATE user_requests SET status = 'rejected' WHERE id = $1`, [request_id]);
      expect((await drop(kind, id)).status).toBe(204);
    });

    it('a scheduled onboarding has its settings already: its template can be deleted', async () => {
      const id = await template('onboarding');
      await db.query(`INSERT INTO scheduled_user_actions (organization_id, target_email, action_type, onboarding_template_id, scheduled_for, created_by)
        VALUES ($1, $2, 'onboard', $3, '2031-01-01', $4)`, [org, at('new'), id, owner.id]);
      expect((await drop('onboarding', id)).status).toBe(204);
    });

    it('a run whose template is gone: fails at once, says why, and does nothing', async () => {
      const id = await template('offboarding');
      const p = await person('leaver');
      const waiting = await planned(p, id);
      await db.query('DELETE FROM offboarding_templates WHERE id = $1', [id]);
      await makeDue(waiting);
      calls = [];
      await processDue();
      expect(await action(waiting)).toEqual({ status: 'failed', retry_count: 0,
        error_message: 'The template this offboarding was scheduled with no longer exists, so it cannot run. Schedule it again with another template.' });
      expect(calls).toEqual([]);
    });
  });

  describe('an action a stopped process left in progress', () => {
    const recover = async () => (await import('../../services/scheduled-action.service.js')).scheduledActionService.recoverInterrupted();
    /** As the row is `minutes` after the process last wrote to it. */
    const left = async (id: string, minutes: number, more = '') => {
      await db.query('ALTER TABLE scheduled_user_actions DISABLE TRIGGER USER');
      await db.query(`UPDATE scheduled_user_actions SET status = 'in_progress', updated_at = now() - $2 * interval '1 minute' ${more} WHERE id = $1`, [id, minutes]);
      await db.query('ALTER TABLE scheduled_user_actions ENABLE TRIGGER USER');
    };

    it('an offboarding goes on with what is not done, once nobody has written to it for a while', async () => {
      const p = await person('leaver', { microsoft: true });
      const id = await schedule(p, DELETE_NOW);
      // The process stops while Microsoft is asked: nothing after that is done or recorded.
      const { lifecycleLogService } = await import('../../services/lifecycle-log.service.js');
      let stopped = false;
      const log = (['logSuccess', 'logFailure', 'logSkipped'] as const).map((name) => {
        const real = (lifecycleLogService as any)[name].bind(lifecycleLogService);
        return jest.spyOn(lifecycleLogService as any, name).mockImplementation((...args: unknown[]) => (stopped ? Promise.reject(new Error('stopped')) : real(...args)));
      });
      const stop = () => { stopped = true; throw new Error('stopped'); };
      for (const method of ['microsoft.disableUser', 'microsoft.deleteUser', 'users.delete']) answersWith(method, stop);
      await processDue();
      log.forEach((spy) => spy.mockRestore());
      const before = await logOf(p);
      await left(id, 9, ', retry_count = 0, next_retry_at = NULL');
      await recover();
      expect((await action(id)).status).toBe('in_progress');
      await left(id, 11);
      await recover();
      expect(await action(id)).toMatchObject({ status: 'pending', retry_count: 1 });
      expect((await logOf(p, 'interrupted')).map((l: any) => l.status)).toEqual(['warning']);
      instead.clear();
      calls = [];
      expect((await settle(id)).status).toBe('completed');
      expect([user(p)?.deleted, microsoft.has(p.microsoftId), await isDeletedInHelios(p)]).toEqual([true, false, true]);
      expect(before.some((l: any) => l.action_step === 'suspend_account' && l.status === 'success')).toBe(true);
      expect([called('users.update').filter((c) => c.args.requestBody.suspended).length, called('users.signOut').length]).toEqual([0, 0]);
    });
    const user = (p: Person) => directory.get(p.googleId);

    it('one this process is carrying out is left alone, however long it takes', async () => {
      const p = await person('leaver');
      const id = await schedule(p, {});
      let during: string | undefined;
      answersWith('users.signOut', async () => { await left(id, 60); await recover(); during = (await action(id)).status; });
      await processDue();
      expect([during, (await action(id)).status]).toEqual(['in_progress', 'completed']);
    });

    it('without tries left, or another kind of action: failed with the reason, and not run again', async () => {
      const p = await person('leaver');
      const last = await schedule(p, {});
      await left(last, 11, ', retry_count = max_retries');
      const suspend = (await db.query(`INSERT INTO scheduled_user_actions (organization_id, user_id, action_type, scheduled_for, created_by)
        VALUES ($1, $2, 'suspend', now() - interval '1 day', $3) RETURNING id`, [org, p.id, owner.id])).rows[0].id;
      await left(suspend, 11);
      await recover();
      for (const id of [last, suspend]) {
        expect(await action(id)).toMatchObject({ status: 'failed', error_message: 'Helios stopped while this was being carried out. See its log for what was done, then schedule it again.' });
      }
      await processDue();
      expect(await statusOf(p)).toBe('active');
    });

    it('can be cancelled at once, which frees its template; another kind cannot', async () => {
      const p = await person('leaver');
      const id = await schedule(p, {});
      await left(id, 1);
      const cancel = (which: string) => request(app).delete(`/r/scheduled-actions/${which}`).set(as(owner)).send({});
      expect((await cancel(id)).status).toBeLessThan(300);
      expect((await action(id)).status).toBe('cancelled');
      const suspend = (await db.query(`INSERT INTO scheduled_user_actions (organization_id, user_id, action_type, scheduled_for, created_by, status)
        VALUES ($1, $2, 'suspend', now() - interval '1 day', $3, 'in_progress') RETURNING id`, [org, p.id, owner.id])).rows[0].id;
      expect([(await cancel(suspend)).status, (await cancel(id)).status]).toEqual([400, 400]);
      await db.query('DELETE FROM scheduled_user_actions WHERE id = $1', [suspend]);
    });

    it('an offboarding nobody wrote to for more than seven days: failed, with the reason, and nothing is done; a more recent one goes on', async () => {
      const [old, recent] = [await person('leaver'), await person('leaver')];
      const [a, b] = [await schedule(old, DELETE_NOW), await schedule(recent, DELETE_NOW)];
      await left(a, 7 * 24 * 60 + 5);
      await left(b, 7 * 24 * 60 - 5);
      calls = [];
      await recover();
      const said = 'Helios stopped while this was being carried out. That was more than 7 days ago, so it was not taken up again. See its log for what was done, then schedule it again if it is still wanted.';
      expect(await action(a)).toMatchObject({ status: 'failed', error_message: said });
      expect((await logOf(old, 'interrupted')).map((l: any) => l.step_description ?? l.error_message)).toEqual([said]);
      expect((await action(b)).status).toBe('pending');
      await processDue();
      expect([!!user(old)!.deleted, user(recent)!.deleted]).toEqual([false, true]);
    });

    it('while one is carried out its row is written to every minute', async () => {
      const p = await person('leaver');
      const id = await schedule(p, {});
      const beats: Array<() => void> = [];
      const real = globalThis.setInterval;
      const spy = jest.spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms: number, ...rest: any[]) => {
        if (ms === 60_000) beats.push(run);
        return (real as any)(run, ms, ...rest);
      }) as any);
      const fresh = async () => (await db.query(`SELECT updated_at > now() - interval '1 minute' AS fresh FROM scheduled_user_actions WHERE id = $1`, [id])).rows[0].fresh;
      const seen: boolean[] = [];
      answersWith('users.signOut', async () => {
        await left(id, 9);
        seen.push(await fresh());
        beats.forEach((beat) => beat());
        for (let i = 0; i < 50 && !(await fresh()); i++) await new Promise((r) => setTimeout(r, 20));
        seen.push(await fresh());
      });
      try { await processDue(); } finally { spy.mockRestore(); }
      expect([beats.length, seen]).toEqual([1, [false, true]]);
    });

    it('one that ended while its cancellation was on the way: refused, and it stays as it ended', async () => {
      const p = await person('leaver');
      const id = await schedule(p, {});
      const { scheduledActionService } = await import('../../services/scheduled-action.service.js');
      const read = scheduledActionService.getAction.bind(scheduledActionService);
      const spy = jest.spyOn(scheduledActionService, 'getAction').mockImplementation(async (...args: any[]) => {
        const found = await (read as any)(...args);
        await db.query(`UPDATE scheduled_user_actions SET status = 'completed' WHERE id = $1`, [id]);
        return found;
      });
      try { expect((await request(app).delete(`/r/scheduled-actions/${id}`).set(as(owner)).send({})).status).toBe(400); } finally { spy.mockRestore(); }
      expect((await action(id)).status).toBe('completed');
    });

    it('taken up by another try: the first one stops before it suspends', async () => {
      const p = await person('leaver');
      const id = await schedule(p, { drive_action: 'transfer_manager' });
      answersWith('transfers.get', async () => { await db.query('UPDATE scheduled_user_actions SET retry_count = retry_count + 1 WHERE id = $1', [id]); return through(); });
      await processDue();
      expect([user(p)!.suspended, (await logOf(p, 'stop_offboarding'))[0].error_message]).toEqual([false, expect.stringMatching(/^Another try of this scheduled offboarding has begun\./)]);
    });
  });

  it('a snapshot dated far ahead does not take later ones along', async () => {
    const { userSnapshotService } = await import('../../services/user-snapshot.service.js');
    const p = await person('leaver');
    const take = async () => (await userSnapshotService.capture(org, { userId: p.id, googleWorkspaceId: p.googleId, primaryEmail: p.email, reason: 'manual', takenBy: null })).snapshot!.id;
    const first = await take();
    await db.query(`UPDATE user_google_snapshots SET taken_at = now() + interval '3 years' WHERE id = $1`, [first]);
    const [second, third] = [await take(), await take()];
    const list = await userSnapshotService.list(org, p.id);
    expect(list.map((s) => s.id)).toEqual([third, second, first]);
    expect((await db.query(`SELECT count(*)::int AS n FROM user_google_snapshots WHERE user_id = $1 AND taken_at > now() + interval '1 minute'`, [p.id])).rows[0].n).toBe(0);
  });

  it('the snapshots of an account are in the order they were taken, also when the clock was put back', async () => {
    const { userSnapshotService } = await import('../../services/user-snapshot.service.js');
    const p = await person('leaver');
    const take = async () => (await userSnapshotService.capture(org, { userId: p.id, googleWorkspaceId: p.googleId, primaryEmail: p.email, reason: 'manual', takenBy: null })).snapshot!.id;
    const first = await take();
    await db.query(`UPDATE user_google_snapshots SET taken_at = now() + interval '1 hour' WHERE id = $1`, [first]);
    const [second, third] = [await take(), await take()];
    expect((await userSnapshotService.list(org, p.id)).map((s) => s.id)).toEqual([third, second, first]);
    expect((await userSnapshotService.latest(org, p.id))!.id).toBe(third);
  });

  describe('whether the calendar goes to the person who gets the files', () => {
    /** The calendar moves with the files: the two choices name one person. */
    async function together(manager_email: string, calendar_transfer_to_person_id: string): Promise<boolean> {
      calls = [];
      const leaver = await person('leaver');
      await offboard({ config: { person_email: leaver.email, account_action: 'keep_active', drive_action: 'transfer_manager', manager_email, calendar_transfer_meeting_ownership: true, calendar_transfer_to_person_id } });
      return called('transfers.insert')[0].args.requestBody.applicationDataTransfers.length === 2;
    }
    const atGoogle = async (p: Person, address: string) => {
      directory.get(p.googleId)!.aliases.push(address.toLowerCase());
      await db.query(`UPDATE platform_accounts SET email = $2 WHERE person_id = $1 AND source = 'google_workspace'`, [p.id, address]);
    };

    it('their Helios address, in capitals too', async () => {
      const p = await person('heir');
      await atGoogle(p, at(`google-${made}`));
      expect([await together(p.email, p.id), await together(p.email.toUpperCase(), p.id)]).toEqual([true, true]);
    });

    it('their Google address, in capitals too', async () => {
      const p = await person('heir');
      const address = at(`google-${made}`);
      await atGoogle(p, address);
      expect([await together(address, p.id), await together(address.toUpperCase(), p.id)]).toEqual([true, true]);
    });

    it('an address two people have is neither of them', async () => {
      const [one, two] = [await person('one'), await person('two')];
      await db.query(`UPDATE platform_accounts SET email = $2 WHERE person_id = $1 AND source = 'google_workspace'`, [two.id, one.email]);
      expect([await together(one.email, one.id), await together(one.email, two.id)]).toEqual([false, false]);
    });

    it('someone removed is nobody', async () => {
      const p = await person('gone');
      await db.query('UPDATE people SET deleted_at = now() WHERE id = $1', [p.id]);
      expect(await together(p.email, p.id)).toBe(false);
    });

    it('two names Helios cannot resolve are not the same person', async () => {
      const unknown = at('nobody-here');
      directory.set('880000000000000000004', { id: '880000000000000000004', primaryEmail: unknown, aliases: [], suspended: false, orgUnitPath: '/', groups: [] });
      expect(await together(unknown, randomUUID())).toBe(false);
    });
  });
});
