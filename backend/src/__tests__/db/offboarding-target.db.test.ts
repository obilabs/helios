/**
 * An offboarding acts on one person, whichever field names them: through the
 * real routes, the real scheduler and a real database (CI "Seed Schema
 * Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * The sign-in cookie and Google are stood in for. The Google stand-in keeps
 * every call and the mailbox it was made as, so a test can say how many calls
 * a request made and which people they named.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const otherOrg = randomUUID();
const tag = org.slice(0, 8);
const domain = `offboard-${tag}.example`;
const workspaceAdmin = `workspace-admin@${domain}`;

/** Every Google call, in order: the method, what it was given, and as whom. */
let calls: Array<{ method: string; args: unknown; subject?: string }> = [];

/** The Google accounts there are: id -> primary address. */
const googleAccounts = new Map<string, string>();

/** A client whose every method records the call; only `users.get` answers with something in it. */
function recorder(subject: string | undefined, path: string[] = []): any {
  return new Proxy((): undefined => undefined, {
    get: (_t, key): any => (typeof key === 'symbol' || key === 'then' ? undefined : recorder(subject, [...path, key])),
    apply: (_t, _self, args) => {
      calls.push({ method: path.join('.'), args: args[0], ...(subject ? { subject } : {}) });
      const key = path.join('.') === 'users.get' ? args[0].userKey : null;
      const found = [...googleAccounts].find(([id, primaryEmail]) => key === id || key === primaryEmail);
      return Promise.resolve({ data: found ? { id: found[0], primaryEmail: found[1] } : {} });
    },
  });
}
const client = (options: any) => recorder(options?.auth?.subject);

