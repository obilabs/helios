/**
 * The target rule and field permissions, through the real routes, against a
 * real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Only the sign-in cookie is stood in for: the cookie names the account, and
 * everything after it is real (the per-request account check reads the
 * account's permissions from core's roles, the guards, the handlers, the
 * rows they write). Every refusal is followed by a look at the database to
 * show nothing changed, and most by an allowed call that shows the route
 * itself works.
 *
 * One organization: an owner, an admin, a technician, a reader, a member and
 * two more people.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `target-${tag}.example`;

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

run('The target rule through the routes (real database)', () => {
  const ids = { owner: '', admin: '', tech: '', reader: '', member: '', second: '', report: '' };
  const email = (name: string) => `${name}@${domain}`;
  const apps = new Map<string, Express>();

  async function person(name: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, email(name)],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId: org, email: email(name), status: 'active' });
    return id;
  }

  async function app(file: string): Promise<Express> {
    if (!apps.has(file)) {
      const { default: router } = (await import(`../../routes/${file}`)) as { default: Router };
      const a = express();
      a.use(express.json());
      a.use('/r', router);
      apps.set(file, a);
    }
    return apps.get(file)!;
  }

  const as = (who: string) => ({ Cookie: `session=${who}` });
  const statusOf = async (id: string) => (await db.query('SELECT status FROM accounts WHERE id = $1', [id])).rows[0].status;

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Target rule test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);

    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.admin = await person('admin');
    await setBuiltInRole(ids.admin, 'admin', ids.owner);
    ids.tech = await person('tech');
    await setBuiltInRole(ids.tech, 'technician', ids.admin);
    ids.reader = await person('reader');
    await setBuiltInRole(ids.reader, 'reader', ids.admin);
    ids.member = await person('member');
    ids.second = await person('second');
    ids.report = await person('report');
  });

  afterAll(async () => {
    await db.close();
  });

  it.each<['get' | 'put' | 'patch' | 'delete' | 'post', string]>([
    ['get', ''], ['get', '/details'], ['get', '/snapshots'], ['get', '/activity'], ['get', '/groups'], ['get', '/google-license'], ['get', '/email-settings'],
    ['put', ''], ['put', '/role'], ['put', '/google-license'], ['patch', '/status'], ['patch', '/restore'], ['delete', ''], ['delete', '/google-license'],
    ['post', '/reset-password'], ['post', '/block'], ['post', '/transfer'], ['post', '/reassign-reports'], ['post', '/email-settings'],
  ])('%s /users/{person_id}%s takes a Helios id: an address, or no id, is refused as such', async (verb, rest) => {
    const send = async (name: string) => {
      const res = await request(await app('organization.routes.js'))[verb](`/r/users/${encodeURIComponent(name)}${rest}`).set(as(ids.owner)).send({});
      return `${res.status} ${res.body.error?.code}`;
    };
    expect(await send(email('member'))).toBe('400 invalid_id');
    // Where the target rule is asked first, it answers for a name nobody has.
    expect(['400 invalid_id', '404 not_found']).toContain(await send('not-an-id'));
    expect(await statusOf(ids.member)).toBe('active');
  });

  it('PUT /users/{person_id}/manager takes a Helios id: an address, or no id, is refused as such, after the permission and the target rule', async () => {
    const send = async (as_: string, name: string) => {
      const res = await request(await app('org-chart.routes.js')).put(`/r/users/${encodeURIComponent(name)}/manager`).set(as(as_)).send({ reports_to_id: null });
      return `${res.status} ${res.body.error?.code}`;
    };
    expect(await send(ids.owner, email('member'))).toBe('400 invalid_id');
    expect(['400 invalid_id', '404 not_found']).toContain(await send(ids.owner, 'not-an-id'));
    expect(await send(ids.admin, email('owner'))).toBe('403 owner_only');
    expect(await send(ids.member, email('admin'))).toMatch(/^403 /);
    expect(await send(ids.owner, ids.member)).toBe('200 undefined');
  });

  describe('offboarding names the person it acts on', () => {
    it('an admin naming a member as person_id and the owner in config.person_email is refused; the owner stays active', async () => {
      const res = await request(await app('lifecycle.routes.js')).post('/r/offboard').set(as(ids.admin))
        .send({ person_id: ids.member, config: { person_email: email('owner') } });
      expect([res.status, res.body.error?.code]).toEqual([403, 'owner_only']);
      expect(await statusOf(ids.owner)).toBe('active');
    });

    it('person_id and config.person_email naming two different people is refused', async () => {
      const res = await request(await app('lifecycle.routes.js')).post('/r/offboard').set(as(ids.admin))
        .send({ person_id: ids.member, config: { person_email: email('second') } });
      expect([res.status, res.body.error?.code]).toEqual([400, 'target_mismatch']);
      expect(await statusOf(ids.member)).toBe('active');
      expect(await statusOf(ids.second)).toBe('active');
    });
  });

  describe('PUT /organization/users/:userId as a technician (people:write only)', () => {
    const put = async (who: string, target: string, body: object) =>
      request(await app('organization.routes.js')).put(`/r/users/${target}`).set(as(who)).send(body);

    it('a profile field is changed (the route works for a technician)', async () => {
      const res = await put(ids.tech, ids.member, { job_title_name: 'Coordinator' });
      expect(res.status).toBe(200);
      const p = await db.query('SELECT job_title_name FROM person_directory WHERE id = $1', [ids.member]);
      expect(p.rows[0].job_title_name).toBe('Coordinator');
    });

    it('cannot suspend: is_active needs accounts:write', async () => {
      const res = await put(ids.tech, ids.member, { is_active: false });
      expect([res.status, res.body.error?.details?.permission]).toEqual([403, 'accounts:write']);
      expect(await statusOf(ids.member)).toBe('active');
    });

    it('cannot lift a block: unblock needs admin:full', async () => {
      const { suspendAccount, isBlocked, reinstateAccount } = await import('../../lib/accounts.js');
      await suspendAccount(ids.second, ids.admin, 'test block', 'blocked');
      const res = await put(ids.tech, ids.second, { is_active: true, unblock: true });
      expect([res.status, res.body.error?.details?.permission]).toEqual([403, 'accounts:write']);
      const unblockOnly = await put(ids.tech, ids.second, { unblock: true });
      expect([unblockOnly.status, unblockOnly.body.error?.details?.permission]).toEqual([403, 'admin:full']);
      expect(await isBlocked(ids.second)).toBe(true);
      await reinstateAccount(ids.second, { unblock: true });
      expect(await statusOf(ids.second)).toBe('active');
    });

    it('cannot link a Google Workspace or Microsoft 365 account, or change what the account is for', async () => {
      for (const body of [{ google_workspace_id: `g-${tag}` }, { microsoft_365_id: `m-${tag}` }, { account_purpose: 'service' }]) {
        const res = await put(ids.tech, ids.member, body);
        expect([Object.keys(body)[0], res.status, res.body.error?.details?.permission]).toEqual([Object.keys(body)[0], 403, 'admin:full']);
      }
      const links = await db.query('SELECT count(*)::int AS n FROM platform_accounts WHERE person_id = $1', [ids.member]);
      expect(links.rows[0].n).toBe(0);
    });

    it('an admin cannot move their own linked Google account to someone else', async () => {
      const sub = `3000000${Date.now()}`;
      await db.query(
        `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email)
         VALUES ($1, $2, 'google_workspace', $3, $4)`,
        [org, ids.admin, sub, email('admin')],
      );
      const res = await put(ids.admin, ids.member, { google_workspace_id: sub });
      expect([res.status, res.body.error?.code]).toEqual([403, 'own_account']);
      const holder = await db.query('SELECT person_id FROM platform_accounts WHERE organization_id = $1 AND external_id = $2', [org, sub]);
      expect(holder.rows[0].person_id).toBe(ids.admin);
    });
  });

  describe('lifecycle templates are an administrator\'s', () => {
    it('a technician cannot create, change or delete an offboarding template; the template is unchanged', async () => {
      const t = await db.query(
        `INSERT INTO offboarding_templates (organization_id, name) VALUES ($1, 'Default') RETURNING id`, [org]);
      const id = t.rows[0].id;
      const a = await app('lifecycle.routes.js');
      const calls = [
        request(a).post('/r/offboarding-templates').set(as(ids.tech)).send({ name: 'Mine' }),
        request(a).put(`/r/offboarding-templates/${id}`).set(as(ids.tech)).send({ email_forward_to_person_id: ids.tech }),
        request(a).delete(`/r/offboarding-templates/${id}`).set(as(ids.tech)),
        request(a).post('/r/onboarding-templates').set(as(ids.tech)).send({ name: 'Mine' }),
      ];
      for (const res of await Promise.all(calls)) expect(res.status).toBe(403);
      const row = await db.query('SELECT name, email_forward_to_user_id FROM offboarding_templates WHERE id = $1', [id]);
      expect(row.rows[0]).toEqual({ name: 'Default', email_forward_to_user_id: null });
      const count = await db.query('SELECT count(*)::int AS n FROM offboarding_templates WHERE organization_id = $1', [org]);
      expect(count.rows[0].n).toBe(1);
    });
  });

  describe('the assistant\'s data tools act for the caller', () => {
    it('offers and runs a data tool only for a caller holding its read', async () => {
      const { getToolsForRole, executeToolCall } = await import('../../routes/ai.routes.js');
      const member = { userId: ids.member, organizationId: org, permissions: ['ai:write'] } as any;
      const reader = { userId: ids.reader, organizationId: org, permissions: ['people:read', 'ai:write'] } as any;
      const names = (u: any) => getToolsForRole('admin', u).map((t) => t.function.name);
      expect(names(member)).not.toContain('query_gw_users');
      expect(names(reader)).toContain('query_gw_users');
      expect(names(reader)).not.toContain('get_sync_status');

      await db.query(
        `INSERT INTO gw_synced_users (organization_id, google_id, email) VALUES ($1, $2, $3)`,
        [org, `tool-${tag}`, `listed-${tag}@${domain}`],
      );
      const call = { id: 'c1', type: 'function', function: { name: 'query_gw_users', arguments: '{}' } } as any;
      expect(await executeToolCall(call, org, member)).not.toContain(`listed-${tag}`);
      expect(await executeToolCall(call, org, reader)).toContain(`listed-${tag}`);
    });

    it('a conversation is read back only by the person who had it', async () => {
      const { llmGatewayService } = await import('../../services/llm-gateway.service.js');
      const session = randomUUID();
      await llmGatewayService.saveChatMessage(org, ids.member, session, { role: 'user', content: 'private question' });
      expect(await llmGatewayService.getChatHistory(org, ids.member, session)).toHaveLength(1);
      expect(await llmGatewayService.getChatHistory(org, ids.tech, session)).toEqual([]);
    });
  });

  describe('Microsoft 365 licences: the synced user is resolved to the person', () => {
    async function msUser(personId: string | null): Promise<string> {
      const msId = `ms-${randomUUID()}`;
      const r = await db.query(
        `INSERT INTO ms_synced_users (organization_id, ms_id, upn, email) VALUES ($1, $2, $3, $3) RETURNING id`,
        [org, msId, `${msId}@${domain}`],
      );
      if (personId) {
        await db.query(
          `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email)
           VALUES ($1, $2, 'microsoft_365', $3, $4)`,
          [org, personId, msId, `${msId}@${domain}`],
        );
      }
      return r.rows[0].id;
    }

    it('an admin assigning or removing the owner\'s licence is refused', async () => {
      const row = await msUser(ids.owner);
      const a = await app('microsoft.routes.js');
      const add = await request(a).post(`/r/users/${row}/licenses`).set(as(ids.admin)).send({ sku_ids: ['sku-1'] });
      const remove = await request(a).delete(`/r/users/${row}/licenses/sku-1`).set(as(ids.admin));
      expect([add.status, add.body.error?.code, remove.status, remove.body.error?.code]).toEqual([403, 'owner_only', 403, 'owner_only']);
    });

    it('a member\'s row and a row with no person reach the handler (which then needs Microsoft 365 set up)', async () => {
      const a = await app('microsoft.routes.js');
      for (const row of [await msUser(ids.member), await msUser(null)]) {
        const res = await request(a).post(`/r/users/${row}/licenses`).set(as(ids.admin)).send({ sku_ids: ['sku-1'] });
        expect(res.status).not.toBe(403);
        expect(res.status).not.toBe(404);
      }
    });
  });

  describe('every address Helios knows for a person names that person', () => {
    beforeAll(async () => {
      const sub = `owner-sub-${tag}`;
      await db.query(
        `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email)
         VALUES ($1, $2, 'google_workspace', $3, $4)`,
        [org, ids.owner, sub, `boss@${domain}`],
      );
      await db.query(
        `INSERT INTO gw_synced_users (organization_id, google_id, email, raw_data) VALUES ($1, $2, $3, $4)`,
        [org, sub, `boss@${domain}`, JSON.stringify({ aliases: [`ceo@${domain}`], nonEditableAliases: [`boss@alias-${tag}.example`] })],
      );
    });

    it('the Google address, its id and its aliases are the owner', async () => {
      const { checkTarget } = await import('../../lib/account-guard.js');
      for (const key of [`boss@${domain}`, `owner-sub-${tag}`, `CEO@${domain}`, `boss@alias-${tag}.example`]) {
        expect([key, (await checkTarget(ids.admin, key)).code]).toEqual([key, 'owner_only']);
      }
    });

    it('mailbox delegation on the owner\'s Google address is refused for an admin', async () => {
      const res = await request(await app('organization.routes.js')).post('/r/delegations').set(as(ids.admin))
        .send({ mailbox: `ceo@${domain}`, delegate_email: email('admin') });
      expect([res.status, res.body.error?.code]).toEqual([403, 'owner_only']);
    });

    it('the proxies: a path naming the owner is a target, and an API key acts as the account that made it', async () => {
      const { readRelayed } = await import('../../middleware/relay-reading.js');
      const { checkProxyTargets } = await import('../../lib/account-guard.js');
      const reading = readRelayed({ provider: 'google', method: 'PUT', path: `admin/directory/v1/users/boss%40${domain}` });
      const path = reading.ok ? reading.accounts[0]!.key : null;
      expect(path).toBe(`boss@${domain}`);
      expect((await checkProxyTargets(ids.admin, org, [path])).code).toBe('owner_only');
      expect((await checkProxyTargets(ids.owner, org, [path])).ok).toBe(true);
      // A key nobody made acts on no person Helios knows; an unknown address passes.
      expect((await checkProxyTargets(null, org, [path])).code).toBe('target_refused');
      expect((await checkProxyTargets(null, org, [`new-hire-${tag}@${domain}`])).ok).toBe(true);
    });
  });

  describe('group membership, reports and initial passwords', () => {
    it('a technician cannot add the owner to a group, and can add a member', async () => {
      const g = await db.query(`INSERT INTO groups (organization_id, name) VALUES ($1, 'Team') RETURNING id`, [org]);
      const a = await app('access-groups.routes.js');
      const owner = await request(a).post(`/r/${g.rows[0].id}/members`).set(as(ids.tech)).send({ userId: ids.owner });
      expect([owner.status, owner.body.error?.code]).toEqual([403, 'owner_only']);
      const rows = await db.query('SELECT person_id FROM group_members WHERE group_id = $1', [g.rows[0].id]);
      expect(rows.rows).toEqual([]);
      const member = await request(a).post(`/r/${g.rows[0].id}/members`).set(as(ids.tech)).send({ userId: ids.member });
      expect(member.status).not.toBe(403);
    });

    it('a technician cannot move an administrator to a new manager through reassign-reports', async () => {
      await db.query('UPDATE people SET reports_to_id = $1 WHERE id = $2', [ids.second, ids.admin]);
      const res = await request(await app('organization.routes.js')).post(`/r/users/${ids.second}/reassign-reports`)
        .set(as(ids.tech)).send({ mode: 'all_to_one', target_manager_id: ids.member });
      expect([res.status, res.body.error?.code]).toEqual([403, 'admin_only']);
      const p = await db.query('SELECT reports_to_id FROM people WHERE id = $1', [ids.admin]);
      expect(p.rows[0].reports_to_id).toBe(ids.second);
      await db.query('UPDATE people SET reports_to_id = NULL WHERE id = $1', [ids.admin]);
    });

    it('an admin cannot read or replace the owner\'s initial password', async () => {
      const a = await app('initial-passwords.routes.js');
      const read = await request(a).get(`/r/${encodeURIComponent(email('owner'))}`).set(as(ids.admin));
      const store = await request(a).post('/r/').set(as(ids.admin)).send({ email: email('owner'), password: 'Placeholder-1' });
      expect([read.status, store.status]).toEqual([403, 403]);
      const rows = await db.query('SELECT count(*)::int AS n FROM user_initial_passwords WHERE organization_id = $1', [org]);
      expect(rows.rows[0].n).toBe(0);
    });
  });

  describe('a scheduled offboarding is checked again when it runs', () => {
    it('the target became an owner after it was scheduled: it fails and the account stays active', async () => {
      const { setBuiltInRole } = await import('../../lib/role-store.js');
      const { scheduledActionService } = await import('../../services/scheduled-action.service.js');
      const a = await db.query(
        `INSERT INTO scheduled_user_actions (organization_id, user_id, action_type, scheduled_for, created_by, requires_approval)
         VALUES ($1, $2, 'offboard', now() - interval '1 minute', $3, false) RETURNING id`,
        [org, ids.report, ids.admin],
      );
      await setBuiltInRole(ids.report, 'owner', ids.owner);
      await scheduledActionService.processPendingActions(50);
      const row = await db.query('SELECT status, error_message FROM scheduled_user_actions WHERE id = $1', [a.rows[0].id]);
      expect(row.rows[0].status).toBe('failed');
      expect(row.rows[0].error_message).toMatch(/owner/i);
      expect(await statusOf(ids.report)).toBe('active');
    });
  });

  describe('module settings', () => {
    it('a member sees which modules exist, not their settings', async () => {
      const m = await db.query(`SELECT id FROM modules WHERE slug = 'google_workspace'`);
      await db.query(
        `INSERT INTO organization_modules (organization_id, module_id, is_enabled, config)
         VALUES ($1, $2, true, $3)`,
        [org, m.rows[0].id, JSON.stringify({ admin_email: email('owner'), adminEmail: 'from an earlier build' })],
      );
      const a = await app('modules.routes.js');
      const asMember = await request(a).get(`/r/${m.rows[0].id}`).set(as(ids.member));
      expect(asMember.status).toBe(200);
      expect(asMember.body.data.config).toBeUndefined();
      const asAdmin = await request(a).get(`/r/${m.rows[0].id}`).set(as(ids.admin));
      expect(asAdmin.body.data.config).toEqual({ admin_email: email('owner') });
    });
  });
});
