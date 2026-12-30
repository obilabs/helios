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
/** Addresses with a licence, besides the admin's. */
const licensed = new Set<string>();
let calls: { method: string; args: any }[] = [];
/** What a method does instead of answering: an error to throw, or another answer; for the calls `only` picks. */
const instead = new Map<string, { answer: () => unknown; only?: (args: any) => boolean; times?: number }>();
const error = (code: number, message: string) => Object.assign(new Error(message), { code, response: { status: code, data: { error: { code, message } } } });
const fails = (method: string, code = 503, over: { only?: (args: any) => boolean; times?: number } = {}) =>
  instead.set(method, { answer: () => { throw error(code, `stand-in ${code}`); }, ...over });
const answers = (method: string, answer: unknown) => instead.set(method, { answer: () => answer });

const find = (key: string, deleted = false): GoogleUser => {
  const k = String(key).toLowerCase();
  const user = [...directory.values()].find((u) => !!u.deleted === deleted && (u.id === k || u.primaryEmail === k || u.aliases.includes(k)));
  if (!user) throw error(404, 'Resource Not Found: userKey');
  return user;
};
let newAccounts = 0;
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
  'transfers.insert': () => ({ id: 'transfer-1' }),
  'transfers.get': () => ({ overallTransferStatusCode: 'completed', applicationDataTransfers: [] }),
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
  return google[method]?.(args) ?? {};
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
  'microsoft.getUser': ({ id }: any) => (microsoft.has(id) ? { id } : null),
  'microsoft.getUserLicenses': () => [{ skuId: 'sku-1' }],
  'microsoft.deleteUser': ({ id }: any) => { microsoft.delete(id); },
});
Object.assign(microsoftGraphService, {
  initialize: async () => true, getUser: async (id: string) => (await call('microsoft.getUser', { id })) && microsoft.has(id) ? { id } : null,
  disableUser: graph('disableUser'), getUserLicenses: async () => [{ skuId: 'sku-1' }], removeLicense: graph('removeLicense'), deleteUser: graph('deleteUser'),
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
  let made = 0;

  async function person(name: string, has: { google?: boolean; microsoft?: boolean; groups?: string[]; orgUnit?: string } = {}): Promise<Person> {
    const p: Person = { id: randomUUID(), email: at(`${name}-${++made}`), googleId: `1${String(Date.now()).slice(-9)}${String(made).padStart(11, '0')}`, microsoftId: randomUUID() };
    await db.query(`INSERT INTO people (id, organization_id, person_type, first_name, last_name, email, reports_to_id) VALUES ($1, $2, 'staff', $3, 'Test', $4, $5)`,
      [p.id, org, name, p.email, manager?.id ?? null]);
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: p.id, organizationId: org, email: p.email, status: 'active' });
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
    const { scheduledActionService } = await import('../../services/scheduled-action.service.js');
    // Only this organization's due actions: the database is shared with other suites.
    const pending = scheduledActionService.getPendingActions.bind(scheduledActionService);
    jest.spyOn(scheduledActionService, 'getPendingActions').mockImplementation((_all, limit) => pending(org, limit));
    processDue = () => scheduledActionService.processPendingActions(50);
  });
  beforeEach(() => { calls = []; instead.clear(); });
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
      ['one part of the transfer failed', TRANSFER, 'transfer_drive_files', () => answers('transfers.get', { overallTransferStatusCode: 'completed', applicationDataTransfers: [{ applicationId: '1', applicationTransferStatus: 'failed' }] })],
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
    it('is deleted at Microsoft and kept in Helios', async () => {
      const leaver = await person('leaver', { google: false, microsoft: true });
      const res = await offboard({ person_id: leaver.id, template_id: templateId, config_overrides: DELETE_NOW });
      expect([microsoft.has(leaver.microsoftId), await isDeletedInHelios(leaver)]).toEqual([false, false]);
      expect(res.body.data.errors).toEqual(expect.arrayContaining([expect.stringMatching(/^The person was not deleted in Helios/)]));
    });

    it('would be deleted in Helios too with `deletesPersonWithOnlyMicrosoft`, once Microsoft has done it', async () => {
      service.deletesPersonWithOnlyMicrosoft = true;
      try {
        const leaver = await person('leaver', { google: false, microsoft: true });
        await offboard({ person_id: leaver.id, template_id: templateId, config_overrides: DELETE_NOW });
        expect([await isDeletedInHelios(leaver), (await logOf(leaver, 'delete_helios_account')).map((l: any) => l.status)]).toEqual([true, ['success']]);
        const kept = await person('leaver', { google: false, microsoft: true });
        fails('microsoft.deleteUser');
        await offboard({ person_id: kept.id, template_id: templateId, config_overrides: DELETE_NOW });
        expect(await isDeletedInHelios(kept)).toBe(false);
      } finally { service.deletesPersonWithOnlyMicrosoft = false; }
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

  describe('making someone again after Google has let go of the account', () => {
    const [team, board, fresh, former] = ['team', 'board', 'fresh', 'former'].map(at);
    const user = (p: Person) => directory.get(p.googleId)!;
    const remove = (p: Person, google_action = 'delete') => request(app).delete(`/o/users/${p.id}`).set(as(owner)).send({ google_action });
    const setActive = (p: Person) => request(app).patch(`/o/users/${p.id}/status`).set(as(owner)).send({ status: 'active' });
    const restore = (p: Person) => request(app).patch(`/o/users/${p.id}/restore`).set(as(owner)).send({});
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
        user(p).suspended = false;
        expect([(await remove(p, 'keep')).status, (await restore(p)).status, await statusOf(p)]).toEqual([200, 200, 'active']);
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