jest.unstable_mockModule('googleapis', () => ({
  google: new Proxy({}, { get: () => client }),
}));
jest.unstable_mockModule('google-auth-library', () => ({
  JWT: class { subject?: string; constructor(o: any) { this.subject = o?.subject; } async authorize() { return {}; } },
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

run('The person an offboarding acts on (real database)', () => {
  interface Person { id: string; email: string; googleId: string }
  let owner: Person;
  let secondOwner: Person;
  let admin: Person;
  let emergency: Person;
  let outsider: Person;
  let templateId: string;
  let app: Express;
  let processDue: () => Promise<unknown>;
  let made = 0;

  async function person(name: string, organizationId = org): Promise<Person> {
    const id = randomUUID();
    const email = `${name}-${++made}@${domain}`;
    const googleId = `1${String(Date.now()).slice(-9)}${String(made).padStart(11, '0')}`;
    googleAccounts.set(googleId, email);
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, organizationId, name, email],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId, email, status: 'active' });
    await db.query(
      `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email)
       VALUES ($1, $2, 'google_workspace', $3, $4)`,
      [organizationId, id, googleId, email],
    );
    return { id, email, googleId };
  }

  const as = (who: Person) => ({ Cookie: `session=${who.id}` });
  const offboard = (who: Person, body: object) => request(app).post('/r/offboard').set(as(who)).send(body);
  const statusOf = async (p: Person) => (await db.query('SELECT status FROM accounts WHERE id = $1', [p.id])).rows[0].status;
  const googleStateOf = async (p: Person) =>
    (await db.query('SELECT platform_state FROM platform_accounts WHERE person_id = $1', [p.id])).rows[0].platform_state;
  const action = async (id: string) =>
    (await db.query('SELECT status, error_message, retry_count, next_retry_at FROM scheduled_user_actions WHERE id = $1', [id])).rows[0];
  const actionCount = async () =>
    (await db.query('SELECT count(*)::int AS n FROM scheduled_user_actions WHERE organization_id = $1', [org])).rows[0].n;

  /** The people Google was told about, the workspace's own admin aside. */
  const named = () => {
    const found = JSON.stringify(calls).match(new RegExp(`[a-z0-9.-]+@${domain.replace('.', '\\.')}|\\b1\\d{20}\\b`, 'g')) ?? [];
    return [...new Set(found)].filter((a) => a !== workspaceAdmin).sort();
  };

  /** Makes a scheduled action due. */
  const makeDue = (id: string) =>
    db.query(`UPDATE scheduled_user_actions SET scheduled_for = now() - interval '1 minute', next_retry_at = NULL WHERE id = $1`, [id]);
  const later = () => new Date(Date.now() + 86_400_000).toISOString();

  /** Schedules an ordinary offboarding of `target` as `who` and answers its id. */
  async function schedule(who: Person, target: Person): Promise<string> {
    const res = await offboard(who, { person_id: target.id, template_id: templateId, scheduled_for: later() });
    expect(res.status).toBe(201);
    return res.body.data.id;
  }

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    for (const [id, name, d] of [[org, 'Offboarding target', domain], [otherOrg, 'Another organization', `other-${domain}`]]) {
      await db.query('INSERT INTO organizations (id, name, domain) VALUES ($1, $2, $3)', [id, name, d]);
      await db.query('SELECT core_create_built_in_roles($1)', [id]);
      await syncBuiltInRoles(db, id!);
    }
    await db.query(
      `INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain) VALUES ($1, $2, $3, $4)`,
      [org, JSON.stringify({ client_email: `robot@${domain}`, private_key: 'stand-in' }), workspaceAdmin, domain],
    );
    googleAccounts.set('900000000000000000001', workspaceAdmin);
    owner = await person('owner');
    await bootstrapOwner(owner.id, org);
    secondOwner = await person('second-owner');
    await setBuiltInRole(secondOwner.id, 'owner', owner.id);
    admin = await person('admin');
    await setBuiltInRole(admin.id, 'admin', owner.id);
    emergency = await person('emergency');
    // Core's rule: an owner grants it, to an account holding no other role.
    await db.query('DELETE FROM account_roles WHERE account_id = $1', [emergency.id]);
    await db.query('INSERT INTO account_roles (account_id, role_id, granted_by) VALUES ($1, core_recovery_role($2), $3)', [emergency.id, org, owner.id]);
    outsider = await person('outsider', otherOrg);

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
    // The scheduler runs every organization's due actions, and the database is
    // shared with other suites: here it sees only this organization's.
    const pending = scheduledActionService.getPendingActions.bind(scheduledActionService);
    jest.spyOn(scheduledActionService, 'getPendingActions').mockImplementation((_all, limit) => pending(org, limit));
    processDue = () => scheduledActionService.processPendingActions(50);
  });

  beforeEach(async () => {
    calls = [];
    // Each test starts with these people active, whatever the one before did.
    for (const { id } of [owner, secondOwner, emergency, outsider]) {
      await db.query(`UPDATE accounts SET status = 'active' WHERE id = $1`, [id]);
      await db.query(`UPDATE platform_accounts SET platform_state = 'active' WHERE person_id = $1`, [id]);
    }
  });

  afterAll(async () => {
    await db.query(`UPDATE scheduled_user_actions SET status = 'cancelled' WHERE status = 'pending' AND organization_id = $1`, [org]);
    await db.close();
  });

  /** Each way the settings can name a person beside (or instead of) `person_id`. */
  const WAYS: Array<[string, (ordinary: Person, named: Person) => object]> = [
    ['person_id', (_o, n) => ({ person_id: n.id })],
    ['config_overrides.person_email', (o, n) => ({ person_id: o.id, config_overrides: { person_email: n.email } })],
    ['config_overrides.person_id', (o, n) => ({ person_id: o.id, config_overrides: { person_id: n.id } })],
    ['config_overrides.email', (o, n) => ({ person_id: o.id, config_overrides: { email: n.email } })],
    ['config.person_id', (o, n) => ({ config: { person_email: o.email, person_id: n.id } })],
    ['config.person_email', (o, n) => ({ person_id: o.id, config: { person_email: n.email } })],
    ['config.email', (o, n) => ({ person_id: o.id, config: { email: n.email } })],
    ['config.email beside config.person_email', (o, n) => ({ config: { person_email: o.email, email: n.email } })],
    ['config.person_email in other letters and spaces', (o, n) => ({ config: { person_email: o.email, email: ` ${n.email.toUpperCase()} ` } })],
  ];

  describe.each(WAYS)('named in %s', (way, body) => {
    const others: Array<[string, () => Person, number, string]> = [
      ['an owner', () => owner, 403, 'owner_only'],
      ['the emergency account', () => emergency, 403, 'target_refused'],
      ['a person of another organization', () => outsider, 404, 'not_found'],
    ];

    it.each(others)('%s: an admin is refused, now and scheduled; nothing is called, stored or changed', async (_who, who, status, code) => {
      const target = who();
      const ordinary = await person('ordinary');
      const before = await actionCount();
      for (const when of [{}, { scheduled_for: later() }]) {
        const res = await offboard(admin, { ...body(ordinary, target), template_id: templateId, ...when });
        expect([res.status, res.body.error?.code]).toEqual([status, code]);
      }
      expect(calls).toEqual([]);
      expect(await actionCount()).toBe(before);
      expect(await Promise.all([statusOf(target), googleStateOf(target)])).toEqual(['active', 'active']);
      expect(await statusOf(ordinary)).toBe('active');
    });

    if (way !== 'person_id') {
      it('two ordinary people: refused as a mismatch, neither is touched', async () => {
        const ordinary = await person('ordinary');
        const second = await person('second');
        for (const when of [{}, { scheduled_for: later() }]) {
          const res = await offboard(admin, { ...body(ordinary, second), template_id: templateId, ...when });
          expect([res.status, res.body.error?.code]).toEqual([400, 'target_mismatch']);
        }
        expect(calls).toEqual([]);
        expect(await Promise.all([statusOf(ordinary), statusOf(second)])).toEqual(['active', 'active']);
      });
    }
  });

  describe('the answer to a request that may not be made', () => {
    it('is the target rule\'s, even when a setting also has an old name', async () => {
      const res = await offboard(admin, { person_id: owner.id, template_id: templateId, config_overrides: { driveAction: 'keep' } });
      expect([res.status, res.body.error?.code]).toEqual([403, 'owner_only']);
    });

    it('a field naming the person that is not text is a 400', async () => {
      const ordinary = await person('ordinary');
      const res = await offboard(admin, { person_id: ordinary.id, template_id: templateId, config_overrides: { person_email: [owner.email] } });
      expect([res.status, res.body.error?.code]).toEqual([400, 'invalid_request']);
      expect(calls).toEqual([]);
    });
  });

  describe('an offboarding that may run', () => {
    /** Each Google call that names an account, and the account. */
    const accountCalls = () => calls
      .map((c) => [c.method, (c.args as any)?.userKey])
      .filter(([, key]) => key);
    const ordinaryCalls = (p: Person) => [
      // Their account, the admin Helios connects with, then the snapshot.
      ['users.get', p.googleId],
      ['users.get', workspaceAdmin],
      ['users.get', p.googleId],
      ['groups.list', p.googleId],
      ['groups.list', p.googleId],
      ['tokens.list', p.googleId],
      ['users.signOut', p.googleId],
      ['users.update', p.googleId],
      ['users.update', p.googleId],
    ];

    it('an ordinary person: every call names their linked account', async () => {
      const ordinary = await person('ordinary');
      const res = await offboard(admin, { person_id: ordinary.id, template_id: templateId });
      expect([res.status, res.body.data?.errors]).toEqual([200, []]);
      expect(accountCalls()).toEqual(ordinaryCalls(ordinary));
      expect(named()).toEqual([ordinary.email, ordinary.googleId].sort());
      expect(await Promise.all([statusOf(ordinary), googleStateOf(ordinary)])).toEqual(['suspended', 'suspended']);
    });

    it('naming the same person in every field is one person', async () => {
      const ordinary = await person('ordinary');
      const res = await offboard(admin, {
        person_id: ordinary.id, template_id: templateId,
        config_overrides: { person_id: ordinary.id, person_email: ordinary.email.toUpperCase(), email: '' },
      });
      expect(res.status).toBe(200);
      expect(accountCalls()).toEqual(ordinaryCalls(ordinary));
      expect(await statusOf(ordinary)).toBe('suspended');
    });

    it('a raw config that names the person by an alias acts on that person in Helios too', async () => {
      const ordinary = await person('ordinary');
      const alias = `alias-${ordinary.email}`;
      await db.query(
        `INSERT INTO gw_synced_users (organization_id, google_id, email, raw_data) VALUES ($1, $2, $3, $4)`,
        [org, ordinary.googleId, ordinary.email, JSON.stringify({ aliases: [alias] })],
      );
      const res = await offboard(admin, { config: { person_email: alias } });
      expect([res.status, res.body.data?.errors]).toEqual([200, []]);
      expect(named()).toEqual([ordinary.email, ordinary.googleId].sort());
      expect(await statusOf(ordinary)).toBe('suspended');
    });

    it('a person mail is forwarded to is not the person offboarded', async () => {
      const ordinary = await person('ordinary');
      const res = await offboard(admin, {
        person_id: ordinary.id, template_id: templateId,
        config_overrides: { email_action: 'forward_manager', email_forward_address: owner.email, manager_email: owner.email },
      });
      expect(res.status).toBe(200);
      expect(accountCalls().filter(([, key]) => key !== owner.email)).toEqual(ordinaryCalls(ordinary));
      // The person given the mailbox is looked up, and nothing else.
      expect(accountCalls().filter(([, key]) => key === owner.email)).toEqual([['users.get', owner.email]]);
      expect(calls.filter((c) => c.subject === owner.email)).toEqual([]);
      expect(await Promise.all([statusOf(ordinary), statusOf(owner)])).toEqual(['suspended', 'active']);
    });

    it('an owner offboards another owner', async () => {
      const { setBuiltInRole } = await import('../../lib/role-store.js');
      const leaving = await person('leaving-owner');
      await setBuiltInRole(leaving.id, 'owner', owner.id);
      const res = await offboard(owner, { person_id: leaving.id, template_id: templateId, config_overrides: { person_email: leaving.email } });
      expect(res.status).toBe(200);
      expect(accountCalls()).toEqual(ordinaryCalls(leaving));
      expect(await statusOf(leaving)).toBe('suspended');
    });

    it('scheduled: the run makes the same calls', async () => {
      const ordinary = await person('ordinary');
      const id = await schedule(admin, ordinary);
      expect(calls).toEqual([]);
      await makeDue(id);
      await processDue();
      expect((await action(id)).status).toBe('completed');
      expect(accountCalls()).toEqual(ordinaryCalls(ordinary));
      expect(await statusOf(ordinary)).toBe('suspended');
    });

    it('the service itself takes only a person of the organization, whatever the settings say', async () => {
      const { userOffboardingService } = await import('../../services/user-offboarding.service.js');
      const ordinary = await person('ordinary');
      const away = await userOffboardingService.executeFromTemplate(org, templateId, outsider.id);
      expect([away.success, away.errors, calls]).toEqual([false, ['User not found'], []]);
      await userOffboardingService.executeFromTemplate(org, templateId, ordinary.id, {
        configOverrides: { person_id: owner.id, person_email: owner.email },
      });
      expect(accountCalls()).toEqual(ordinaryCalls(ordinary));
      expect(await Promise.all([statusOf(ordinary), statusOf(owner)])).toEqual(['suspended', 'active']);
    });
  });

  describe('a scheduled offboarding is asked again when it runs', () => {
    /** Runs what is due, twice, and expects the action refused for good. */
    async function expectRefused(id: string, reason: RegExp) {
      await makeDue(id);
      await processDue();
      await processDue();
      expect(calls).toEqual([]);
      const row = await action(id);
      expect(row).toMatchObject({ status: 'failed', retry_count: 0, next_retry_at: null });
      expect(row.error_message).toMatch(reason);
      const log = await db.query(
        'SELECT status, error_message FROM user_lifecycle_logs WHERE organization_id = $1 AND action_id = $2', [org, id]);
      expect(log.rows).toEqual([{ status: 'failed', error_message: row.error_message }]);
    }
    const store = (id: string, column: 'config_overrides' | 'action_config', settings: object) =>
      db.query(`UPDATE scheduled_user_actions SET ${column} = ${column} || $2::jsonb WHERE id = $1`, [id, JSON.stringify(settings)]);

    const STORED: Array<[string, 'config_overrides' | 'action_config', (p: Person) => object]> = [
      ['config_overrides.person_email', 'config_overrides', (p) => ({ person_email: p.email })],
      ['config_overrides.person_id', 'config_overrides', (p) => ({ person_id: p.id })],
      ['config_overrides.email', 'config_overrides', (p) => ({ email: p.email })],
      ['action_config.person_email', 'action_config', (p) => ({ person_email: p.email })],
    ];

    it.each(STORED)('stored %s naming an owner: refused once, visibly', async (_way, column, settings) => {
      const ordinary = await person('ordinary');
      const id = await schedule(admin, ordinary);
      await store(id, column, settings(owner));
      await expectRefused(id, /owner/i);
      expect(await Promise.all([statusOf(ordinary), statusOf(owner)])).toEqual(['active', 'active']);
    });

    it.each(STORED)('stored %s naming another ordinary person: refused once, visibly', async (_way, column, settings) => {
      const ordinary = await person('ordinary');
      const second = await person('second');
      const id = await schedule(admin, ordinary);
      await store(id, column, settings(second));
      await expectRefused(id, /different people/);
      expect(await Promise.all([statusOf(ordinary), statusOf(second)])).toEqual(['active', 'active']);
    });

    it('a recurring one is not put back in the queue', async () => {
      const id = await schedule(admin, await person('ordinary'));
      await store(id, 'config_overrides', { person_email: owner.email });
      await db.query(`UPDATE scheduled_user_actions SET is_recurring = true, recurrence_interval = 'daily' WHERE id = $1`, [id]);
      await expectRefused(id, /owner/i);
    });

    it('it acts as the person who scheduled it: refused once their own account is suspended', async () => {
      const { setBuiltInRole } = await import('../../lib/role-store.js');
      const { suspendAccount } = await import('../../lib/accounts.js');
      const scheduler = await person('scheduler');
      await setBuiltInRole(scheduler.id, 'admin', owner.id);
      const id = await schedule(scheduler, await person('ordinary'));
      await suspendAccount(scheduler.id, owner.id, 'left');
      await expectRefused(id, /cannot change this person/);
    });
  });

  describe('changing or approving a scheduled offboarding is acting on its person', () => {
    const put = (who: Person, id: string, body: object) => request(app).put(`/r/scheduled-actions/${id}`).set(as(who)).send(body);
    const approve = (who: Person, id: string) => request(app).post(`/r/scheduled-actions/${id}/approve`).set(as(who)).send({});
    const stored = async (id: string) =>
      (await db.query('SELECT config_overrides, action_config, scheduled_for, approved_at FROM scheduled_user_actions WHERE id = $1', [id])).rows[0];

    it('new settings may not name someone else', async () => {
      const second = await person('second');
      const id = await schedule(admin, await person('ordinary'));
      const before = await stored(id);
      for (const [settings, status, code] of [
        [{ person_email: owner.email }, 403, 'owner_only'],
        [{ person_id: owner.id }, 403, 'owner_only'],
        [{ person_email: second.email }, 400, 'target_mismatch'],
        [{ person_id: outsider.id }, 404, 'not_found'],
      ] as const) {
        const res = await put(admin, id, { config_overrides: settings });
        expect([res.status, res.body.error?.code]).toEqual([status, code]);
      }
      expect(await stored(id)).toEqual(before);
    });

    it('new settings that name nobody are saved', async () => {
      const id = await schedule(admin, await person('ordinary'));
      const res = await put(admin, id, { config_overrides: { reset_password: false } });
      expect([res.status, res.body.data?.config_overrides]).toEqual([200, { reset_password: false }]);
    });

    it('an admin may not change or approve an owner\'s; an owner may', async () => {
      const id = await schedule(owner, secondOwner);
      await db.query('UPDATE scheduled_user_actions SET requires_approval = true WHERE id = $1', [id]);
      const before = await stored(id);
      for (const res of [await put(admin, id, { scheduled_for: new Date().toISOString() }), await approve(admin, id)]) {
        expect([res.status, res.body.error?.code]).toEqual([403, 'owner_only']);
      }
      expect(await stored(id)).toEqual(before);
      expect((await approve(owner, id)).status).toBe(200);
    });
  });
});
