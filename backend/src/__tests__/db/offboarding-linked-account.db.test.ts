/**
 * An offboarding acts on the person's linked outside account: the Google
 * Workspace or Microsoft 365 account whose unique id platform_accounts holds
 * for them. Through the real routes, the real scheduler and a real database
 * (CI "Seed Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_*
 * name that database.
 *
 * The sign-in cookie, Google and Microsoft are stood in for. Google is a small
 * directory that finds an account by id, primary address or alias, as Google
 * does, and both keep every call.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `linked-${tag}.example`;
const workspaceAdmin = `workspace-admin@${domain}`;

interface GoogleUser { id: string; primaryEmail: string; aliases: string[] }
interface Call { vendor: 'google' | 'microsoft'; method: string; args: any; subject?: string }

/** Every vendor call, in order: the method, what it was given, and as whom. */
let calls: Call[] = [];
const directory = new Map<string, GoogleUser>();
/** Keys (ids or addresses) Google cannot answer for. */
const unanswered = new Set<string>();
/** Google methods that answer with an error, by method: the status, and for which call when not every one. */
const failing = new Map<string, { code: number; error?: Error; only?: (args: any) => boolean }>();
/** Google's answer to a token exchange for a permission nobody authorised. */
const notAuthorised = (): Error => Object.assign(new Error('unauthorized_client: Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.'), {
  code: 401, response: { status: 401, data: { error: 'unauthorized_client', error_description: 'Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.' } },
});
/** Google's answer to a call it got, with its reason. */
const refusal = (code: number, reason: string, message: string): Error =>
  Object.assign(new Error(message), { code, response: { status: code, data: { error: { code, message, errors: [{ reason }] } } } });
const microsoft = new Set<string>();
let microsoftConnected = true;

const findUser = (key: string): GoogleUser | undefined => {
  const k = String(key).toLowerCase();
  return [...directory.values()].find((u) => u.id === k || u.primaryEmail === k || u.aliases.includes(k));
};
const notFound = () => Object.assign(new Error('Resource Not Found: userKey'), { code: 404 });

/** What Google answers, by method; anything else answers with nothing in it. */
const google: Record<string, (args: any) => unknown> = {
  'users.get': ({ userKey }) => {
    if (unanswered.has(userKey)) throw Object.assign(new Error('Backend Error'), { code: 503 });
    const user = findUser(userKey);
    if (!user) throw notFound();
    return { ...user, aliases: [...user.aliases] };
  },
  'users.update': ({ userKey, requestBody }) => {
    const user = findUser(userKey);
    if (!user) throw notFound();
    if (requestBody.primaryEmail) {
      user.aliases.push(user.primaryEmail);
      user.primaryEmail = requestBody.primaryEmail;
    }
    return {};
  },
  'users.aliases.delete': ({ userKey, alias }) => {
    const user = findUser(userKey)!;
    user.aliases = user.aliases.filter((a) => a !== alias);
    return {};
  },
  'groups.list': () => ({ groups: [{ id: 'group-1', email: `team@${domain}` }] }),
  'tokens.list': () => ({ items: [{ clientId: 'client-1' }] }),
  'events.list': () => ({ items: [] }),
  'transfers.insert': () => ({ id: 'transfer-1' }),
  'transfers.get': () => ({ overallTransferStatusCode: 'completed', applicationDataTransfers: ['55656082996', '435070579839'].map((applicationId) => ({ applicationId, applicationTransferStatus: 'completed' })) }),
  'matters.create': () => ({ matterId: 'matter-1' }),
  // An edition with Vault in it (Business Plus).
  'licenseAssignments.listForProduct': ({ productId }) =>
    (productId === 'Google-Apps' ? { items: [{ productId, skuId: '1010020025', userId: workspaceAdmin }] } : {}),
};

function recorder(subject: string | undefined, path: string[] = []): any {
  return new Proxy((): undefined => undefined, {
    get: (_t, key): any => (typeof key === 'symbol' || key === 'then' ? undefined : recorder(subject, [...path, key])),
    apply: async (_t, _self, args) => {
      const method = path.join('.');
      calls.push({ vendor: 'google', method, args: args[0], ...(subject ? { subject } : {}) });
      const fails = failing.get(method);
      if (fails && (fails.only?.(args[0]) ?? true)) throw fails.error ?? Object.assign(new Error(`stand-in ${fails.code}`), { code: fails.code });
      return { data: google[method]?.(args[0]) ?? {} };
    },
  });
}
jest.unstable_mockModule('googleapis', () => ({
  google: new Proxy({}, { get: () => (options: any) => recorder(options?.auth?.subject) }),
}));
jest.unstable_mockModule('google-auth-library', () => ({
  JWT: class { subject?: string; constructor(o: any) { this.subject = o?.subject; } async authorize() { return {}; } },
}));
let microsoftSilent = false;
const graph = (method: string, answer: (id: string) => unknown = () => undefined) => async (id: string) => {
  calls.push({ vendor: 'microsoft', method, args: { id } });
  return answer(id);
};
jest.unstable_mockModule('../../services/microsoft-graph.service.js', () => ({
  microsoftGraphService: {
    initialize: async () => microsoftConnected,
    readAccount: graph('readAccount', (id) => (microsoft.has(id) ? { id, sign_in_name: `${id}@${domain}`, proxy_addresses: [] } : null)),
    disableUser: graph('disableUser', () => { if (microsoftSilent) throw new Error('timeout'); }),
    getUserLicenses: graph('getUserLicenses', () => [{ skuId: 'sku-1' }]),
    removeLicense: graph('removeLicense'),
    deleteUser: graph('deleteUser'),
    readDeletedAccount: graph('readDeletedAccount', () => null),
  },
}));
jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
        if (!id) return null;
        return { user: { id, email: `${id}@${domain}`, organizationId: org }, session: { token: `t-${id}` } };
      },
    },
  },
}));

const { db } = await import('../../database/connection.js');

