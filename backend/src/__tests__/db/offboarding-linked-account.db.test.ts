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
  'transfers.get': () => ({ overallTransferStatusCode: 'completed', applicationDataTransfers: [] }),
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
const graph = (method: string, answer: (id: string) => unknown = () => undefined) => async (id: string) => {
  calls.push({ vendor: 'microsoft', method, args: { id } });
  return answer(id);
};
jest.unstable_mockModule('../../services/microsoft-graph.service.js', () => ({
  microsoftGraphService: {
    initialize: async () => microsoftConnected,
    getUser: graph('getUser', (id) => (microsoft.has(id) ? { id } : null)),
    disableUser: graph('disableUser'),
    getUserLicenses: graph('getUserLicenses', () => [{ skuId: 'sku-1' }]),
    removeLicense: graph('removeLicense'),
    deleteUser: graph('deleteUser'),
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

  const READS = new Set(['users.get', 'getUser', 'groups.list', 'tokens.list', 'events.list', 'transfers.get', 'domains.list']);
  const changing = () => calls.filter((c) => !READS.has(c.method));
  /** The calls and the text of everything they carried. */
  const sent = () => JSON.stringify(calls);

  /** Every Google step a run can ask for, except the address release. */
  const EVERYTHING = {
    drive_action: 'transfer_manager', email_action: 'forward_manager', email_delegate_enabled: true,
    email_auto_reply_enabled: true, email_auto_reply_message: 'Gone', remove_signature: true, cancel_future_events: true,
    remove_from_all_groups: true, offboarded_group_email: `offboarded@${domain}`, revoke_oauth_tokens: true,
    sign_out_all_devices: true, reset_password: true, org_unit_path: '/Offboarded', preserve_with_vault: true,
    account_action: 'suspend_immediately', delete_account: true, delete_immediately: true, license_action: 'remove_immediately',
  };
  const EVERY_GOOGLE_STEP = [
    'snapshot_account', 'transfer_drive_files', 'setup_email_forwarding', 'setup_mailbox_delegation', 'remove_signature',
    'set_auto_reply', 'cancel_future_events', 'remove_from_groups', 'add_to_offboarded_group', 'revoke_oauth_tokens',
    'sign_out_devices', 'reset_password', 'move_to_org_unit', 'suspend_account', 'preserve_vault', 'delete_account',
  ];
  const NO_LINK = 'No Google Workspace account is linked to this person in Helios, so nothing was done in Google. Run a sync and try again if they have one.';
  const GONE = 'The Google Workspace account Helios has on record for this person no longer exists in Google, so nothing was done in Google. Run a sync.';
  /** The line of the reply that names each step asked for and not done. */
  const notDone = (reason: string, steps = EVERY_GOOGLE_STEP.filter((s) => s !== 'snapshot_account')) => `${reason} Not done: ${steps.join(', ')}.`;
  const KEPT = expect.stringMatching(/^The person was not deleted in Helios/);
  const isKept = async (p: Person) => (await db.query('SELECT deleted_at FROM people WHERE id = $1', [p.id])).rows[0]?.deleted_at === null;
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

  beforeEach(() => { calls = []; unanswered.clear(); microsoftConnected = true; });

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
      expect(calls.filter((c) => c.method === 'matters.holds.create').map((c) => c.args.requestBody.accounts))
        .toEqual([[{ email: leaver.email }], [{ email: leaver.email }]]);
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
      expect(res.body.data.steps_completed).toEqual(['validate_config', 'suspend_helios_account', 'send_notifications', 'finalize']);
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
        ['getUser', leaver.microsoftId], ['disableUser', leaver.microsoftId],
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

    it('the only linked account, "delete now": deleted at Microsoft, and the reply says the person is kept in Helios', async () => {
      const leaver = await person('leaver', { google: false, microsoft: true });
      const res = await offboard(admin, { config: { person_email: leaver.email, delete_account: true, delete_immediately: true } });
      expect(graphCalls()).toContainEqual(['deleteUser', leaver.microsoftId]);
      expect([res.status, res.body.data?.succeeded, res.body.data?.errors]).toEqual([207, false, [KEPT]]);
      expect(await isKept(leaver)).toBe(true);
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
      expect(graphCalls()).toEqual([['getUser', leaver.microsoftId]]);
      expect([res.status, res.body.data?.steps_failed]).toEqual([207, ['m365_offboard']]);
      expect(res.body.data.errors).toEqual([expect.stringMatching(/no longer exists in Microsoft/)]);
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

  describe('an offboarding set for later', () => {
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
