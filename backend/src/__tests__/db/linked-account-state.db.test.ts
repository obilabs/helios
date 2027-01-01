/**
 * What a link does with the state of the account it names: an account that is
 * suspended at Google or Microsoft suspends the person in Helios, and the
 * administrator is told before; and what happens when the links change while a
 * request is under way, or a record of a former account is left. The real
 * routers and services over a real database; the vendors are stand-ins
 * (helpers/vendor-directory.ts).
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { as, authModule, linkedPeople, type TestPerson } from '../helpers/linked-people.js';
import { vendorDirectory } from '../helpers/vendor-directory.js';

const enabled = process.env['HELIOS_DB_TESTS'] === '1';
jest.setTimeout(60_000);

const org = randomUUID();
const domain = `state-${org.slice(0, 8)}.example`;
const vendors = vendorDirectory();
jest.unstable_mockModule('googleapis', vendors.modules.googleapis);
jest.unstable_mockModule('google-auth-library', vendors.modules.googleAuth);
jest.unstable_mockModule('../../testing/google-replay.js', vendors.modules.googleReplay);
jest.unstable_mockModule('../../services/microsoft-graph.service.js', vendors.modules.microsoftGraph);
jest.unstable_mockModule('../../lib/auth.js', () => authModule(org));

type World = Awaited<ReturnType<typeof linkedPeople>>;
type Fields = Record<string, unknown>;

(enabled ? describe : describe.skip)('the state of a linked account', () => {
  let world: World;
  let app: Express;

  beforeAll(async () => {
    world = await linkedPeople(org, domain, vendors);
    app = await world.app();
  });
  beforeEach(() => vendors.clear());
  afterAll(async () => { await world.db.close(); });

  const USERS = '/api/v1/organization/users';
  const at = (name: string) => `${name}-${randomUUID().slice(0, 8)}@${domain}`;
  const code = (res: request.Response) => [res.status, res.body?.error?.code];
  const edit = (who: TestPerson, person: TestPerson, body: Fields) => request(app).put(`${USERS}/${person.id}`).set(as(who)).send(body);
  const create = (who: TestPerson, body: Fields) => request(app).post(USERS).set(as(who)).send({
    email: at('new'), first_name: 'New', last_name: 'Person', password: 'password-1', ...body,
  });
  const notices = async (person: TestPerson) =>
    ((await request(app).get(`${USERS}/${person.id}/details`).set(as(world.admin))).body.data.notices as Array<{ action: string; code: string; message: string }>)
      .filter((n) => n.action === 'link');
  const suspendedMicrosoft = (address: string) => vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: address, accountEnabled: false });

  describe('an account that is suspended', () => {
    it('is confirmed first, also at the person\'s own address, and then suspends the person', async () => {
      for (const [field, confirm, account, platform] of [
        ['google_workspace_id', 'confirm_google_workspace_email', (a: string) => world.accountAt(a, { suspended: true }).id, 'Google Workspace'],
        ['microsoft_365_id', 'confirm_microsoft_365_email', (a: string) => suspendedMicrosoft(a).id, 'Microsoft 365'],
      ] as const) {
        const person = await world.person('person');
        const id = account(person.email);
        const asks = async () => (await edit(person, person, {})).status;
        expect(await asks()).toBe(403); // signed in, not allowed to edit people
        const asked = await edit(world.admin, person, { [field]: id });
        expect(code(asked)).toEqual([409, 'account_confirmation_required']);
        expect(asked.body.error.details.account_suspended).toBe(true);
        expect(asked.body.error.message).toContain(`It is suspended in ${platform}, so this person will be suspended in Helios too.`);
        expect([await world.linksOf(person.id), await world.statusOf(person.id)]).toEqual([{}, 'active']);
        expect((await edit(world.admin, person, { [field]: id, [confirm]: person.email })).status).toBe(200);
        expect(await world.statusOf(person.id)).toBe('suspended');
        expect(await asks()).toBe(401); // on their next request, not when the kept answer runs out
        expect(await notices(person)).toEqual([]);
      }
    });

    it('a person created with one ends the same: suspended', async () => {
      const email = at('hire');
      const id = world.accountAt(email, { suspended: true }).id;
      const asked = await create(world.admin, { email, google_workspace_id: id });
      expect([...code(asked), asked.body.error.details.account_suspended]).toEqual([409, 'account_confirmation_required', true]);
      expect(asked.body.error.message).toContain('so this person will be suspended in Helios too');
      const made = await create(world.admin, { email, google_workspace_id: id, confirm_google_workspace_email: email });
      expect(made.status).toBe(201);
      expect(await world.statusOf(made.body.data.id)).toBe('suspended');
    });

    it('the only active owner stays active, and the question says so', async () => {
      const right = world.accountAt(at('owner.right'), { suspended: true });
      const asked = await edit(world.owner, world.owner, { google_workspace_id: right.id });
      expect(asked.body.error.message).toContain('This person is the only active owner, so they stay active in Helios.');
      const old = world.owner.googleId;
      expect((await edit(world.owner, world.owner, {
        google_workspace_id: right.id, confirm_google_workspace_email: right.primaryEmail, confirm_link_changes: [old],
      })).status).toBe(200);
      expect(await world.statusOf(world.owner.id)).toBe('active');
    });

    it('at Microsoft 365 it changes nothing for someone who has a Google Workspace account', async () => {
      const person = await world.person('both', { google: true });
      const id = suspendedMicrosoft(person.email).id;
      const asked = await edit(world.admin, person, { microsoft_365_id: id });
      expect(asked.body.error.message).toContain('This person also has a Google Workspace account, so nothing changes for them in Helios.');
      expect((await edit(world.admin, person, { microsoft_365_id: id, confirm_microsoft_365_email: person.email })).status).toBe(200);
      expect(await world.statusOf(person.id)).toBe('active');
    });

    it('nor for someone created with both, the Google Workspace account an active one', async () => {
      const email = at('hire');
      const both = { email, google_workspace_id: world.accountAt(email).id, microsoft_365_id: suspendedMicrosoft(email).id };
      const asked = await create(world.admin, both);
      expect(asked.body.error.message).toContain('This person also has a Google Workspace account, so nothing changes for them in Helios.');
      const made = await create(world.admin, { ...both, confirm_microsoft_365_email: email });
      expect([made.status, await world.statusOf(made.body.data.id)]).toEqual([201, 'active']);
    });

    it('a restore onto a newer account that is suspended is not held up', async () => {
      const person = await world.person('returning', { google: true });
      expect((await request(app).delete(`${USERS}/${person.id}`).set(as(world.admin)).send({ google_action: 'keep' })).status).toBe(200);
      vendors.google.delete(person.googleId);
      const newer = world.accountAt(person.email, { suspended: true });
      expect((await request(app).patch(`${USERS}/${person.id}/restore`).set(as(world.admin)).send({ if_google_gone: 'link_existing' })).status).toBe(200);
      expect([await world.linksOf(person.id), await world.statusOf(person.id)]).toEqual([{ google_workspace: newer.id }, 'suspended']);
    });

    it('a correction to an active account leaves the person suspended, and says so', async () => {
      const person = await world.person('corrected');
      const wrong = world.accountAt(at('wrong'), { suspended: true });
      expect((await edit(world.admin, person, { google_workspace_id: wrong.id, confirm_google_workspace_email: wrong.primaryEmail })).status).toBe(200);
      const right = world.accountAt(person.email);
      const asked = await edit(world.admin, person, { google_workspace_id: right.id });
      expect(asked.body.error.details.account_suspended).toBe(false);
      expect(asked.body.error.message).not.toContain('suspended');
      expect((await edit(world.admin, person, {
        google_workspace_id: right.id, confirm_google_workspace_email: person.email, confirm_link_changes: [wrong.id],
      })).status).toBe(200);
      expect(await world.statusOf(person.id)).toBe('suspended');
      expect(await notices(person)).toEqual([expect.objectContaining({ code: 'still_suspended', message: expect.stringMatching(/^This person is still suspended in Helios/) })]);
      // Another correction of someone who is active leaves no note.
      const active = await world.person('active', { google: true });
      const other = world.accountAt(at('other'));
      expect((await edit(world.admin, active, {
        google_workspace_id: other.id, confirm_google_workspace_email: other.primaryEmail, confirm_link_changes: [active.googleId],
      })).status).toBe(200);
      expect(await notices(active)).toEqual([]);
    });
  });

  describe('what the administrator is told', () => {
    it('whose Helios account a Google account opens; not said of a Microsoft 365 account', async () => {
      const person = await world.person('person');
      const google = await edit(world.admin, person, { google_workspace_id: world.accountAt(at('g')).id });
      expect(google.body.error.message).toContain('Whoever signs in with this Google account opens this person\'s Helios account.');
      const microsoft = await edit(world.admin, person, { microsoft_365_id: vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: at('m') }).id });
      expect([code(microsoft), microsoft.body.error.message.includes('Whoever signs in')]).toEqual([[409, 'account_confirmation_required'], false]);
    });

    it('who can do what they cannot', async () => {
      const boss = await world.person('boss', { google: true, role: 'owner' });
      try {
        const res = await edit(world.admin, await world.person('person'), { google_workspace_id: boss.googleId });
        expect([...code(res), res.body.error.message]).toEqual([403, 'owner_only',
          'This Google Workspace account belongs to someone whose account you cannot change. An owner can do this.']);
        const held = await world.person('held', { google: true });
        vendors.google.get(held.googleId)!.aliases.push(boss.email);
        const lets = await edit(world.admin, held, { google_workspace_id: world.accountAt(at('free')).id });
        expect([...code(lets), lets.body.error.message]).toEqual([403, 'owner_only',
          'The Google Workspace account this person is linked to now also belongs to someone whose account you cannot change. An owner can do this. Nothing was saved.']);
      } finally {
        await world.db.query('DELETE FROM platform_accounts WHERE person_id = $1', [boss.id]);
      }
    });
  });

  describe('links that change while a request is under way', () => {
    it('someone else gets the account between the check and the save: 409 on an edit and on a create, nothing saved', async () => {
      const person = await world.person('person');
      const email = at('hire');
      for (const [send, address] of [
        [(id: string) => edit(world.admin, person, { google_workspace_id: id }), person.email],
        [(id: string) => create(world.admin, { email, google_workspace_id: id }), email],
      ] as const) {
        const account = world.accountAt(address);
        const quick = await world.person('quick');
        vendors.state.onCall = async (method, args) => {
          if (method !== 'users.get' || args.userKey !== account.id) return;
          vendors.state.onCall = null;
          await world.link(quick, 'google_workspace', account.id);
        };
        expect(code(await send(account.id))).toEqual([409, 'account_linked_elsewhere']);
        expect(await world.linksOf(quick.id)).toEqual({ google_workspace: account.id });
      }
      expect(await world.linksOf(person.id)).toEqual({});
      expect((await world.db.query('SELECT 1 FROM people WHERE email = $1', [email])).rows).toEqual([]);
    });

    it('a sync links the person to another account that this save cannot see yet: already_linked', async () => {
      const { db } = await import('../../database/connection.js');
      const { storeAccountLink } = await import('../../lib/account-link.js');
      const person = await world.person('person');
      const sync = await db.getClient();
      try {
        await sync.query('BEGIN');
        await sync.query(
          `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, 'google_workspace', '820001', $3)`,
          [org, person.id, person.email]);
        const saving = db.inTransaction(() => storeAccountLink(org, person.id, {
          source: 'google_workspace', externalId: '820002', email: person.email, replaces: null, takenFrom: [], suspends: false,
        })).then(() => 'saved', (error) => error.linkCode ?? error.message);
        const waits = async () => (await world.db.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%let_go%'`)).rows.length > 0;
        for (let i = 0; i < 400 && !(await waits()); i++) await new Promise((r) => setTimeout(r, 25));
        await sync.query('COMMIT');
        expect(await saving).toBe('already_linked');
      } finally {
        sync.release();
      }
      expect(await world.linksOf(person.id)).toEqual({ google_workspace: '820001' });
    });
  });

  describe('a record of an account that is gone', () => {
    /** A person whose former Google account is on record as deleted. */
    async function withFormer(name: string) {
      const person = await world.person(name, { google: true });
      await world.db.query(`UPDATE platform_accounts SET platform_state = 'deleted' WHERE person_id = $1`, [person.id]);
      await world.db.query(`SELECT helios_lift_suspension($1, 'google_workspace')`, [person.id]);
      return person;
    }
    const sync = async () => {
      const res = await request(app).post('/api/v1/google-workspace/sync-now').set(as(world.admin)).send({ organization_id: org });
      expect(res.status).toBe(200);
      return res.body.data.not_linked as string[];
    };
    /** A directory with these accounts only, so the sync has little to do. */
    const only = (...ids: string[]) => { for (const id of [...vendors.google.keys()]) if (!ids.includes(id)) vendors.google.delete(id); };

    it('a first link lets it go, so the former account can come back as someone else\'s', async () => {
      const person = await withFormer('person');
      const account = world.accountAt(person.email);
      expect((await edit(world.admin, person, { google_workspace_id: account.id })).status).toBe(200);
      expect((await world.db.query(`SELECT external_id, person_id FROM platform_accounts WHERE external_id = ANY($1) ORDER BY person_id NULLS LAST`,
        [[account.id, person.googleId]])).rows).toEqual([{ external_id: account.id, person_id: person.id }, { external_id: person.googleId, person_id: null }]);
    });

    it('one that comes back beside the person\'s own account is named, and the sync goes on', async () => {
      const person = await withFormer('person');
      const own = world.accountAt(at('own'));
      await world.link(person, 'google_workspace', own.id);
      const former = vendors.google.get(person.googleId)!;
      const after = world.accountAt(at('zz.after'));
      only(own.id, former.id, after.id, world.connectedAdmin.id);
      expect(await sync()).toEqual([former.primaryEmail]);
      expect(await world.linksOf(person.id)).toEqual({ google_workspace: own.id });
      expect((await world.db.query('SELECT 1 FROM platform_accounts WHERE external_id = $1 AND person_id IS NOT NULL', [after.id])).rows).toHaveLength(1);
    });

    it('the same at Microsoft 365', async () => {
      const { userSyncService } = await import('../../services/user-sync.service.js');
      const person = await world.person('person');
      const [former, own, former_address] = [randomUUID(), randomUUID(), at('former')];
      await world.link(person, 'microsoft_365', former);
      await world.db.query(`UPDATE platform_accounts SET platform_state = 'deleted' WHERE external_id = $1`, [former]);
      await world.link(person, 'microsoft_365', own);
      await world.db.query(
        `INSERT INTO ms_synced_users (organization_id, ms_id, upn, email, display_name, is_account_enabled) VALUES ($1, $2, $3, $3, 'X', true)`,
        [org, former, former_address]);
      expect((await userSyncService.reconcileMicrosoftUsersToOrgUsers(org)).not_linked).toEqual([former_address]);
      expect(await world.linksOf(person.id)).toEqual({ microsoft_365: own });
    });
  });

  it('null when creating a person links nothing and asks for no special permission', async () => {
    const role = (await world.db.query(`INSERT INTO roles (organization_id, name) VALUES ($1, 'Hiring') RETURNING id`, [org])).rows[0].id;
    await world.db.query(`INSERT INTO role_permissions (role_id, permission) SELECT $1, unnest(ARRAY['people:read', 'people:write', 'passwords:write'])`, [role]);
    const hiring = await world.person('hiring');
    await world.db.query('INSERT INTO account_roles (account_id, role_id, granted_by) VALUES ($1, $2, $3)', [hiring.id, role, world.owner.id]);
    const res = await create(hiring, { google_workspace_id: null, microsoft_365_id: null });
    expect(res.status).toBe(201);
    expect(await world.linksOf(res.body.data.id)).toEqual({});
    expect(code(await create(hiring, { google_workspace_id: '123' }))).toEqual([403, 'forbidden']);
  });

  it('a manager whose Microsoft 365 link is no account id is not sent, and the reply says so', async () => {
    const person = await world.person('person', { microsoft: true });
    const odd = await world.person('manager');
    await world.link(odd, 'microsoft_365', odd.email);
    const res = await edit(world.admin, person, { reports_to_id: odd.id });
    expect(code(res)).toEqual([502, 'partially_applied']);
    expect(res.body.error.details.warnings).toEqual([expect.stringContaining('the account on record for the manager is not an account id')]);
    const manager = await world.person('manager', { microsoft: true });
    expect((await edit(world.admin, person, { reports_to_id: manager.id })).status).toBe(200);
    expect(vendors.calls.filter((c) => c.method === 'setUserManager').map((c) => [c.args.id, c.args.body])).toEqual([[person.microsoftId, manager.microsoftId]]);
  });

  it('an account created through the Google proxy with an address of a second person is linked to neither', async () => {
    const [first, second, alone] = [await world.person('first'), await world.person('second'), await world.person('alone')];
    const make = (primaryEmail: string, aliases: string[]) => {
      vendors.state.createdAliases = aliases;
      return request(app).post('/api/v1/google/admin/directory/v1/users').set(as(world.admin)).send({ primaryEmail, name: { givenName: 'X', familyName: 'Y' }, password: 'p' });
    };
    expect((await make(first.email, [second.email])).status).toBe(200);
    expect((await make(alone.email, [])).status).toBe(200);
    for (let i = 0; i < 100 && !(await world.linksOf(alone.id)).google_workspace; i++) await new Promise((r) => setTimeout(r, 100));
    expect([await world.linksOf(first.id), await world.linksOf(second.id), Object.keys(await world.linksOf(alone.id))]).toEqual([{}, {}, ['google_workspace']]);
  });
});