run('The account an offboarding acts on (real database)', () => {
  interface Person { id: string; email: string; googleId: string; microsoftId: string }
  let owner: Person;
  let admin: Person;
  let manager: Person;
  let templateId: string;
  let app: Express;
  let processDue: () => Promise<unknown>;
  let made = 0;

  /** A person with a Helios account and, unless told otherwise, a linked Google account at their address. */
  async function person(name: string, has: { google?: boolean; microsoft?: boolean } = {}): Promise<Person> {
    const id = randomUUID();
    const p: Person = {
      id,
      email: `${name}-${++made}@${domain}`,
      googleId: `1${String(Date.now()).slice(-9)}${String(made).padStart(11, '0')}`,
      microsoftId: randomUUID(),
    };
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, p.email],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId: org, email: p.email, status: 'active' });
    if (has.google !== false) {
      directory.set(p.googleId, { id: p.googleId, primaryEmail: p.email, aliases: [] });
      await link(p, 'google_workspace', p.googleId);
    }
    if (has.microsoft) {
      microsoft.add(p.microsoftId);
      await link(p, 'microsoft_365', p.microsoftId.toUpperCase());
    }
    return p;
  }
  const link = (p: Person, source: string, externalId: string) => db.query(
    `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, $3, $4, $5)`,
    [org, p.id, source, externalId, p.email],
  );
  /** An alias on the account, at Google and in the synced copy. */
  async function addAlias(p: Person, alias: string): Promise<void> {
    const user = directory.get(p.googleId)!;
    user.aliases.push(alias);
    await db.query('DELETE FROM gw_synced_users WHERE organization_id = $1 AND google_id = $2', [org, p.googleId]);
    await db.query(
      `INSERT INTO gw_synced_users (organization_id, google_id, email, raw_data) VALUES ($1, $2, $3, $4)`,
      [org, p.googleId, user.primaryEmail, JSON.stringify({ aliases: user.aliases })],
    );
  }

  const as = (who: Person) => ({ Cookie: `session=${who.id}` });
  const offboard = (who: Person, body: object) => request(app).post('/r/offboard').set(as(who)).send(body);
  const statusOf = async (p: Person) => (await db.query('SELECT status FROM accounts WHERE id = $1', [p.id])).rows[0].status;
  const googleStateOf = async (p: Person) =>
    (await db.query(`SELECT platform_state FROM platform_accounts WHERE person_id = $1 AND source = 'google_workspace'`, [p.id])).rows[0]?.platform_state;
  const logOf = async (p: Person) => (await db.query(
    `SELECT action_step, status, step_description, error_message FROM user_lifecycle_logs
      WHERE organization_id = $1 AND user_id = $2 ORDER BY executed_at, step_order`, [org, p.id])).rows;

  const READS = new Set([
    'users.get', 'readAccount', 'groups.list', 'tokens.list', 'events.list', 'transfers.get', 'domains.list',
    // The snapshot.
    'licenseAssignments.listForProduct', 'users.settings.getAutoForwarding', 'users.settings.getVacation', 'users.settings.delegates.list', 'users.settings.sendAs.list',
  ]);
  const changing = () => calls.filter((c) => !READS.has(c.method));
  /** The calls and the text of everything they carried. */
  const sent = () => JSON.stringify(calls);

  /** Every Google step a run can ask for, except the address release and the Vault hold, which does not go with a deletion. */
  const EVERYTHING = {
    drive_action: 'transfer_manager', email_action: 'forward_manager', email_delegate_enabled: true,
    email_auto_reply_enabled: true, email_auto_reply_message: 'Gone', remove_signature: true, cancel_future_events: true,
    remove_from_all_groups: true, offboarded_group_email: `offboarded@${domain}`, revoke_oauth_tokens: true,
    sign_out_all_devices: true, reset_password: true, org_unit_path: '/Offboarded',
    account_action: 'suspend_immediately', delete_account: true, delete_immediately: true, license_action: 'remove_immediately',
  };
  const EVERY_GOOGLE_STEP = [
    'snapshot_account', 'transfer_drive_files', 'setup_email_forwarding', 'setup_mailbox_delegation', 'remove_signature',
    'set_auto_reply', 'cancel_future_events', 'remove_from_groups', 'add_to_offboarded_group', 'revoke_oauth_tokens',
    'sign_out_devices', 'reset_password', 'move_to_org_unit', 'suspend_account', 'delete_account',
  ];
  const NO_LINK = 'No Google Workspace account is linked to this person in Helios, so nothing was done in Google. Run a sync and try again if they have one.';
  const GONE = 'The Google Workspace account Helios has on record for this person no longer exists in Google, so nothing was done in Google. Run a sync.';
  /** The line of the reply that names each step asked for and not done. */
  const notDone = (reason: string, steps = EVERY_GOOGLE_STEP.filter((s) => s !== 'snapshot_account')) => `${reason} Not done: ${steps.join(', ')}.`;
  const KEPT = expect.stringMatching(/^The person was not deleted in Helios/);
  const isKept = async (p: Person) => (await db.query('SELECT deleted_at FROM people WHERE id = $1', [p.id])).rows[0]?.deleted_at === null;
  /** Google takes longer to list the meetings than a sweep may last. Returns how to put it right. */
  function outOfTime(): () => void {
    const list = google['events.list'];
    let late = 0;
    const real = Date.now;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => real() + late);
    google['events.list'] = () => {
      late += 10 * 60_000;
      return { items: [{ id: 'e1', organizer: { self: true } }, { id: 'e2', organizer: { self: true } }] };
    };
    return () => { clock.mockRestore(); google['events.list'] = list; };
  }
  const everything = () => ({ ...EVERYTHING, manager_email: manager.email });

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query('INSERT INTO organizations (id, name, domain) VALUES ($1, $2, $3)', [org, 'Offboarding account', domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    await db.query(
      `INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain) VALUES ($1, $2, $3, $4)`,
      [org, JSON.stringify({ client_email: `robot@${domain}`, private_key: 'stand-in' }), workspaceAdmin, domain],
    );
    directory.set('900000000000000000001', { id: '900000000000000000001', primaryEmail: workspaceAdmin, aliases: [`it-desk@${domain}`] });
    owner = await person('owner');
    await bootstrapOwner(owner.id, org);
    admin = await person('admin');
    await setBuiltInRole(admin.id, 'admin', owner.id);
    manager = await person('manager');
    const t = await db.query(
      `INSERT INTO offboarding_templates
         (organization_id, name, drive_action, email_action, remove_from_all_groups, revoke_oauth_tokens,
          sign_out_all_devices, reset_password, account_action, calendar_decline_future_meetings,
          calendar_transfer_meeting_ownership, remove_signature, remove_from_shared_drives)
       VALUES ($1, 'Plain', 'keep', 'keep', true, true, true, true, 'suspend_immediately', false, false, false, false) RETURNING id`,
      [org],
    );
    templateId = t.rows[0].id;

    const { default: router } = await import('../../routes/lifecycle.routes.js');
    app = express();
    app.use(express.json());
    app.use('/r', router);
    const { scheduledActionService } = await import('../../services/scheduled-action.service.js');
    // Only this organization's due actions: the database is shared with other suites.
    const pending = scheduledActionService.getPendingActions.bind(scheduledActionService);
    jest.spyOn(scheduledActionService, 'getPendingActions').mockImplementation((_all, limit) => pending(org, limit));
    processDue = () => scheduledActionService.processPendingActions(50);
  });

  beforeEach(() => { calls = []; unanswered.clear(); failing.clear(); microsoftConnected = true; });

  afterAll(async () => {
    await db.query(`UPDATE scheduled_user_actions SET status = 'cancelled' WHERE status = 'pending' AND organization_id = $1`, [org]);
    await db.close();
  });

  describe('Google Workspace', () => {
    /** Each account key in the recorded calls, with its method. */
    const keysSent = () => calls.flatMap((c) => [c.args?.userKey, c.args?.memberKey].filter(Boolean).map((k) => `${c.method} ${k}`));

    it('every call carries the linked account\'s id, or its primary address where Google takes only an address', async () => {
      const leaver = await person('leaver');
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId, config_overrides: everything() });
      expect([res.status, res.body.data?.steps_failed]).toEqual([200, []]);
      expect(res.body.data.steps_completed).toEqual(expect.arrayContaining(EVERY_GOOGLE_STEP));

      expect([...new Set(keysSent())].sort()).toEqual([
        `groups.list ${leaver.googleId}`,
        `members.delete ${leaver.googleId}`,
        `tokens.delete ${leaver.googleId}`,
        `tokens.list ${leaver.googleId}`,
        `users.delete ${leaver.googleId}`,
        // The person, the new owner of the files, and the admin Helios connects with.
        `users.get ${leaver.googleId}`,
        `users.get ${manager.googleId}`,
        // The delegate, who is named by an address.
        `users.get ${manager.email}`,
        `users.get ${workspaceAdmin}`,
        `users.signOut ${leaver.googleId}`,
        `users.update ${leaver.googleId}`,
      ].sort());
      expect(calls.find((c) => c.method === 'transfers.insert')!.args.requestBody)
        .toMatchObject({ oldOwnerUserId: leaver.googleId, newOwnerUserId: manager.googleId });
      // Acting as the person: their mailbox and calendar only.
      expect([...new Set(calls.map((c) => c.subject))].sort()).toEqual([leaver.email, workspaceAdmin].sort());
      expect(calls.find((c) => c.method === 'members.insert')!.args.requestBody.email).toBe(leaver.email);
      const held = await person('leaver');
      await offboard(admin, { person_id: held.id, template_id: templateId, config_overrides: { preserve_with_vault: true } });
      expect(calls.filter((c) => c.method === 'matters.holds.create').map((c) => c.args.requestBody.accounts))
        .toEqual([[{ email: held.email }], [{ email: held.email }]]);
    });

    it('the address Helios has on file is not a key: the linked account is offboarded', async () => {
      const elsewhere = await person('elsewhere');
      const alias = `was-${elsewhere.email}`;
      await addAlias(elsewhere, alias);
      const leaver = await person('leaver');
      await db.query('UPDATE people SET email = $2 WHERE id = $1', [leaver.id, alias]);

      const res = await offboard(owner, { person_id: leaver.id, template_id: templateId, config_overrides: everything() });
      expect([res.status, res.body.data?.steps_failed]).toEqual([200, []]);
      expect(sent()).not.toContain(alias);
      expect(sent()).not.toContain(elsewhere.googleId);
      expect(calls.find((c) => c.method === 'users.update')!.args.userKey).toBe(leaver.googleId);
      expect(calls.filter((c) => c.subject === leaver.email).length).toBeGreaterThan(0);
    });

    it('the mailbox is given to the delegate\'s linked account, or the step says why not', async () => {
      const [leaver, next] = [await person('leaver'), await person('next')];
      const live = `live-${next.email}`;
      Object.assign(directory.get(next.googleId)!, { primaryEmail: live, aliases: [next.email] });
      const given = { email_action: 'forward_manager', email_delegate_enabled: true, manager_email: manager.email };
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId, config_overrides: { ...given, delegate_email: next.email } });
      expect(res.body.data.steps_completed).toContain('setup_mailbox_delegation');
      const delegates = () => calls.filter((c) => c.method === 'users.settings.delegates.create').map((c) => c.args.requestBody.delegateEmail);
      expect(delegates()).toEqual([live]);

      calls = [];
      const [second, unlinked] = [await person('leaver'), await person('unlinked', { google: false })];
      directory.set('77001', { id: '77001', primaryEmail: unlinked.email, aliases: [] });
      const refused = await offboard(admin, { person_id: second.id, template_id: templateId, config_overrides: { ...given, delegate_email: unlinked.email } });
      expect(refused.body.data.steps_failed).toEqual(['setup_mailbox_delegation']);
      expect(delegates()).toEqual([]);

      // Suspended at Google: the reply and the log name the delegate, with the reason.
      const [third, away] = [await person('leaver'), await person('away')];
      Object.assign(directory.get(away.googleId)!, { suspended: true });
      const suspended = await offboard(admin, { person_id: third.id, template_id: templateId, config_overrides: { ...given, delegate_email: away.email } });
      const why = `${away.email} was not given access: The delegate's Google Workspace account is suspended`;
      expect([suspended.body.data.steps_failed, suspended.body.data.errors, delegates()]).toEqual([['setup_mailbox_delegation'], [expect.stringContaining(why)], []]);
      const log = await db.query(`SELECT error_message FROM user_lifecycle_logs WHERE user_id = $1 AND action_step = 'setup_mailbox_delegation'`, [third.id]);
      expect(log.rows).toEqual([{ error_message: expect.stringContaining(why) }]);
    });

    it.each(['an alias', 'the Google id', 'capitals'])('a raw config naming the person by %s acts on their account', async (how) => {
      const leaver = await person('leaver');
      const alias = `short-${leaver.email}`;
      await addAlias(leaver, alias);
      const name = { 'an alias': alias, 'the Google id': leaver.googleId, capitals: leaver.email.toUpperCase() }[how]!;
      const res = await offboard(admin, { config: { ...everything(), person_email: name } });
      expect([res.status, res.body.data?.steps_failed]).toEqual([200, []]);
      expect(sent()).not.toContain(alias);
      expect(sent()).not.toContain(leaver.email.toUpperCase());
      expect(calls.filter((c) => c.method === 'users.update').map((c) => c.args.userKey)).toEqual(
        expect.arrayContaining([leaver.googleId]));
      expect(calls.find((c) => c.method === 'users.settings.updateAutoForwarding')!.subject).toBe(leaver.email);
    });

    it('renamed at Google since the last sync: acts at the primary address Google gives now', async () => {
      const leaver = await person('leaver');
      const now = `renamed-${leaver.email}`;
      directory.get(leaver.googleId)!.primaryEmail = now;
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId, config_overrides: everything() });
      expect([res.status, res.body.data?.steps_failed]).toEqual([200, []]);
      expect(sent().replaceAll(now, '')).not.toContain(leaver.email);
      expect(calls.find((c) => c.method === 'users.settings.updateVacation')!.subject).toBe(now);
      expect(calls.find((c) => c.method === 'events.list')!.args.calendarId).toBe(now);
    });

    it('releasing the address renames the linked account, and later steps use the new address', async () => {
      const leaver = await person('leaver');
      const res = await offboard(admin, {
        person_id: leaver.id, template_id: templateId,
        config_overrides: { email_release_address: true, email_release_group_enabled: false, preserve_with_vault: true },
      });
      expect([res.status, res.body.data?.steps_failed]).toEqual([200, []]);
      expect(calls.filter((c) => c.method === 'users.update' && c.args.requestBody.primaryEmail).map((c) => c.args))
        .toEqual([{ userKey: leaver.googleId, requestBody: { primaryEmail: `deprovisioned.${leaver.email}` } }]);
      expect(calls.find((c) => c.method === 'matters.holds.create')!.args.requestBody.accounts)
        .toEqual([{ email: `deprovisioned.${leaver.email}` }]);
      expect((await db.query('SELECT email FROM people WHERE id = $1', [leaver.id])).rows[0].email).toBe(`deprovisioned.${leaver.email}`);
    });

    it('no linked account: no call, and each step says it was not done and why', async () => {
      const leaver = await person('leaver', { google: false });
      // Someone's account has the address; it is not linked to this person.
      directory.set('800000000000000000001', { id: '800000000000000000001', primaryEmail: leaver.email, aliases: [] });
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId, config_overrides: everything() });
      expect(calls).toEqual([]);
      expect([res.status, res.body.data?.succeeded, res.body.data?.steps_failed]).toEqual([207, false, []]);
      expect(res.body.data.steps_skipped).toEqual(expect.arrayContaining([...EVERY_GOOGLE_STEP, 'delete_helios_account']));
      expect(res.body.data.errors).toEqual([notDone(NO_LINK), KEPT]);
      const log = await logOf(leaver);
      for (const step of EVERY_GOOGLE_STEP) {
        expect(log.filter((l: any) => l.action_step === step)).toEqual([
          { action_step: step, status: 'skipped', error_message: null, step_description: NO_LINK },
        ]);
      }
      expect(log.find((l: any) => l.action_step === 'm365_offboard')).toMatchObject({ status: 'skipped', step_description: expect.stringMatching(/No Microsoft 365 account/) });
      // Their Helios account does not depend on Google.
      expect(res.body.data.steps_completed).toEqual(['validate_config', 'suspend_helios_account', 'finalize']);
      expect(log.find((l: any) => l.action_step === 'delete_helios_account')).toMatchObject({ status: 'skipped', step_description: KEPT });
      expect([await statusOf(leaver), await isKept(leaver)]).toEqual(['suspended', true]);
    });

    it('no linked account: "delete now" alone is not a success, and the person is kept', async () => {
      const leaver = await person('leaver', { google: false });
      const res = await offboard(admin, { config: { person_email: leaver.email, account_action: 'keep_active', delete_account: true, delete_immediately: true } });
      expect([res.status, res.body.data?.succeeded, res.body.data?.errors]).toEqual([207, false, [notDone(NO_LINK, ['delete_account']), KEPT]]);
      expect([await statusOf(leaver), await isKept(leaver)]).toEqual(['active', true]);
    });

    it('no linked account, and nothing asked for in Google: a success', async () => {
      const leaver = await person('leaver', { google: false });
      const res = await offboard(admin, { config: { person_email: leaver.email, account_action: 'keep_active' } });
      expect([res.status, res.body.data?.succeeded, res.body.data?.errors]).toEqual([200, true, []]);
    });

    it.each(['that is not a Google id', 'of an account since deleted'])('a stored link %s is no link', async (what) => {
      const leaver = await person('leaver', { google: what !== 'that is not a Google id' });
      if (what === 'that is not a Google id') await link(leaver, 'google_workspace', manager.email);
      else await db.query(`UPDATE platform_accounts SET platform_state = 'deleted' WHERE person_id = $1`, [leaver.id]);
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId });
      expect([res.status, calls]).toEqual([207, []]);
      expect(res.body.data.errors).toEqual([expect.stringContaining(NO_LINK)]);
    });

    it('the linked account is gone at Google: nothing is changed there, and the run says so', async () => {
      const leaver = await person('leaver');
      directory.delete(leaver.googleId);
      // Made again since, with the same address: another account.
      directory.set('800000000000000000002', { id: '800000000000000000002', primaryEmail: leaver.email, aliases: [] });
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId, config_overrides: everything() });
      expect(calls.map((c) => [c.method, c.args])).toEqual([['users.get', { userKey: leaver.googleId, projection: 'basic' }]]);
      expect([res.status, res.body.data?.steps_failed]).toEqual([207, ['resolve_account']]);
      expect(res.body.data.steps_skipped).toEqual(expect.arrayContaining(EVERY_GOOGLE_STEP));
      expect(res.body.data.errors).toEqual([notDone(GONE), KEPT]);
      const log = await logOf(leaver);
      expect(log.find((l: any) => l.action_step === 'resolve_account')).toMatchObject({ status: 'failed', error_message: GONE });
      expect(log.find((l: any) => l.action_step === 'suspend_account')).toMatchObject({ status: 'skipped', step_description: GONE });
      expect(await statusOf(leaver)).toBe('suspended');
      expect(await googleStateOf(leaver)).toBe('active');
    });

    it('the linked account is gone at Google and nothing was asked for there: handled the same way', async () => {
      const leaver = await person('leaver');
      directory.delete(leaver.googleId);
      const res = await offboard(admin, { config: { person_email: leaver.email, account_action: 'keep_active' } });
      expect([res.status, res.body.data?.succeeded, res.body.data?.steps_failed, res.body.data?.errors]).toEqual([207, false, ['resolve_account'], [GONE]]);
      expect(calls.map((c) => c.method)).toEqual(['users.get']);
    });

    it('a link kept by another organization is not this person\'s link here', async () => {
      const elsewhere = randomUUID();
      await db.query('INSERT INTO organizations (id, name, domain) VALUES ($1, $2, $3)', [elsewhere, 'Elsewhere', `elsewhere-${tag}-${++made}.example`]);
      const leaver = await person('leaver', { google: false });
      directory.set(leaver.googleId, { id: leaver.googleId, primaryEmail: leaver.email, aliases: [] });
      await db.query(
        `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, 'google_workspace', $3, $4)`,
        [elsewhere, leaver.id, leaver.googleId, leaver.email]);
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId });
      expect([res.status, calls]).toEqual([207, []]);
      expect(res.body.data.errors).toEqual([expect.stringContaining(NO_LINK)]);
    });

    it('Google does not answer: nothing is done anywhere', async () => {
      const leaver = await person('leaver', { microsoft: true });
      unanswered.add(leaver.googleId);
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId, config_overrides: everything() });
      expect(calls.map((c) => c.method)).toEqual(['users.get']);
      expect(res.status).toBe(207);
      expect(res.body.data).toMatchObject({ succeeded: false, steps_completed: [], steps_failed: [], errors: [expect.stringMatching(/could not read this person's account/)] });
      expect((await logOf(leaver)).map((l: any) => [l.action_step, l.status])).toEqual([['resolve_account', 'failed']]);
      expect(await statusOf(leaver)).toBe('active');
    });

    it('a run that will not start asks Google nothing', async () => {
      const leaver = await person('leaver');
      const report = await person('report');
      await db.query('UPDATE people SET reports_to_id = $2 WHERE id = $1', [report.id, leaver.id]);
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId });
      expect([res.status, res.body.data?.steps_failed, calls]).toEqual([207, ['validate_config'], []]);
    });
  });

  describe('the Workspace admin Helios connects with', () => {
    let connected: Person;
    beforeAll(async () => {
      connected = await person('connected', { google: false });
      connected.googleId = '900000000000000000001';
      await link(connected, 'google_workspace', connected.googleId);
      await addAlias(connected, `desk@${domain}`);
    });
    const NAMES: Array<[string, () => object]> = [
      ['person id', () => ({ person_id: connected.id, template_id: templateId })],
      ['Google id', () => ({ config: { person_email: connected.googleId } })],
      ['address', () => ({ config: { person_email: workspaceAdmin } })],
      ['address in capitals', () => ({ config: { person_email: workspaceAdmin.toUpperCase() } })],
      ['alias', () => ({ config: { person_email: `desk@${domain}` } })],
    ];
    const expectRefused = async (body: object, message: RegExp) => {
      const res = await offboard(admin, body);
      expect(res.status).toBe(207);
      expect(res.body.data).toMatchObject({ succeeded: false, steps_completed: [], errors: [expect.stringMatching(message)] });
      expect(changing()).toEqual([]);
      const log = await logOf(connected);
      expect(log[log.length - 1]).toMatchObject({ action_step: 'admin_protection_guard', status: 'failed' });
      expect(await statusOf(connected)).toBe('active');
    };
    it.each(NAMES)('named by %s: refused, nothing is changed', async (_how, body) => {
      await expectRefused(body(), /Google Workspace admin Helios uses/);
    });
    it('stored as an alias of its account: recognised', async () => {
      await db.query('UPDATE gw_credentials SET admin_email = $2 WHERE organization_id = $1', [org, `it-desk@${domain}`]);
      try {
        await expectRefused({ person_id: connected.id, template_id: templateId }, /Google Workspace admin Helios uses/);
      } finally {
        await db.query('UPDATE gw_credentials SET admin_email = $2 WHERE organization_id = $1', [org, workspaceAdmin]);
      }
    });
    it('Google does not answer for it: an ordinary person\'s offboarding is refused too', async () => {
      const leaver = await person('leaver');
      unanswered.add(workspaceAdmin);
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId });
      expect([res.status, res.body.data?.errors]).toEqual([207, [expect.stringMatching(/could not verify/)]]);
      expect(changing()).toEqual([]);
      expect(await statusOf(leaver)).toBe('active');
    });
  });

  describe('Microsoft 365', () => {
    const graphCalls = () => calls.filter((c) => c.vendor === 'microsoft').map((c) => [c.method, c.args.id]);

    it('acts on the linked account by its id', async () => {
      const leaver = await person('leaver', { google: false, microsoft: true });
      const other = await person('other', { google: false, microsoft: true });
      await db.query('UPDATE platform_accounts SET email = $2 WHERE person_id = $1', [other.id, leaver.email]);
      const res = await offboard(admin, { config: { person_email: leaver.email, person_id: leaver.id, license_action: 'remove_immediately' } });
      expect([res.status, res.body.data?.steps_failed, res.body.data?.errors]).toEqual([200, [], []]);
      expect(graphCalls()).toEqual([
        ['readAccount', leaver.microsoftId], ['disableUser', leaver.microsoftId],
        ['getUserLicenses', leaver.microsoftId], ['removeLicense', leaver.microsoftId],
      ]);
      expect(calls.filter((c) => c.vendor === 'google')).toEqual([]);
      expect(await statusOf(leaver)).toBe('suspended');
    });

    it('the only linked account: the steps asked for in Google are named as not done', async () => {
      const leaver = await person('leaver', { google: false, microsoft: true });
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId });
      expect(graphCalls()).toContainEqual(['disableUser', leaver.microsoftId]);
      // Suspending is done by m365_offboard, so it is not among them.
      expect([res.status, res.body.data?.succeeded, res.body.data?.errors]).toEqual([207, false,
        [notDone(NO_LINK, ['remove_from_groups', 'revoke_oauth_tokens', 'sign_out_devices', 'reset_password'])]]);
    });

    it('the only linked account, "delete now": deleted at Microsoft and in Helios', async () => {
      const leaver = await person('leaver', { google: false, microsoft: true });
      const res = await offboard(admin, { config: { person_email: leaver.email, delete_account: true, delete_immediately: true } });
      expect(graphCalls()).toContainEqual(['deleteUser', leaver.microsoftId]);
      expect([res.status, res.body.data?.succeeded, res.body.data?.errors]).toEqual([200, true, []]);
      expect(await isKept(leaver)).toBe(false);
    });

    it('Helios has no working connection to Microsoft: skipped with the reason, and not a success', async () => {
      microsoftConnected = false;
      const leaver = await person('leaver', { microsoft: true });
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId });
      const reason = 'This person has a linked Microsoft 365 account, but Helios has no working connection to Microsoft 365, so nothing was done in Microsoft.';
      expect(graphCalls()).toEqual([]);
      expect([res.status, res.body.data?.succeeded, res.body.data?.steps_failed, res.body.data?.errors])
        .toEqual([207, false, [], [`${reason} Not done: m365_offboard.`]]);
      expect(res.body.data.steps_completed).toContain('suspend_account');
      expect((await logOf(leaver)).filter((l: any) => l.action_step === 'm365_offboard'))
        .toEqual([{ action_step: 'm365_offboard', status: 'skipped', error_message: null, step_description: reason }]);
    });

    it('nothing asked for in Microsoft: skipped with the reason, not done, and nothing is changed there', async () => {
      const leaver = await person('leaver', { microsoft: true });
      const res = await offboard(admin, { config: { person_email: leaver.email, account_action: 'keep_active' } });
      expect([res.status, res.body.data?.errors]).toEqual([200, []]);
      expect(res.body.data.steps_completed).not.toContain('m365_offboard');
      expect(res.body.data.steps_skipped).toContain('m365_offboard');
      expect((await logOf(leaver)).filter((l: any) => l.action_step === 'm365_offboard'))
        .toEqual([{ action_step: 'm365_offboard', status: 'skipped', error_message: null, step_description: 'Nothing was asked for on the Microsoft 365 account.' }]);
      expect(changing()).toEqual([]);
    });

    it('no working connection, and nothing asked for in Microsoft: skipped with the reason, a success', async () => {
      microsoftConnected = false;
      const leaver = await person('leaver', { microsoft: true });
      const res = await offboard(admin, { config: { person_email: leaver.email, account_action: 'keep_active' } });
      expect([res.status, res.body.data?.errors]).toEqual([200, []]);
      expect((await logOf(leaver)).filter((l: any) => l.action_step === 'm365_offboard')).toHaveLength(1);
    });

    it('the linked account is gone at Microsoft: nothing is sent, the step fails with the reason, Google is still done', async () => {
      const leaver = await person('leaver', { microsoft: true });
      microsoft.delete(leaver.microsoftId);
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId });
      // Asked about before the step and once more at the end, where the link is recorded as deleted.
      const asked = [['readAccount', leaver.microsoftId], ['readDeletedAccount', leaver.microsoftId]];
      expect(graphCalls()).toEqual([...asked, ...asked]);
      expect([res.status, res.body.data?.steps_failed]).toEqual([207, ['m365_offboard']]);
      expect(res.body.data.errors).toEqual([expect.stringMatching(/Microsoft 365 no longer has this account, also not among the deleted ones it keeps\. Nothing was done there/)]);
      expect(res.body.data.steps_completed).toContain('suspend_account');
    });

    it('a Google account that is gone does not hold back the Microsoft one', async () => {
      const leaver = await person('leaver', { microsoft: true });
      directory.delete(leaver.googleId);
      const res = await offboard(admin, { person_id: leaver.id, template_id: templateId });
      expect(graphCalls()).toContainEqual(['disableUser', leaver.microsoftId]);
      expect([res.status, res.body.data?.steps_failed]).toEqual([207, ['resolve_account']]);
    });
  });

  describe('the settings Helios does not carry out', () => {
    const steps = async (p: Person, step: string) => (await logOf(p)).filter((l: any) => l.action_step === step);
    /** A template as an earlier build left it: written to the table, past the API. */
    async function storedTemplate(set: Record<string, unknown>): Promise<string> {
      const all: Record<string, unknown> = {
        drive_action: 'keep', email_action: 'keep', account_action: 'keep_active', calendar_decline_future_meetings: false,
        calendar_transfer_meeting_ownership: false, remove_from_all_groups: false, revoke_oauth_tokens: false,
        sign_out_all_devices: false, reset_password: false, remove_signature: false, ...set,
      };
      const names = Object.keys(all);
      const r = await db.query(
        `INSERT INTO offboarding_templates (organization_id, name, ${names.join(', ')})
         VALUES ($1, 'Stored ${++made}', ${names.map((_n, i) => `$${i + 2}`).join(', ')}) RETURNING id`, [org, ...Object.values(all)]);
      return r.rows[0].id;
    }
    const saveTemplate = (id: string, body: object) => request(app).put(`/r/offboarding-templates/${id}`).set(as(admin)).send(body);
    const NO_MAIL = 'Notifications: Helios does not send email from an offboarding yet. No email was sent; tell them yourself.';
    const ENDLESS = 'Forwarding: Helios does not stop forwarding after a number of days. No end date was set: mail is forwarded until someone turns it off or the account is deleted.';

    /** What is stored, the step, the line in the reply, and how it is cleared. */
    const SETTINGS: Array<[string, Record<string, unknown>, string, string | RegExp, Record<string, unknown>]> = [
      ['revoke app passwords', { revoke_app_passwords: true }, 'revoke_app_passwords',
        'App passwords: Revoking app passwords is not implemented yet. Helios did NOT revoke any app password; revoke them in the Google Admin console.', { revoke_app_passwords: false }],
      ['wipe mobile devices', { wipe_mobile_devices: true, wipe_requires_confirmation: true }, 'wipe_mobile_devices',
        'Mobile devices: Helios does not wipe mobile devices. NO device was wiped and no account was removed from one; do that in the Google Admin console.', { wipe_mobile_devices: false, wipe_requires_confirmation: false }],
      ['delete after a number of days', { delete_account: true, delete_after_days: 30 }, 'schedule_account_deletion',
        'Account deletion: Deleting the account after a number of days is not implemented yet. The account was NOT deleted and nothing was scheduled; delete it yourself when it is time.', { delete_account: false }],
      ['shared drives', { remove_from_shared_drives: true }, 'remove_from_shared_drives', /^Shared drives: .*was NOT removed from any shared drive/, { remove_from_shared_drives: false }],
      ['archive the Drive files', { drive_action: 'archive' }, 'transfer_drive_files', /^Drive: .*No files were copied/, { drive_action: 'keep' }],
      ['delete the Drive files', { drive_action: 'delete' }, 'transfer_drive_files', /^Drive: .*Nothing was scheduled/, { drive_action: 'keep' }],
      ['archive the mailbox', { email_action: 'archive' }, 'archive_mailbox', /^Mailbox: .*No mail was copied/, { email_action: 'keep' }],
      ['an offboarding signature', { set_offboarding_signature: true }, 'set_offboarding_signature', /^Signature: .*was not set/, { set_offboarding_signature: false }],
      ['suspend on the last day', { account_action: 'suspend_on_last_day' }, 'suspend_account', /^Account: .*The account was NOT suspended/, { account_action: 'keep_active' }],
      ['notify the manager', { notify_manager: true }, 'send_notifications', NO_MAIL, { notify_manager: false }],
      ['notify addresses', { notification_email_addresses: ['hr@acme.example'] }, 'send_notifications', NO_MAIL, { notification_email_addresses: [] }],
    ];

    it.each(SETTINGS)('%s: skipped with the reason in the reply and the log, and nothing is sent', async (_what, set, step, line) => {
      const leaver = await person('leaver');
      const res = await offboard(admin, { person_id: leaver.id, template_id: await storedTemplate(set) });
      expect([res.status, res.body.data?.succeeded, res.body.data?.steps_failed]).toEqual([200, true, []]);
      expect(res.body.data.errors).toEqual([typeof line === 'string' ? line : expect.stringMatching(line)]);
      expect(res.body.data.steps_skipped).toContain(step);
      expect(res.body.data.steps_completed).toEqual(['validate_config', 'snapshot_account', 'finalize']);
      expect(await steps(leaver, step)).toEqual([
        { action_step: step, status: 'skipped', error_message: null, step_description: res.body.data.errors[0].replace(/^[^:]+: /, '') },
      ]);
      expect(changing()).toEqual([]);
      expect(await statusOf(leaver)).toBe('active');
    });

    it.each(SETTINGS)('%s: a stored template reads and saves, clears, and cannot have it back', async (_what, set, _step, _line, cleared) => {
      const id = await storedTemplate(set);
      const read = (await request(app).get(`/r/offboarding-templates/${id}`).set(as(admin))).body.data;
      expect(read).toMatchObject(set);
      // As the editor sends it back, with another change.
      expect((await saveTemplate(id, { ...read, description: 'Changed' })).status).toBe(200);
      expect((await saveTemplate(id, cleared)).body.data).toMatchObject(cleared);
      const again = await saveTemplate(id, set);
      expect([again.status, again.body.error?.code]).toEqual([400, 'setting_not_available']);
      const made = await request(app).post('/r/offboarding-templates').set(as(admin)).send({ name: 'New', ...set });
      expect([made.status, made.body.error?.code]).toEqual([400, 'setting_not_available']);
      const leaver = await person('leaver');
      const config = await offboard(admin, { config: { person_email: leaver.email, ...set } });
      expect([config.status, config.body.error?.code]).toEqual([400, 'setting_not_available']);
      const overrides = await offboard(admin, { person_id: leaver.id, template_id: templateId, config_overrides: set });
      expect([overrides.status, overrides.body.error?.code]).toEqual([400, 'setting_not_available']);
      expect([calls, await logOf(leaver)]).toEqual([[], []]);
    });

    it('"stop forwarding after N days": forwarded, and the run says there is no end date', async () => {
      const leaver = await person('leaver');
      const id = await storedTemplate({ email_action: 'forward_manager', email_forward_duration_days: 30, email_delegate_enabled: false });
      const res = await offboard(admin, { person_id: leaver.id, template_id: id, config_overrides: { manager_email: manager.email } });
      expect([res.status, res.body.data?.errors]).toEqual([200, [ENDLESS]]);
      expect(res.body.data.steps_completed).toContain('setup_email_forwarding');
      expect(await steps(leaver, 'stop_email_forwarding')).toEqual([expect.objectContaining({ status: 'skipped' })]);
    });

    it('a new template starts with none of them', async () => {
      const res = await request(app).post('/r/offboarding-templates').set(as(admin)).send({ name: 'Fresh' });
      expect(res.status).toBe(201);
      const { notCarriedOut } = await import('../../lib/offboarding-not-carried-out.js');
      expect(notCarriedOut(res.body.data, ...Object.keys(res.body.data))).toBeNull();
      expect(res.body.data).toMatchObject({ account_action: 'suspend_immediately', revoke_app_passwords: false, wipe_mobile_devices: false, wipe_requires_confirmation: false });
      const bare = await db.query(`INSERT INTO offboarding_templates (organization_id, name) VALUES ($1, 'Bare') RETURNING *`, [org]);
      expect(notCarriedOut(bare.rows[0], ...Object.keys(bare.rows[0]))).toBeNull();
    });

    it('a stored value Helios does not know stops the run, rather than being taken for another', async () => {
      const leaver = await person('leaver');
      const made = await offboard(admin, { person_id: leaver.id, template_id: templateId, scheduled_for: new Date(Date.now() + 86_400_000).toISOString() });
      await db.query(
        `UPDATE scheduled_user_actions SET scheduled_for = now() - interval '1 minute', config_overrides = '{"account_action": "suspend_later"}' WHERE id = $1`, [made.body.data.id]);
      await processDue();
      expect(changing()).toEqual([]);
      expect((await logOf(leaver)).map((l: any) => [l.action_step, l.status, l.error_message])).toEqual([
        ['validate_config', 'failed', 'account_action must be one of suspend_immediately, suspend_on_last_day, keep_active.']]);
      expect(await statusOf(leaver)).toBe('active');
    });

    it('a stored scheduled action keeps what it has, and takes nothing new', async () => {
      const leaver = await person('leaver');
      const made = await offboard(admin, { person_id: leaver.id, template_id: templateId, scheduled_for: new Date(Date.now() + 86_400_000).toISOString() });
      const change = (config_overrides: object) => request(app).put(`/r/scheduled-actions/${made.body.data.id}`).set(as(admin)).send({ config_overrides });
      expect((await change({ wipe_mobile_devices: true })).body.error?.code).toBe('setting_not_available');
      await db.query(`UPDATE scheduled_user_actions SET config_overrides = '{"wipe_mobile_devices": true}' WHERE id = $1`, [made.body.data.id]);
      expect((await change({ wipe_mobile_devices: true, reset_password: false })).status).toBe(200);
      expect((await change({ reset_password: false })).status).toBe(200);
      expect((await change({ wipe_mobile_devices: true })).status).toBe(400);
    });

    it('settings that need another one to do anything say so', async () => {
      const leaver = await person('leaver');
      const res = await offboard(admin, { config: {
        person_email: leaver.email, account_action: 'keep_active', email_forward_address: manager.email, delegate_email: manager.email, email_auto_reply_enabled: true,
      } });
      expect([res.status, res.body.data?.errors]).toEqual([200, [
        expect.stringMatching(/^Forwarding: email_forward_address is only used/), expect.stringMatching(/^Mailbox delegation: delegate_email is only used/),
        expect.stringMatching(/^Auto-reply: It has no message/)]]);
      expect(changing()).toEqual([]);
    });

    it('meetings go only with the Drive files, to the same person; otherwise the run says they stayed', async () => {
      const leaver = await person('leaver');
      const other = await person('other');
      const meetings = async (settings: object) => {
        calls = [];
        const res = await offboard(admin, { config: { person_email: leaver.email, account_action: 'keep_active', manager_email: manager.email, calendar_transfer_meeting_ownership: true, ...settings } });
        const moved = calls.find((c) => c.method === 'transfers.insert')?.args.requestBody;
        return [moved?.newOwnerUserId, moved?.applicationDataTransfers.length, res.body.data?.errors ?? res.body.error];
      };
      expect(await meetings({ drive_action: 'transfer_manager' })).toEqual([manager.googleId, 2, []]);
      expect(await meetings({ drive_action: 'transfer_manager', calendar_transfer_to_person_id: other.id }))
        .toEqual([manager.googleId, 1, [expect.stringMatching(/^Calendar: .*someone else was chosen for the meetings\. .*NOT handed over/)]]);
      expect(await meetings({ drive_action: 'keep' })).toEqual([undefined, undefined, [expect.stringMatching(/^Calendar: .*only together with the Drive files/)]]);
      expect(await meetings({ drive_action: 'transfer_manager', calendar_transfer_to_manager: false }))
        .toEqual([manager.googleId, 1, [expect.stringMatching(/^Calendar: Nobody is chosen/)]]);

      // The same person, chosen in two ways.
      expect(await meetings({ drive_action: 'transfer_manager', calendar_transfer_to_person_id: manager.id })).toEqual([manager.googleId, 2, []]);
      expect(await meetings({ drive_action: 'transfer_user', drive_transfer_to_person_id: manager.id, manager_email: manager.email.toUpperCase() })).toEqual([manager.googleId, 2, []]);
      expect(await meetings({ drive_action: 'transfer_user', drive_transfer_to_person_id: other.id }))
        .toEqual([other.googleId, 1, [expect.stringMatching(/^Calendar: .*someone else was chosen/)]]);
      // Whoever `reports_to_id` names, the files go to `manager_email`.
      expect(await meetings({ drive_action: 'transfer_manager', reports_to_id: other.id, calendar_transfer_to_person_id: other.id }))
        .toEqual([manager.googleId, 1, [expect.stringMatching(/^Calendar: .*someone else was chosen/)]]);
      // An address Helios does not have on file for anyone is nobody in particular.
      const alias = `boss-${tag}@${domain}`;
      directory.get(manager.googleId)!.aliases.push(alias);
      expect(await meetings({ drive_action: 'transfer_manager', manager_email: alias, calendar_transfer_to_person_id: manager.id }))
        .toEqual([manager.googleId, 1, [expect.stringMatching(/^Calendar: .*could not tell whether the one chosen for the meetings is the same person\. .*NOT handed over/)]]);
    });

    it('"delete now" is asked for per run: a template with it is still a deletion for later, and is refused', async () => {
      const both = { delete_account: true, delete_immediately: true };
      const refusedBody = { code: 'setting_not_available', message: expect.stringMatching(/delet/i) };
      const made = await request(app).post('/r/offboarding-templates').set(as(admin)).send({ name: 'Delete now', ...both });
      expect([made.status, made.body.error]).toEqual([400, expect.objectContaining(refusedBody)]);
      const id = await storedTemplate({});
      const saved = await saveTemplate(id, both);
      expect([saved.status, saved.body.error]).toEqual([400, expect.objectContaining(refusedBody)]);
      expect((await db.query('SELECT delete_account FROM offboarding_templates WHERE id = $1', [id])).rows).toEqual([{ delete_account: false }]);
    });

    it('the timeline of a template: a run does none of it; an approved request makes tasks of it', async () => {
      const leaver = await person('leaver');
      const id = await storedTemplate({ timeline: JSON.stringify([{ id: 'e1', trigger: 'on_approval', offset: 0, actions: [
        { id: 'a1', type: 'task', title: 'Collect the laptop', assignee: 'it' }, { id: 'a2', type: 'system', action: 'remove_from_groups' }] }]) });
      const tasks = async () => (await db.query('SELECT title, status FROM lifecycle_tasks WHERE organization_id = $1 ORDER BY sequence_order', [org])).rows;
      const res = await offboard(admin, { person_id: leaver.id, template_id: id });
      expect([res.status, res.body.data?.errors, await tasks(), changing()]).toEqual([200, [], [], []]);
      const asked = await request(app).post('/r/requests').set(as(admin)).send({
        request_type: 'offboard', email: leaver.email, first_name: 'leaver', last_name: 'Test', user_id: leaver.id, end_date: '2030-01-31', template_id: id });
      expect(asked.status).toBe(201);
      expect((await request(app).post(`/r/requests/${asked.body.data.id}/approve`).set(as(admin)).send({})).status).toBe(200);
      expect([await tasks(), changing()]).toEqual([[{ title: 'Collect the laptop', status: 'pending' }, { title: 'Remove user from groups', status: 'pending' }], []]);
    });

    it.each([
      ['Drive files', { drive_action: 'transfer_user' }, /transfer the Drive files to a specific person, but nobody is chosen/],
      ['mail', { email_action: 'forward_user' }, /forward the mail to a specific person, but nobody is chosen/],
    ])('%s to a person nobody chose: the run stops before its first step', async (_what, set, message) => {
      const leaver = await person('leaver');
      const res = await offboard(admin, { person_id: leaver.id, template_id: await storedTemplate(set), config_overrides: { manager_email: manager.email } });
      expect([res.status, res.body.data?.succeeded, res.body.data?.steps_completed, res.body.data?.errors, calls]).toEqual([207, false, [], [expect.stringMatching(message)], []]);
      expect((await logOf(leaver)).map((l: any) => [l.action_step, l.status])).toEqual([['validate_config', 'failed']]);
      expect(await statusOf(leaver)).toBe('active');
    });
  });

  describe('a step that was only partly done', () => {
    const only = { account_action: 'keep_active' };
    const run = (p: Person, config: object) => offboard(admin, { config: { person_email: p.email, ...only, ...config } });

    it('an app whose access could not be revoked: failed, and named', async () => {
      const list = google['tokens.list'];
      google['tokens.list'] = () => ({ items: [{ clientId: 'client-1', displayText: 'Notes app' }, { clientId: 'client-2', displayText: 'Sales app' }] });
      try {
        failing.set('tokens.delete', { code: 503, only: (a) => a.clientId === 'client-2' });
        const res = await run(await person('leaver'), { revoke_oauth_tokens: true });
        expect([res.status, res.body.data?.steps_failed, res.body.data?.errors])
          .toEqual([207, ['revoke_oauth_tokens'], [expect.stringContaining('Revoked 1 of 2 apps; still connected: Sales app')]]);
        expect(calls.filter((c) => c.method === 'tokens.delete')).toHaveLength(2);
        // Gone since it was listed: that is what was asked for.
        failing.set('tokens.delete', { code: 404 });
        expect((await run(await person('leaver'), { revoke_oauth_tokens: true })).body.data).toMatchObject({ succeeded: true, errors: [] });
      } finally {
        google['tokens.list'] = list;
      }
    });

    it('a meeting that could not be cancelled: failed, with the count', async () => {
      const list = google['events.list'];
      google['events.list'] = () => ({ items: [{ id: 'e1', organizer: { self: true } }, { id: 'e2', organizer: { self: true } }] });
      try {
        failing.set('events.delete', { code: 503, only: (a) => a.eventId === 'e1' });
        const res = await run(await person('leaver'), { cancel_future_events: true });
        expect([res.status, res.body.data?.steps_failed, res.body.data?.errors])
          .toEqual([207, ['cancel_future_events'], [expect.stringContaining('Cancelled 1 and declined 0 events; 1 could not be changed')]]);
      } finally {
        google['events.list'] = list;
      }
    });

    it('a meeting sweep that ran out of time: failed, with what was done and what is left', async () => {
      const inTime = outOfTime();
      try {
        const res = await run(await person('leaver'), { cancel_future_events: true });
        expect([res.status, res.body.data?.steps_failed, res.body.data?.errors])
          .toEqual([207, ['cancel_future_events'], ['Failed to cancel future calendar events: Cancelled 0 and declined 0 events, then ran out of time with at least 2 left']]);
        expect(calls.filter((c) => c.method === 'events.delete')).toEqual([]);
      } finally {
        inTime();
      }
    });

    const LICENCES = 'licenseAssignments.listForProduct';
    const NO_LICENCES = 'Licences were not recorded, because Helios does not have the Licences permission in Google. A restore from this snapshot would not put them back.';
    const snapshotsOf = async (p: Person) =>
      (await db.query('SELECT snapshot FROM user_google_snapshots WHERE organization_id = $1 AND user_id = $2', [org, p.id])).rows
        // The stand-in has no signature to read, which a restore does not put back.
        .map(({ snapshot }: any) => ({ ...snapshot, partial: snapshot.partial.filter((part: string) => part !== 'signature') }));
    const snapshotRow = async (p: Person) => (await logOf(p)).filter((row: any) => row.action_step === 'snapshot_account');

    it.each([
      ['the token exchange', notAuthorised()],
      ['the call', refusal(403, 'insufficientPermissions', 'Request had insufficient authentication scopes.')],
    ])('no Licences permission (%s says so): the snapshot is done, with a note that it has no licences', async (_where, error) => {
      failing.set(LICENCES, { code: 0, error });
      const leaver = await person('leaver');
      const res = await run(leaver, { reset_password: true });
      expect([res.status, res.body.data?.succeeded, res.body.data?.steps_failed, res.body.data?.errors])
        .toEqual([200, true, [], [`Snapshot: ${NO_LICENCES}`]]);
      expect(res.body.data.steps_completed).toEqual(expect.arrayContaining(['snapshot_account', 'reset_password']));
      expect(await snapshotRow(leaver)).toEqual([expect.objectContaining({ status: 'success', step_description: NO_LICENCES, error_message: null })]);
      expect(await snapshotsOf(leaver)).toEqual([expect.objectContaining({ licenses: [], partial: ['licenses'], groups: [expect.objectContaining({ id: 'group-1' })] })]);
    });

    it.each([
      ['the administrator may not read licences', refusal(403, 'forbidden', 'Not Authorized to access this resource/api'), 'Google refused it for the connected administrator account'],
      ['the API is off', refusal(403, 'accessNotConfigured', 'Enterprise License Manager API has not been used in project 1'), 'the Enterprise License Manager API is turned off in your Google Cloud project'],
      ['too many requests', refusal(429, 'rateLimitExceeded', 'Rate Limit Exceeded'), 'Google is limiting requests at the moment'],
      ['an error', refusal(503, 'backendError', 'Backend Error'), 'Google could not give it'],
      ['no answer in time', Object.assign(new Error('network timeout'), { code: 'ETIMEDOUT' }), 'Google could not give it'],
      ['the key is not accepted', Object.assign(new Error('invalid_grant: Invalid JWT Signature.'), { code: 400, response: { status: 400, data: { error: 'invalid_grant' } } }), 'Google could not give it'],
      ['a 403 without a reason', undefined, 'Google refused it for the connected administrator account'],
    ])('a licence list that could not be read (%s): the snapshot is kept and the step has failed', async (_why, error, reason) => {
      failing.set(LICENCES, { code: 403, error });
      const leaver = await person('leaver');
      const res = await run(leaver, { reset_password: true });
      const message = `The snapshot was taken without the licence list (${reason}). A restore from it would not put it back.`;
      expect([res.status, res.body.data?.steps_failed, res.body.data?.errors])
        .toEqual([207, ['snapshot_account'], [`Snapshot not complete: ${message}`]]);
      expect(res.body.data.steps_completed).toContain('reset_password');
      expect(await snapshotRow(leaver)).toEqual([expect.objectContaining({ status: 'failed', error_message: message })]);
      expect(await snapshotsOf(leaver)).toEqual([expect.objectContaining({ licenses: [], partial: ['licenses'] })]);
    });

    it('the licences of one product could not be read: the ones read are kept and the step has failed', async () => {
      const list = google[LICENCES];
      const leaver = await person('leaver');
      google[LICENCES] = ({ productId }) => (productId === 'Google-Apps' ? { items: [{ productId, skuId: '1010020025', userId: leaver.email }] } : {});
      failing.set(LICENCES, { code: 503, only: (a) => a.productId === 'Google-Vault' });
      try {
        const res = await run(leaver, {});
        expect([res.status, res.body.data?.steps_failed, res.body.data?.errors])
          .toEqual([207, ['snapshot_account'], ['Snapshot not complete: The snapshot was taken without the licences of Google Vault (Google did not list them). A restore from it would not put them back.']]);
        expect(await snapshotsOf(leaver)).toEqual([expect.objectContaining({ licenses: [expect.objectContaining({ sku_id: '1010020025' })], partial: ['licenses'] })]);
      } finally {
        google[LICENCES] = list;
      }
    });

    it('the group memberships are not optional: unread, for any reason, the step has failed', async () => {
      failing.set('groups.list', { code: 0, error: notAuthorised() });
      failing.set(LICENCES, { code: 0, error: notAuthorised() });
      const leaver = await person('leaver');
      const res = await run(leaver, {});
      expect([res.status, res.body.data?.steps_failed, res.body.data?.errors]).toEqual([207, ['snapshot_account'], [
        'Snapshot not complete: The snapshot was taken without the group memberships (Google could not give them). A restore from it would not put them back.',
        `Snapshot: ${NO_LICENCES}`,
      ]]);
      expect(await snapshotsOf(leaver)).toEqual([expect.objectContaining({ partial: ['groups', 'licenses'] })]);
    });

    // The first call of each step that needs a permission an admin can leave out.
    it.each([
      ['transfers.insert', 'transfer_drive_files', () => ({ drive_action: 'transfer_manager' })],
      ['users.settings.forwardingAddresses.create', 'setup_email_forwarding', () => ({ email_action: 'forward_manager', email_delegate_enabled: false })],
      ['users.settings.delegates.create', 'setup_mailbox_delegation', () => ({ email_action: 'forward_manager' })],
      ['users.settings.sendAs.update', 'remove_signature', () => ({ remove_signature: true })],
      ['users.settings.updateVacation', 'set_auto_reply', () => ({ email_action: 'auto_reply', email_auto_reply_message: 'Gone' })],
      ['events.list', 'cancel_future_events', () => ({ cancel_future_events: true })],
      ['tokens.list', 'revoke_oauth_tokens', () => ({ revoke_oauth_tokens: true })],
      ['users.signOut', 'sign_out_devices', () => ({ sign_out_all_devices: true })],
      ['matters.create', 'preserve_vault', () => ({ preserve_with_vault: true })],
    ])('a step that was asked for and lacks its permission (%s) has failed: %s', async (method, step, config) => {
      failing.set(method, { code: 0, error: notAuthorised() });
      const leaver = await person('leaver');
      const res = await run(leaver, { manager_email: manager.email, ...config() });
      expect([res.status, res.body.data?.steps_failed]).toEqual([207, [step]]);
      expect(res.body.data.steps_completed).not.toContain(step);
      expect(res.body.data.errors).toEqual([expect.stringMatching(/^Failed to .*(unauthorized_client|Gmail did not accept the signature)/)]);
      expect((await logOf(leaver)).filter((row: any) => row.action_step === step)).toEqual([expect.objectContaining({ status: 'failed' })]);
    });
  });

  describe('an offboarding set for later', () => {
    // What an earlier test left to be tried again is not this one's.
    beforeEach(() => db.query(`UPDATE scheduled_user_actions SET status = 'cancelled' WHERE status = 'pending' AND organization_id = $1`, [org]));
    const later = () => new Date(Date.now() + 86_400_000).toISOString();
    const stored = async () =>
      (await db.query('SELECT count(*)::int AS n FROM scheduled_user_actions WHERE organization_id = $1', [org])).rows[0].n;
    const action = async (id: string) =>
      (await db.query('SELECT status, error_message, retry_count, next_retry_at FROM scheduled_user_actions WHERE id = $1', [id])).rows[0];
    const makeDue = (id: string) =>
      db.query(`UPDATE scheduled_user_actions SET scheduled_for = now() - interval '1 minute' WHERE id = $1`, [id]);

    async function scheduledBy(role: string, target: Person): Promise<{ who: Person; id: string }> {
      const { setBuiltInRole } = await import('../../lib/role-store.js');
      const who = await person('scheduler');
      await setBuiltInRole(who.id, 'admin', owner.id);
      const res = await offboard(who, { person_id: target.id, template_id: templateId, scheduled_for: later() });
      expect(res.status).toBe(201);
      if (role !== 'admin') await setBuiltInRole(who.id, role as any, owner.id);
      await makeDue(res.body.data.id);
      return { who, id: res.body.data.id };
    }

    it('is a template\'s: a raw config with a date is a 400, nothing is stored or called', async () => {
      const leaver = await person('leaver');
      const before = await stored();
      const res = await offboard(admin, { config: { person_email: leaver.email }, scheduled_for: later() });
      expect([res.status, res.body.error?.code, res.body.error?.message])
        .toEqual([400, 'invalid_request', expect.stringMatching(/cannot be scheduled/)]);
      expect([calls, await stored(), await statusOf(leaver)]).toEqual([[], before, 'active']);
    });

    it.each(['member', 'reader', 'technician'])('its scheduler is a %s by then: fails once with the reason, no vendor call', async (role) => {
      const leaver = await person('leaver');
      const { id } = await scheduledBy(role, leaver);
      await db.query(`UPDATE scheduled_user_actions SET is_recurring = true, recurrence_interval = 'daily' WHERE id = $1`, [id]);
      await processDue();
      await processDue();
      expect(calls).toEqual([]);
      const row = await action(id);
      expect(row).toEqual({
        status: 'failed', retry_count: 0, next_retry_at: null,
        error_message: 'The person who scheduled this no longer holds people:offboard. Nothing was done.',
      });
      expect((await logOf(leaver)).map((l: any) => [l.action_step, l.status, l.error_message])).toEqual([['validate_config', 'failed', row.error_message]]);
      expect(await statusOf(leaver)).toBe('active');
    });

    it('each kind of action asks for the permissions of the route that does the same at once', async () => {
      const { ACTION_PERMISSIONS, missingActionPermission } = await import('../../lib/offboarding-target.js');
      const { setBuiltInRole } = await import('../../lib/role-store.js');
      expect(ACTION_PERMISSIONS).toEqual({
        onboard: ['lifecycle:write', 'people:write', 'passwords:write'], offboard: ['people:offboard'],
        suspend: ['accounts:write'], unsuspend: ['accounts:write'], delete: ['people:delete'], restore: ['people:delete'], manual: ['admin:full'],
      });
      const who = await person('holder');
      const answers = async (role: string) => {
        await setBuiltInRole(who.id, role as any, owner.id);
        const rows = await Promise.all(Object.keys(ACTION_PERMISSIONS).map(async (type) => [type, await missingActionPermission(who.id, type as any)]));
        return Object.fromEntries(rows);
      };
      const none = { onboard: 'lifecycle:write', offboard: 'people:offboard', suspend: 'accounts:write', unsuspend: 'accounts:write', delete: 'people:delete', restore: 'people:delete', manual: 'admin:full' };
      expect(await answers('member')).toEqual(none);
      expect(Object.values(await answers('admin')).filter((missing) => missing !== null)).toEqual([]);
    });

    it('its scheduler still holds the permission: runs on the linked account', async () => {
      const leaver = await person('leaver');
      const { id } = await scheduledBy('admin', leaver);
      await processDue();
      expect((await action(id)).status).toBe('completed');
      expect(calls.filter((c) => c.method === 'users.update').every((c) => c.args.userKey === leaver.googleId)).toBe(true);
      expect(await statusOf(leaver)).toBe('suspended');
    });

    it.each(['no linked account', 'a linked account that is gone'])('its person has %s: fails with what was not done, and is not repeated', async (what) => {
      const leaver = await person('leaver', { google: what !== 'no linked account' });
      directory.delete(leaver.googleId);
      const { id } = await scheduledBy('admin', leaver);
      await processDue();
      const row = await action(id);
      expect(row).toMatchObject({ status: 'failed', retry_count: 0, next_retry_at: null, error_message: expect.stringMatching(/Not done: .*suspend_account/) });
    });

    it('its person\'s account is gone and nothing was asked for in Google: not repeated either', async () => {
      const leaver = await person('leaver');
      const { id } = await scheduledBy('admin', leaver);
      directory.delete(leaver.googleId);
      await db.query(
        `UPDATE scheduled_user_actions SET config_overrides = $2 WHERE id = $1`,
        [id, JSON.stringify({ account_action: 'keep_active', remove_from_all_groups: false, revoke_oauth_tokens: false, sign_out_all_devices: false, reset_password: false })]);
      await processDue();
      expect(await action(id)).toMatchObject({ status: 'failed', retry_count: 0, next_retry_at: null, error_message: GONE });
    });

    it('a missing account and a step that failed at the other provider: tried again', async () => {
      const leaver = await person('leaver', { microsoft: true });
      directory.delete(leaver.googleId);
      microsoftSilent = true;
      const { id } = await scheduledBy('admin', leaver);
      await processDue();
      microsoftSilent = false;
      expect(await action(id)).toMatchObject({ status: 'pending', retry_count: 1, next_retry_at: expect.any(Date) });
    });

    it('without the Licences permission it is done, not failed', async () => {
      failing.set('licenseAssignments.listForProduct', { code: 0, error: notAuthorised() });
      const leaver = await person('leaver');
      const { id } = await scheduledBy('admin', leaver);
      await processDue();
      expect(await action(id)).toMatchObject({ status: 'completed', next_retry_at: null });
      expect(await statusOf(leaver)).toBe('suspended');
    });

    it('only the snapshot is not complete: not repeated, for a second one would read a changed account', async () => {
      failing.set('licenseAssignments.listForProduct', { code: 403 });
      const leaver = await person('leaver');
      const { id } = await scheduledBy('admin', leaver);
      await processDue();
      expect(await action(id)).toMatchObject({ status: 'failed', retry_count: 0, next_retry_at: null, error_message: expect.stringMatching(/^Snapshot not complete/) });
      expect(await statusOf(leaver)).toBe('suspended');
    });

    /** Runs it until it is no longer due, and counts what was done each time. */
    async function runs(id: string, leaver: Person) {
      calls = [];
      for (let pass = 0; pass < 8 && (await action(id)).status === 'pending'; pass++) {
        await makeDue(id);
        await processDue();
      }
      const { status, error_message } = await action(id);
      return {
        status, error_message,
        runs: (await logOf(leaver)).filter((l: any) => l.action_step === 'finalize').length,
        snapshots: (await db.query('SELECT 1 FROM user_google_snapshots WHERE organization_id = $1 AND user_id = $2', [org, leaver.id])).rows.length,
        resets: calls.filter((c) => c.method === 'users.update' && c.args.requestBody.password).length,
        sign_outs: calls.filter((c) => c.method === 'users.signOut').length,
      };
    }
    const settle = (id: string, overrides: object) =>
      db.query('UPDATE scheduled_user_actions SET config_overrides = $2 WHERE id = $1', [id, JSON.stringify(overrides)]);
    /** What was only partly done, and how it comes about. */
    const PARTLY: Array<[string, RegExp, () => () => void]> = [
      ['an app whose access could not be revoked', /Revoked 0 of 1 apps; still connected/, () => {
        failing.set('tokens.delete', { code: 503 });
        return () => undefined;
      }],
      ['a meeting that could not be changed', /Cancelled 1 and declined 0 events; 1 could not be changed/, () => {
        const list = google['events.list'];
        google['events.list'] = () => ({ items: [{ id: 'e1', organizer: { self: true } }, { id: 'e2', organizer: { self: true } }] });
        failing.set('events.delete', { code: 503, only: (a) => a.eventId === 'e1' });
        return () => { google['events.list'] = list; };
      }],
      ['a meeting sweep that ran out of time', /then ran out of time with at least 2 left/, outOfTime],
      ['a snapshot without the licences', /^Snapshot not complete/, () => {
        failing.set('licenseAssignments.listForProduct', { code: 503 });
        return () => undefined;
      }],
    ];

    it.each(PARTLY)('only partly done (%s): it says so, and nothing is done a second time', async (_what, message, cause) => {
      const leaver = await person('leaver');
      const { id } = await scheduledBy('admin', leaver);
      await settle(id, { cancel_future_events: true });
      const undo = cause();
      try {
        expect(await runs(id, leaver)).toEqual({ status: 'failed', error_message: expect.stringMatching(message), runs: 1, snapshots: 1, resets: 1, sign_outs: 1 });
      } finally {
        undo();
      }
      expect(await statusOf(leaver)).toBe('suspended');
    });

    it.each(PARTLY)('partly done (%s), and another step failed outright: tried again', async (_what, message, cause) => {
      const leaver = await person('leaver');
      const { id } = await scheduledBy('admin', leaver);
      await settle(id, { cancel_future_events: true });
      const undo = cause();
      failing.set('users.signOut', { code: 503 });
      try {
        await processDue();
      } finally {
        undo();
      }
      expect(await action(id)).toMatchObject({ status: 'pending', retry_count: 1, next_retry_at: expect.any(Date) });
      expect((await logOf(leaver)).some((l: any) => message.test(l.error_message ?? '') || /^The snapshot was taken without/.test(l.error_message ?? ''))).toBe(true);
    });

    it.each(['tokens.list', 'events.list'])('a list that could not be read at all (%s) is a step that failed outright: tried again', async (method) => {
      failing.set(method, { code: 503 });
      const leaver = await person('leaver');
      const { id } = await scheduledBy('admin', leaver);
      await settle(id, { cancel_future_events: true });
      await processDue();
      expect(await action(id)).toMatchObject({ status: 'pending', retry_count: 1 });
    });

    it('an offboarding policy that cannot be used stops it once', async () => {
      const leaver = await person('leaver');
      const { id } = await scheduledBy('admin', leaver);
      await db.query(
        `INSERT INTO organization_settings (organization_id, key, value) VALUES ($1, 'offboarding.policy', $2)`, [org, JSON.stringify({ deleteAfterDays: 30 })]);
      try {
        await processDue();
      } finally {
        await db.query(`DELETE FROM organization_settings WHERE organization_id = $1 AND key = 'offboarding.policy'`, [org]);
      }
      expect(await action(id)).toMatchObject({ status: 'failed', retry_count: 0, next_retry_at: null });
      expect([changing(), await statusOf(leaver)]).toEqual([[], 'active']);
    });

    it('a scheduled onboarding with nobody on record who scheduled it: refused, nothing is made', async () => {
      const email = `starter-${++made}@${domain}`;
      const res = await request(app).post('/r/onboard').set(as(admin)).send({ email, first_name: 'New', last_name: 'Starter', scheduled_for: later() });
      expect(res.status).toBe(201);
      await db.query('UPDATE scheduled_user_actions SET created_by = NULL WHERE id = $1', [res.body.data.id]);
      await makeDue(res.body.data.id);
      await processDue();
      expect(await action(res.body.data.id)).toMatchObject({ status: 'failed', retry_count: 0, next_retry_at: null, error_message: expect.stringMatching(/^Nobody scheduled this action/) });
      expect([calls, (await db.query('SELECT 1 FROM people WHERE email = $1', [email])).rows]).toEqual([[], []]);
    });

    it.each(['a member', 'suspended'])('a scheduled onboarding asks for its permissions too: its scheduler is %s by then', async (now) => {
      const { suspendAccount } = await import('../../lib/accounts.js');
      const { setBuiltInRole } = await import('../../lib/role-store.js');
      const { who } = await scheduledBy('admin', await person('leaver'));
      await processDue();
      calls = [];
      const email = `starter-${++made}@${domain}`;
      const res = await request(app).post('/r/onboard').set(as(who)).send({ email, first_name: 'New', last_name: 'Starter', scheduled_for: later() });
      expect(res.status).toBe(201);
      if (now === 'suspended') await suspendAccount(who.id, owner.id, 'left');
      else await setBuiltInRole(who.id, 'member', owner.id);
      await makeDue(res.body.data.id);
      await processDue();
      expect(calls).toEqual([]);
      expect(await action(res.body.data.id)).toMatchObject({ status: 'failed', error_message: expect.stringMatching(/no longer holds lifecycle:write/) });
      expect((await db.query('SELECT 1 FROM people WHERE email = $1', [email])).rows).toEqual([]);
    });
  });
});
