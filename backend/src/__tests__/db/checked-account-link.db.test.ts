/**
 * Which outside account is a person's: a link that is set is looked up at
 * Google or Microsoft before it is stored, and the person routes act on the
 * linked account by its id. The real routers and services over a real
 * database; the vendors are stand-ins that answer as they do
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
const domain = `link-${org.slice(0, 8)}.example`;
const vendors = vendorDirectory();
jest.unstable_mockModule('googleapis', vendors.modules.googleapis);
jest.unstable_mockModule('google-auth-library', vendors.modules.googleAuth);
jest.unstable_mockModule('../../testing/google-replay.js', vendors.modules.googleReplay);
jest.unstable_mockModule('../../services/microsoft-graph.service.js', vendors.modules.microsoftGraph);
jest.unstable_mockModule('../../lib/auth.js', () => authModule(org));

type World = Awaited<ReturnType<typeof linkedPeople>>;
type Fields = Record<string, unknown>;

(enabled ? describe : describe.skip)('a person\'s linked account', () => {
  let world: World;
  let app: Express;

  beforeAll(async () => {
    world = await linkedPeople(org, domain, vendors);
    app = await world.app();
  });
  beforeEach(() => vendors.clear());
  afterAll(async () => { await world.db.close(); });

  const USERS = '/api/v1/organization/users';
  const edit = (who: TestPerson, person: TestPerson, body: Fields) => request(app).put(`${USERS}/${person.id}`).set(as(who)).send(body);
  const post = (who: TestPerson, path: string, body: Fields = {}) => request(app).post(`/api/v1/${path}`).set(as(who)).send(body);
  const newPerson = (body: Fields) => post(world.admin, 'organization/users', {
    email: `new-${randomUUID().slice(0, 8)}@${domain}`, first_name: 'New', last_name: 'Person', password: 'password-1', ...body,
  });
  const code = (res: request.Response) => [res.status, res.body?.error?.code];
  const keys = (method: string) => vendors.calls.filter((c) => c.method === method)
    .map((c) => c.args?.userKey ?? c.args?.memberKey ?? c.args?.requestBody?.email ?? c.args?.id);
  /** How a question about an account ends. */
  const confirmText = (source: string) => `${source === 'google_workspace' ? 'Whoever signs in with this Google account opens this person\'s Helios account. ' : ''}Confirm that it is this person's.`;
  const proxied = () => vendors.calls.filter((c) => c.vendor === 'proxy').map((c) => c.method);
  const at = (name: string) => `${name}-${randomUUID().slice(0, 8)}@${domain}`;

  describe('setting the link on a person', () => {
    /** Refused: nothing stored, nothing changed at a vendor. */
    async function refuses(body: Fields | (() => Fields), expected: [number, string], person?: TestPerson) {
      const target = person ?? await world.person('target');
      const before = await world.linksOf(target.id);
      const res = await edit(world.admin, target, typeof body === 'function' ? body() : body);
      expect(code(res)).toEqual(expected);
      expect(await world.linksOf(target.id)).toEqual(before);
      expect(vendors.changes()).toEqual([]);
      return res;
    }

    it.each<[string, () => Fields]>([
      ['an address at Google', () => ({ google_workspace_id: world.owner.email })],
      ['a word at Google', () => ({ google_workspace_id: 'me' })],
      ['nothing at Google', () => ({ google_workspace_id: '' })],
      ['a sign-in name at Microsoft', () => ({ microsoft_365_id: world.owner.email })],
      ['a number at Microsoft', () => ({ microsoft_365_id: '12345' })],
    ])('%s is not an account id', async (_what, body) => {
      const res = await refuses(body, [400, 'invalid_request']);
      expect(res.body.error.message).toMatch(/must be the (Google Workspace|Microsoft 365) account id .*, not an address\.$/);
      expect(vendors.calls).toEqual([]);
    });

    it('an id the vendor does not know', async () => {
      await refuses({ google_workspace_id: '99999999999999999999' }, [404, 'account_not_found']);
      await refuses({ microsoft_365_id: randomUUID() }, [404, 'account_not_found']);
      expect([keys('users.get'), keys('readAccount')]).toEqual([['99999999999999999999'], [expect.any(String)]]);
    });

    it('a vendor that does not answer, or is not connected', async () => {
      const account = world.accountAt(at('quiet'));
      vendors.unanswered.add(account.id);
      await refuses({ google_workspace_id: account.id }, [502, 'upstream_error']);
      const microsoft = vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: at('ms-quiet') });
      vendors.unanswered.add(microsoft.id);
      await refuses({ microsoft_365_id: microsoft.id }, [502, 'upstream_error']);
      vendors.clear();
      vendors.state.microsoftConnected = false;
      await refuses({ microsoft_365_id: microsoft.id }, [409, 'not_configured']);

      const saved = (await world.db.query('DELETE FROM gw_credentials WHERE organization_id = $1 RETURNING *', [org])).rows[0];
      try {
        await refuses({ google_workspace_id: account.id }, [409, 'not_configured']);
      } finally {
        await world.db.query(
          'INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain) VALUES ($1, $2, $3, $4)',
          [org, saved.service_account_key, saved.admin_email, saved.domain],
        );
      }
    });

    it('an account that belongs to, or has an address of, someone the actor may not change', async () => {
      await refuses({ google_workspace_id: world.owner.googleId }, [403, 'owner_only']);
      await refuses({ microsoft_365_id: world.owner.microsoftId.toUpperCase() }, [403, 'owner_only']);
      expect(vendors.calls).toEqual([]);

      const boss = await world.person('boss', { role: 'owner' });
      const target = await world.person('target');
      const alias = world.accountAt(target.email, { aliases: [boss.email] });
      await refuses({ google_workspace_id: alias.id, confirm_google_workspace_email: target.email }, [403, 'owner_only'], target);
      const second = world.accountAt(at('x'), { nonEditableAliases: [boss.email.toUpperCase()] });
      await refuses({ google_workspace_id: second.id, confirm_google_workspace_email: second.primaryEmail }, [403, 'owner_only']);
      for (const names of [
        { userPrincipalName: boss.email }, { userPrincipalName: at('y'), mail: boss.email },
        { userPrincipalName: at('z'), proxyAddresses: [`smtp:${boss.email}`] },
      ]) {
        const microsoft = vendors.addMicrosoft({ id: randomUUID(), ...names });
        await refuses({ microsoft_365_id: microsoft.id, confirm_microsoft_365_email: names.userPrincipalName }, [403, 'owner_only']);
      }
    });

    it('the actor\'s own account, and the admin Helios connects with', async () => {
      const own = world.accountAt(at('own'), { aliases: [world.admin.email] });
      await refuses({ google_workspace_id: own.id, confirm_google_workspace_email: own.primaryEmail }, [403, 'own_account']);
      await refuses({ google_workspace_id: world.connectedAdmin.id, confirm_google_workspace_email: world.workspaceAdmin }, [409, 'protected_admin']);
    });

    it('an account at another address is named, and linked once that address is confirmed', async () => {
      const target = await world.person('target');
      const account = world.accountAt(at('real'), { name: { fullName: 'Real Name' }, aliases: [at('other')] });
      const asked = await refuses({ google_workspace_id: account.id }, [409, 'account_confirmation_required'], target);
      expect(asked.body.error).toMatchObject({
        message: `This is the Google Workspace account ${account.primaryEmail} (Real Name), not ${target.email}. It also has the address ${account.aliases[0]}. ${confirmText('google_workspace')}`,
        details: {
          source: 'google_workspace', external_id: account.id, email: account.primaryEmail, display_name: 'Real Name',
          other_addresses: account.aliases, confirm_field: 'confirm_google_workspace_email',
        },
      });
      // Another address, or a plain "yes", confirms nothing.
      for (const wrong of [target.email, true, 'yes']) {
        await refuses({ google_workspace_id: account.id, confirm_google_workspace_email: wrong }, [409, 'account_confirmation_required'], target);
      }
      const res = await edit(world.admin, target, { google_workspace_id: account.id, confirm_google_workspace_email: account.primaryEmail.toUpperCase() });
      expect(res.status).toBe(200);
      expect((await world.db.query('SELECT external_id, email, platform_state FROM platform_accounts WHERE person_id = $1', [target.id])).rows)
        .toEqual([{ external_id: account.id, email: account.primaryEmail, platform_state: 'active' }]);
      expect(keys('users.update')).toEqual([account.id]);
    });

    it('an account at the person\'s address needs no confirmation, unless it has another person\'s address too', async () => {
      const target = await world.person('target');
      const plain = world.accountAt(target.email.toUpperCase());
      const microsoft = vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: target.email });
      const res = await edit(world.admin, target, { google_workspace_id: plain.id, microsoft_365_id: microsoft.id.toUpperCase() });
      expect(res.status).toBe(200);
      expect(await world.linksOf(target.id)).toEqual({ google_workspace: plain.id, microsoft_365: microsoft.id });

      vendors.clear();
      const other = await world.person('other');
      const shared = await world.person('shared');
      const account = world.accountAt(shared.email, { aliases: [other.email] });
      const asked = await refuses({ google_workspace_id: account.id }, [409, 'account_confirmation_required'], shared);
      expect(asked.body.error.message).toContain(`It also has the address ${other.email}. One of its addresses is another person's in Helios.`);
      expect((await edit(world.admin, shared, { google_workspace_id: account.id, confirm_google_workspace_email: shared.email })).status).toBe(200);
    });

    it('the link the person has, no value, and another field ask the vendor for nothing about the account', async () => {
      const linked = await world.person('linked', { google: true, microsoft: true });
      const before = await world.linksOf(linked.id);
      for (const body of [
        { google_workspace_id: linked.googleId }, { microsoft_365_id: linked.microsoftId.toUpperCase() },
        { google_workspace_id: null, microsoft_365_id: null }, { job_title_name: 'Clerk' },
      ] as Fields[]) {
        vendors.clear();
        expect((await edit(world.admin, linked, body)).status).toBe(200);
        expect(keys('readAccount')).toEqual([]);
        expect(keys('users.update')).toEqual([linked.googleId]);
        if (!('job_title_name' in body)) expect(keys('users.get')).toEqual([]);
        expect(await world.linksOf(linked.id)).toEqual(before);
      }
    });

    it('a person whose link on record is not an account id: nothing is sent, and the right account replaces it', async () => {
      const target = await world.person('target');
      await world.link(target, 'google_workspace', at('typed'));
      const res = await edit(world.admin, target, { job_title_name: 'Clerk' });
      expect(code(res)).toEqual([502, 'partially_applied']);
      const suspended = await request(app).patch(`${USERS}/${target.id}/status`).set(as(world.admin)).send({ status: 'suspended' });
      expect(code(suspended)).toEqual([502, 'upstream_error']);
      expect(code(await request(app).delete(`${USERS}/${target.id}`).set(as(world.admin)).send({ google_action: 'delete' }))).toEqual([409, 'not_linked']);
      expect(vendors.calls).toEqual([]);
      const account = world.accountAt(target.email);
      const held = (await world.linksOf(target.id)).google_workspace!;
      const asked = await refuses({ google_workspace_id: account.id, confirm_google_workspace_email: target.email }, [409, 'account_confirmation_required'], target);
      expect(asked.body.error.message).toContain(`This person is linked to ${held} now, and will no longer be.`);
      expect((await edit(world.admin, target, { google_workspace_id: account.id, confirm_google_workspace_email: target.email, confirm_link_changes: [held] })).status).toBe(200);
      expect(await world.linksOf(target.id)).toEqual({ google_workspace: account.id });
    });

    it('editing it is an administrator\'s', async () => {
      const target = await world.person('target');
      expect(code(await edit(world.technician, target, { google_workspace_id: world.accountAt(target.email).id }))).toEqual([403, 'forbidden']);
      expect(await world.linksOf(target.id)).toEqual({});
    });
  });

  describe('correcting a link', () => {
    type Source = 'google_workspace' | 'microsoft_365';
    const FIELDS = {
      google_workspace: { id: 'google_workspace_id', confirm: 'confirm_google_workspace_email', name: 'Google Workspace' },
      microsoft_365: { id: 'microsoft_365_id', confirm: 'confirm_microsoft_365_email', name: 'Microsoft 365' },
    } as const;
    const SOURCES: Source[] = ['google_workspace', 'microsoft_365'];
    const accountOf = (source: Source, address: string, others: string[] = []) => (source === 'google_workspace'
      ? world.accountAt(address, { aliases: others }).id
      : vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: address, proxyAddresses: others.map((a) => `smtp:${a}`) }).id);
    /** Every link in the organization: who is linked to what. */
    const allLinks = async () => (await world.db.query(
      'SELECT source, external_id, person_id FROM platform_accounts WHERE organization_id = $1 AND person_id IS NOT NULL ORDER BY source, external_id', [org],
    )).rows;
    const heldBy = async (source: Source, id: string) => (await world.db.query(
      'SELECT person_id FROM platform_accounts WHERE source = $1 AND lower(external_id) = lower($2) AND person_id IS NOT NULL', [source, id],
    )).rows.map((r: { person_id: string }) => r.person_id);
    /** Asks for the change with everything confirmed but `changes`: refused, and nothing is different. */
    async function asked(person: TestPerson, body: Fields, expected: [number, string] = [409, 'account_confirmation_required']) {
      const before = await allLinks();
      const res = await edit(world.admin, person, body);
      expect(code(res)).toEqual(expected);
      expect(await allLinks()).toEqual(before);
      expect(vendors.changes()).toEqual([]);
      return res.body.error;
    }

    it.each(SOURCES)('%s: another account replaces the one the person has, once both are confirmed', async (source) => {
      const { id, confirm, name } = FIELDS[source];
      const person = await world.person('wrong', { google: true, microsoft: true });
      const before = await world.linksOf(person.id);
      const right = accountOf(source, person.email.replace('wrong', 'right'));
      const address = person.email.replace('wrong', 'right');
      const error = await asked(person, { [id]: right, [confirm]: address });
      expect(error.message).toBe(`This is the ${name} account ${address} (Stand In), not ${person.email}. `
        + `This person is linked to ${person.email} (Stand In) now, and will no longer be. ${confirmText(source)}`);
      expect(error.details).toEqual({
        source, external_id: right, email: address, display_name: 'Stand In', other_addresses: [], confirm_field: confirm, account_suspended: false,
        replaces: { external_id: before[source], email: person.email, display_name: 'Stand In' }, confirm_link_changes: [before[source]],
      });
      for (const changes of [[], ['yes'], [right], before[source], [person.id]]) {
        await asked(person, { [id]: right, [confirm]: address, confirm_link_changes: changes });
      }
      await asked(person, { [id]: right, confirm_link_changes: [before[source]] });

      expect((await edit(world.admin, person, { [id]: right, [confirm]: address, confirm_link_changes: [before[source]] })).status).toBe(200);
      expect(await world.linksOf(person.id)).toEqual({ ...before, [source]: right });
      expect(await heldBy(source, before[source]!)).toEqual([]);
    });

    it.each(SOURCES)('%s: an account moves to this person from the one who has it, also a deleted one', async (source) => {
      const { id, confirm, name } = FIELDS[source];
      for (const state of ['there', 'deleted here', 'deleted there'] as const) {
        const [holder, person] = [await world.person('holder', { google: true, microsoft: true }), await world.person('person')];
        const held = await world.linksOf(holder.id);
        if (state === 'deleted here') await world.db.query('UPDATE people SET deleted_at = now() WHERE id = $1', [holder.id]);
        if (state === 'deleted there') await world.db.query(`UPDATE platform_accounts SET platform_state = 'deleted' WHERE person_id = $1 AND source = $2`, [holder.id, source]);
        vendors.clear();
        const error = await asked(person, { [id]: held[source], [confirm]: holder.email });
        expect(error.message).toBe(`This is the ${name} account ${holder.email} (Stand In), not ${person.email}. `
          + `holder Test (${state === 'deleted here' ? 'deleted in Helios' : holder.email}) is linked to it now, and will no longer be. ${confirmText(source)}`);
        expect(error.details).toMatchObject({
          taken_from: [{ id: holder.id, name: 'holder Test', email: holder.email, deleted_at: state === 'deleted here' ? expect.any(String) : null }], confirm_link_changes: [holder.id],
        });
        expect((await edit(world.admin, person, { [id]: held[source], [confirm]: holder.email, confirm_link_changes: [holder.id] })).status).toBe(200);
        expect(await world.linksOf(person.id)).toEqual({ [source]: held[source] });
        expect(await heldBy(source, held[source]!)).toEqual([person.id]);
      }
    });

    it('two people swap: both links and both holders are confirmed, and the audit log has the old and new ids', async () => {
      const [ann, bob] = [await world.person('ann', { google: true }), await world.person('bob', { google: true })];
      const error = await asked(ann, { google_workspace_id: bob.googleId });
      expect(error.details.confirm_link_changes).toEqual([ann.googleId, bob.id]);
      expect(error.message).toContain(`bob Test (${bob.email}) is linked to it now, and will no longer be. This person is linked to ${ann.email} (Stand In) now, and will no longer be.`);
      for (const part of [[ann.googleId], [bob.id]]) {
        await asked(ann, { google_workspace_id: bob.googleId, confirm_google_workspace_email: bob.email, confirm_link_changes: part });
      }
      expect((await edit(world.admin, ann, {
        google_workspace_id: bob.googleId, confirm_google_workspace_email: bob.email, confirm_link_changes: error.details.confirm_link_changes,
      })).status).toBe(200);
      expect([await world.linksOf(ann.id), await world.linksOf(bob.id)]).toEqual([{ google_workspace: bob.googleId }, {}]);
      const rows = (await world.db.query(
        `SELECT action, outcome, changes_before, changes_after FROM audit_logs WHERE target_id = $1 AND action LIKE 'person.linked_account.update%' ORDER BY action DESC`, [ann.id],
      )).rows;
      const before = { source: 'google_workspace', external_id: ann.googleId, linked_person_ids: [bob.id] };
      expect(rows).toEqual([
        expect.objectContaining({ action: 'person.linked_account.update.requested', changes_before: before }),
        expect.objectContaining({
          action: 'person.linked_account.update', outcome: 'success', changes_before: before,
          changes_after: expect.objectContaining({ source: 'google_workspace', external_id: bob.googleId, linked_person_ids: [ann.id] }),
        }),
      ]);
    });

    it('nothing is asked for less because the account is at the person\'s own address', async () => {
      const person = await world.person('moved', { google: true });
      const own = vendors.google.get(person.googleId)!;
      own.primaryEmail = at('elsewhere');
      const right = world.accountAt(person.email);
      const error = await asked(person, { google_workspace_id: right.id });
      expect(error.message).toBe(`This is the Google Workspace account ${person.email} (Stand In). This person is linked to ${own.primaryEmail} (Stand In) now, and will no longer be. ${confirmText('google_workspace')}`);
    });

    it.each(SOURCES)('%s: everyone it concerns is under the target rule, and a refusal names nobody', async (source) => {
      const { id, confirm } = FIELDS[source];
      const boss = await world.person('boss', { role: 'owner' });
      const bossName = new RegExp(`boss|${boss.email}`, 'i');
      const free = () => accountOf(source, at('free'));
      const refused = async (person: TestPerson, body: Fields) => {
        const error = await asked(person, body, [403, 'owner_only']);
        expect(error.message).not.toMatch(bossName);
        expect(error.details).toBeUndefined();
      };
      // The holder, there or deleted.
      const bosses = accountOf(source, at('b'));
      await world.link(boss, source, bosses);
      const person = await world.person('person');
      await refused(person, { [id]: bosses, confirm_link_changes: [boss.id] });
      await world.db.query('UPDATE people SET deleted_at = now() WHERE id = $1', [boss.id]);
      await refused(person, { [id]: bosses, confirm_link_changes: [boss.id] });
      await world.db.query('UPDATE people SET deleted_at = NULL WHERE id = $1', [boss.id]);
      // Someone the account that is let go names, at the vendor or on record.
      const lets = await world.person('lets');
      const address = at('old');
      const old = accountOf(source, address, [boss.email]);
      await world.link(lets, source, old);
      await refused(lets, { [id]: free(), confirm_link_changes: [old] });
      if (source === 'google_workspace') vendors.google.delete(old); else vendors.microsoft.delete(old);
      await world.db.query('UPDATE platform_accounts SET email = $2 WHERE external_id = $1', [old, boss.email]);
      await refused(lets, { [id]: free(), confirm_link_changes: [old] });
      // An owner may; the account the vendor no longer has is named as it is on record.
      const right = accountOf(source, at('right'));
      const said = await edit(world.owner, lets, { [id]: right });
      expect(said.body.error.message).toContain(`This person is linked to ${boss.email} now`);
      expect((await edit(world.owner, lets, { [id]: right, [confirm]: said.body.error.details.email, confirm_link_changes: [old] })).status).toBe(200);
      expect(await world.linksOf(lets.id)).toEqual({ [source]: right });
      // The person themself, and the caller's own account.
      expect(code(await edit(world.admin, boss, { [id]: free(), confirm_link_changes: [bosses] }))).toEqual([403, 'owner_only']);
    });

    it('the caller\'s own account is not moved to someone else', async () => {
      const second = await world.person('second', { google: true, role: 'admin' });
      const person = await world.person('person');
      const res = await edit(second, person, { google_workspace_id: second.googleId, confirm_google_workspace_email: second.email, confirm_link_changes: [second.id] });
      expect(code(res)).toEqual([403, 'own_account']);
      expect(await world.linksOf(second.id)).toEqual({ google_workspace: second.googleId });
    });

    it('when the vendor does not answer for the account that is let go, nothing is saved', async () => {
      const person = await world.person('person', { google: true });
      const right = world.accountAt(at('right'));
      vendors.unanswered.add(person.googleId);
      const error = await asked(person, { google_workspace_id: right.id, confirm_google_workspace_email: right.primaryEmail, confirm_link_changes: [person.googleId] }, [502, 'upstream_error']);
      expect(error.message).toBe('Helios could not look up the Google Workspace account this person is linked to now. Nothing was saved. Try again.');
    });

    it('a person being created can take an account over', async () => {
      const holder = await world.person('holder', { google: true });
      const body = { email: at('hire'), google_workspace_id: holder.googleId, confirm_google_workspace_email: holder.email };
      expect(code(await newPerson(body))).toEqual([409, 'account_confirmation_required']);
      const res = await newPerson({ ...body, confirm_link_changes: [holder.id] });
      expect(res.status).toBe(201);
      expect(await heldBy('google_workspace', holder.googleId)).toEqual([res.body.data.id]);
      const audit = (await world.db.query(
        `SELECT target_id, changes_after FROM audit_logs WHERE action = 'person.linked_account.update' AND target_id = $1`, [res.body.data.id],
      )).rows;
      expect(audit).toEqual([{ target_id: res.body.data.id, changes_after: expect.objectContaining({ source: 'google_workspace', external_id: holder.googleId, linked_person_ids: [res.body.data.id] }) }]);
    });

    describe('storing it', () => {
      const store = async (person: TestPerson, externalId: string, was: { replaces?: string; takenFrom?: string[] } = {}, source: Source = 'google_workspace') => {
        const { storeAccountLink } = await import('../../lib/account-link.js');
        const { db } = await import('../../database/connection.js');
        return db.inTransaction(() => storeAccountLink(org, person.id, { source, externalId, email: person.email, replaces: was.replaces ?? null, takenFrom: was.takenFrom ?? [], suspends: false }));
      };

      it('only while the links are what was confirmed; nothing is let go otherwise', async () => {
        const [first, second, third] = [await world.person('first', { google: true }), await world.person('second', { google: true }), await world.person('third')];
        const before = await allLinks();
        const free = '123456';
        await expect(store(third, first.googleId)).rejects.toMatchObject({ linkCode: 'account_linked_elsewhere' });
        await expect(store(third, first.googleId, { takenFrom: [second.id] })).rejects.toMatchObject({ linkCode: 'account_linked_elsewhere' });
        await expect(store(first, free)).rejects.toMatchObject({ linkCode: 'already_linked' });
        await expect(store(first, free, { replaces: second.googleId })).rejects.toMatchObject({ linkCode: 'already_linked' });
        await expect(store(first, second.googleId, { replaces: first.googleId })).rejects.toMatchObject({ linkCode: 'account_linked_elsewhere' });
        expect(await allLinks()).toEqual(before);
        await store(third, free);
        await store(third, free);
        expect(await world.linksOf(third.id)).toEqual({ google_workspace: free });
      });

      it('an account on record twice, its id written two ways, ends with one person', async () => {
        const [first, second, third] = [await world.person('first'), await world.person('second'), await world.person('third')];
        const id = randomUUID();
        await world.link(first, 'microsoft_365', id.toUpperCase());
        await world.link(second, 'microsoft_365', id);
        await store(third, id, { takenFrom: [first.id, second.id] }, 'microsoft_365');
        expect(await heldBy('microsoft_365', id)).toEqual([third.id]);
      });

      it('one at a time in an organization: the next waits until the first is saved', async () => {
        const { storeAccountLink } = await import('../../lib/account-link.js');
        const { db } = await import('../../database/connection.js');
        const [first, second] = [await world.person('first'), await world.person('second')];
        const done: string[] = [];
        let next: Promise<unknown> = Promise.resolve();
        await db.transaction(async (client) => {
          await storeAccountLink(org, first.id, { source: 'google_workspace', externalId: '810001', email: first.email, replaces: null, takenFrom: [], suspends: false }, client);
          next = store(second, '810002').then(() => done.push('second'));
          const waits = async () => (await world.db.query(
            `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
          )).rows.length > 0;
          while (!done.length && !(await waits())) await new Promise((r) => setTimeout(r, 20));
          done.push('first');
        });
        await next;
        expect(done).toEqual(['first', 'second']);
        expect([await world.linksOf(first.id), await world.linksOf(second.id)]).toEqual([{ google_workspace: '810001' }, { google_workspace: '810002' }]);
      });

      it('requests at the same time: one account never has two people, and a person never two accounts', async () => {
        for (let round = 0; round < 6; round++) {
          const [ann, bob, cat] = [await world.person('ann', { google: true }), await world.person('bob', { google: true }), await world.person('cat')];
          const free = String(700000 + round);
          const outcomes = await Promise.allSettled([
            store(ann, bob.googleId, { replaces: ann.googleId, takenFrom: [bob.id] }),
            store(bob, ann.googleId, { replaces: bob.googleId, takenFrom: [ann.id] }),
            store(cat, ann.googleId, { takenFrom: [ann.id] }),
            store(cat, free),
            store(ann, free, { replaces: ann.googleId }),
          ]);
          for (const o of outcomes) if (o.status === 'rejected') expect(o.reason).toMatchObject({ linkCode: expect.stringMatching(/^(already_linked|account_linked_elsewhere)$/) });
          expect(outcomes.some((o) => o.status === 'fulfilled')).toBe(true);
          const links = (await allLinks()).filter((l: { source: string }) => l.source === 'google_workspace');
          const mine = links.filter((l: { person_id: string }) => [ann.id, bob.id, cat.id].includes(l.person_id));
          expect(new Set(mine.map((l: { person_id: string }) => l.person_id)).size).toBe(mine.length);
          expect(new Set(links.map((l: { external_id: string }) => l.external_id)).size).toBe(links.length);
        }
      });
    });
  });

  describe('creating a person with a link', () => {
    const found = async (email: string) => (await world.db.query('SELECT id FROM people WHERE email = $1', [email])).rows[0]?.id as string | undefined;

    it('checks the account first and creates nobody when it is refused', async () => {
      const email = at('hire');
      const other = world.accountAt(at('someone'));
      const refusals: Array<[Fields, [number, string]]> = [
        [{ google_workspace_id: world.owner.email }, [400, 'invalid_request']],
        [{ google_workspace_id: '99999999999999999999' }, [404, 'account_not_found']],
        [{ google_workspace_id: world.owner.googleId }, [403, 'owner_only']],
        [{ microsoft_365_id: world.owner.microsoftId }, [403, 'owner_only']],
        [{ google_workspace_id: world.connectedAdmin.id }, [409, 'protected_admin']],
        [{ google_workspace_id: other.id }, [409, 'account_confirmation_required']],
        [{ google_workspace_id: other.id, create_in_google: true }, [400, 'invalid_request']],
        [{ microsoft_365_id: randomUUID(), create_in_microsoft: true }, [400, 'invalid_request']],
      ];
      for (const [body, expected] of refusals) expect(code(await newPerson({ email, ...body }))).toEqual(expected);
      expect(await found(email)).toBeUndefined();
      expect(vendors.changes()).toEqual([]);
    });

    it('stores the checked account', async () => {
      const email = at('hire');
      const google = world.accountAt(email);
      const microsoft = vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: at('hire.ms') });
      const res = await newPerson({
        email, google_workspace_id: google.id, microsoft_365_id: microsoft.id, confirm_microsoft_365_email: microsoft.userPrincipalName,
      });
      expect(res.status).toBe(201);
      expect(await world.linksOf((await found(email))!)).toEqual({ google_workspace: google.id, microsoft_365: microsoft.id });
      expect(vendors.changes()).toEqual([]);
    });

    it('a link field asks for admin:full, as on an edit', async () => {
      const role = (await world.db.query(`INSERT INTO roles (organization_id, name) VALUES ($1, 'Hiring') RETURNING id`, [org])).rows[0].id;
      await world.db.query(`INSERT INTO role_permissions (role_id, permission) SELECT $1, unnest(ARRAY['people:read', 'people:write', 'passwords:write'])`, [role]);
      const hiring = await world.person('hiring');
      await world.db.query('INSERT INTO account_roles (account_id, role_id, granted_by) VALUES ($1, $2, $3)', [hiring.id, role, world.owner.id]);
      const person = () => ({ email: at('hire'), first_name: 'New', last_name: 'Person', password: 'password-1' });
      for (const body of [{ google_workspace_id: world.accountAt(at('free')).id }, { microsoft_365_id: randomUUID() }] as Fields[]) {
        const res = await post(hiring, 'organization/users', { ...person(), ...body });
        expect([res.status, res.body.error.details]).toEqual([403, expect.objectContaining({ permission: 'admin:full' })]);
      }
      expect(vendors.calls).toEqual([]);
      expect((await post(hiring, 'organization/users', person())).status).toBe(201);
    });

    it('needs people:write and passwords:write', async () => {
      expect(code(await post(world.technician, 'organization/users', {
        email: at('hire'), first_name: 'A', last_name: 'B', password: 'password-1', google_workspace_id: '1',
      }))).toEqual([403, 'forbidden']);
    });
  });

  describe('making a Google account for a person', () => {
    const make = (person: string, email: string) => post(world.admin, 'google-workspace/users', { person_id: person, email, first_name: 'A', last_name: 'B' });

    it('the person is checked before Google is asked', async () => {
      const linked = await world.person('linked', { google: true });
      expect(code(await make(randomUUID(), at('new')))).toEqual([404, 'not_found']);
      expect(code(await make(linked.id, at('new')))).toEqual([409, 'already_linked']);
      expect(code(await make((await world.person('plain')).id, world.owner.email))).toEqual([403, 'owner_only']);
      const boss = await world.person('boss', { role: 'owner' });
      expect(code(await make(boss.id, at('new')))).toEqual([403, 'owner_only']);
      expect(vendors.changes()).toEqual([]);
    });

    it('makes and links it', async () => {
      const person = await world.person('person');
      const res = await make(person.id, person.email);
      expect([res.status, res.body.data.linked_to_person]).toEqual([201, true]);
      expect(await world.linksOf(person.id)).toEqual({ google_workspace: res.body.data.google_workspace_id });
    });
  });

  describe('acting on the linked account', () => {
    /** A person whose address in Helios is an alias of the owner's Google account. */
    async function sharesAddress(): Promise<TestPerson & { primary: string }> {
      const person = await world.person('sharing', { google: true });
      const alias = at('alias');
      vendors.google.get(world.owner.googleId)!.aliases.push(alias);
      await world.db.query('UPDATE people SET email = $2 WHERE id = $1', [person.id, alias]);
      return { ...person, email: alias, primary: person.email };
    }

    it('block: every step carries the account\'s id, or its primary address where Google takes only an address', async () => {
      const person = await sharesAddress();
      const [receiver, delegate] = [await world.person('receiver', { google: true }), await world.person('delegate', { google: true })];
      const res = await post(world.admin, `organization/users/${person.id}/block`, {
        delegate_to: delegate.email, data_transfer: { enabled: true, transfer_to: receiver.email, items: ['drive'] },
      });
      expect(res.status).toBe(200);
      const user = `admin/directory/v1/users/${person.googleId}`;
      expect(proxied()).toEqual([
        `PATCH ${user}`, `POST ${user}/signOut`, `GET ${user}/asps`, `DELETE ${user}/asps/7`, `GET ${user}/tokens`, `DELETE ${user}/tokens/client-1`,
        // Without an address to act as, Google acts as the account Helios connects with: it is read first.
        `GET admin/directory/v1/users/${world.connectedAdmin.primaryEmail}`,
        // Gmail takes an address only, so it is read whose it is.
        `GET admin/directory/v1/users/${person.primary}`,
        `POST gmail/v1/users/${person.primary}/settings/delegates`, 'POST admin/datatransfer/v1/transfers',
      ]);
      expect(vendors.calls.find((c) => c.method.endsWith('/transfers'))!.args).toMatchObject({ oldOwnerUserId: person.googleId, newOwnerUserId: receiver.googleId });
      expect(keys('members.delete')).toEqual([person.googleId]);
      expect(await world.statusOf(person.id)).toBe('suspended');
      expect(JSON.stringify(vendors.calls)).not.toContain(person.email);
    });

    it('block: the admin Helios connects with is refused and nothing changes', async () => {
      const person = await world.person('it');
      await world.link(person, 'google_workspace', world.connectedAdmin.id);
      const res = await post(world.admin, `organization/users/${person.id}/block`);
      expect(code(res)).toEqual([409, 'protected_admin']);
      expect(await world.statusOf(person.id)).toBe('active');
      expect(vendors.changes()).toEqual([]);
      await world.db.query('DELETE FROM platform_accounts WHERE person_id = $1', [person.id]);
    });

    it('block: when Google does not answer for the account, Helios blocks and says no Google step ran', async () => {
      for (const gone of [false, true]) {
        const person = await world.person('leaver', { google: true });
        if (gone) vendors.google.delete(person.googleId); else vendors.unanswered.add(person.googleId);
        const res = await post(world.admin, `organization/users/${person.id}/block`);
        expect(code(res)).toEqual([502, 'upstream_error']);
        expect(res.body.error.details.failed_steps).toEqual(['password_reset', 'sessions_signed_out', 'asps_revoked', 'tokens_revoked', 'groups_removed']);
        expect(await world.statusOf(person.id)).toBe('suspended');
        expect(vendors.changes()).toEqual([]);
      }
    });

    it('licences and group members', async () => {
      const person = await sharesAddress();
      const licence = `${USERS}/${person.id}/google-license`;
      expect((await request(app).get(licence).set(as(world.admin))).body.data.licenses).toEqual([expect.objectContaining({ sku_id: '1010020027' })]);
      expect((await request(app).put(licence).set(as(world.admin)).send({ sku_id: '1010020028' })).status).toBe(200);
      expect((await request(app).delete(licence).set(as(world.admin)).send({ sku_id: '1010020028' })).status).toBe(200);
      const changed = vendors.calls.filter((c) => /^licenseAssignments\.(update|insert|patch|delete)$/.test(c.method));
      expect(changed.map((c) => [c.method, c.args.userId])).toEqual([
        ['licenseAssignments.update', person.primary], ['licenseAssignments.delete', person.primary],
      ]);

      const group = (await world.db.query(
        `INSERT INTO groups (organization_id, name, email, external_source, external_id) VALUES ($1, $2, $3, 'google_workspace', $2) RETURNING id`,
        [org, `g-${randomUUID().slice(0, 8)}`, at('group')],
      )).rows[0].id;
      const members = `/api/v1/organization/groups/${group}/members`;
      const add = (id: string) => request(app).post(members).set(as(world.technician)).send({ userId: id });
      expect((await add(person.id)).status).toBe(201);
      expect((await request(app).delete(`${members}/${person.id}`).set(as(world.admin))).status).toBe(204);
      expect([keys('members.insert'), keys('members.delete')]).toEqual([[person.primary], [person.googleId]]);

      // Not linked: the address on file, under the target rule.
      vendors.clear();
      const outside = await world.person('outside');
      expect((await add(outside.id)).status).toBe(201);
      expect(keys('members.insert')).toEqual([outside.email]);
      const boss = await world.person('unlinked');
      await world.db.query('UPDATE people SET email = $2 WHERE id = $1', [boss.id, at('moved')]);
      await world.db.query('UPDATE platform_accounts SET email = (SELECT email FROM people WHERE id = $2) WHERE external_id = $1', [world.owner.googleId, boss.id]);
      expect((await add(boss.id)).status).toBe(502);
      expect(keys('members.insert')).toEqual([outside.email]);

      // A link on record that is not an account id: neither it nor the address is sent.
      vendors.clear();
      const typed = await world.person('typed');
      await world.link(typed, 'google_workspace', world.owner.email);
      const refused = await add(typed.id);
      expect([refused.status, refused.body.error.message]).toEqual([502, expect.stringContaining('is not an account id. Link the account again.')]);
      await world.db.query(`INSERT INTO group_members (group_id, person_id, membership_source) VALUES ($1, $2, 'synced')`, [group, typed.id]);
      expect((await request(app).delete(`${members}/${typed.id}`).set(as(world.admin))).status).toBe(502);
      expect(vendors.calls).toEqual([]);
    });

    it('a difference between Helios and Google: Helios\'s value goes to the account by its id, and nowhere when what is on record is no id', async () => {
      const difference = async (person: TestPerson) => (await world.db.query(
        `INSERT INTO user_field_drift (organization_id, user_id, platform, field, helios_value, platform_value, owner)
         VALUES ($1, $2, 'google', 'department', 'Sales', 'Support', 'helios') RETURNING id`, [org, person.id],
      )).rows[0].id;
      const keep = (id: string) => post(world.admin, `organization/field-drift/${id}/resolve`, { keep: 'helios' });
      const linked = await sharesAddress();
      expect((await keep(await difference(linked))).status).toBe(200);
      expect(keys('users.update')).toEqual([linked.googleId]);

      vendors.clear();
      const typed = await world.person('typed');
      await world.link(typed, 'google_workspace', world.owner.email.toUpperCase());
      const id = await difference(typed);
      const res = await keep(id);
      expect([res.status, res.body.error.message]).toEqual([409, 'The account Helios has on record for this person is not an account id. Link the account again. Nothing was changed.']);
      expect(vendors.calls).toEqual([]);
      expect((await world.db.query('SELECT resolved_at FROM user_field_drift WHERE id = $1', [id])).rows).toEqual([{ resolved_at: null }]);
    });

    it('transfer: from a person the actor may change, to anyone else in the organization with a linked account', async () => {
      const [from, to, unlinked, gone] = [
        await world.person('from', { google: true }), await world.person('to', { google: true }), await world.person('unlinked'), await world.person('gone', { google: true }),
      ];
      await world.db.query('UPDATE people SET deleted_at = now() WHERE id = $1', [gone.id]);
      const transfer = (source: TestPerson, named: string, actor = world.admin) =>
        post(actor, `organization/users/${source.id}/transfer`, { to_person_id: named, applications: ['drive'] });
      const block = (source: TestPerson, named: string) =>
        post(world.admin, `organization/users/${source.id}/block`, { data_transfer: { enabled: true, transfer_to: named, items: ['drive'] } });
      for (const send of [transfer, block]) {
        for (const nobody of [randomUUID(), 'someone@elsewhere.example', gone.id, gone.email]) expect(code(await send(from, nobody))).toEqual([404, 'not_found']);
        for (const wrong of [unlinked.id, from.id, from.email]) expect(code(await send(from, wrong))).toEqual([400, 'invalid_request']);
      }
      expect(code(await transfer(unlinked, to.id))).toEqual([400, 'invalid_request']);
      // The person the data comes from is judged; the technician role does not hold data_transfers:write.
      expect(code(await transfer(world.owner, to.id))).toEqual([403, 'owner_only']);
      const technician = await transfer(from, world.owner.id, world.technician);
      expect([technician.status, technician.body.error.details]).toEqual([403, expect.objectContaining({ permission: 'data_transfers:write' })]);
      expect(await world.statusOf(from.id)).toBe('active');
      expect(vendors.calls).toEqual([]);
      const moved = () => vendors.changes().filter((c) => c.args?.newOwnerUserId).map((c) => [c.args.oldOwnerUserId, c.args.newOwnerUserId]);
      for (const receiver of [to, world.owner]) {
        for (const named of [receiver.id, receiver.email]) {
          vendors.clear();
          const res = await transfer(from, named);
          expect([res.status, res.body.data]).toEqual([200, expect.objectContaining({ source_email: from.email, target_email: receiver.email, status: 'initiated' })]);
          expect(moved()).toEqual([[from.googleId, receiver.googleId]]);
        }
      }
      vendors.clear();
      expect((await block(from, world.owner.email)).status).toBe(200);
      expect(moved()).toEqual([[from.googleId, world.owner.googleId]]);
      expect(await world.statusOf(from.id)).toBe('suspended');
    });

    describe('moving reports', () => {
      const one = (_report: string, to: string | null) => ({ mode: 'all_to_one', target_manager_id: to });
      const each = (report: string, to: string | null) => ({ mode: 'individual', assignments: [{ report_id: report, new_manager_id: to }] });
      /** The three routes that move reports, each as someone whose role allows it. */
      const ways: Array<[string, () => TestPerson, (manager: TestPerson, body: object) => request.Test]> = [
        ['reassign-reports, a technician', () => world.technician, (m, body) => request(app).post(`${USERS}/${m.id}/reassign-reports`).send(body)],
        ['reassign-reports, an administrator', () => world.admin, (m, body) => request(app).post(`${USERS}/${m.id}/reassign-reports`).send(body)],
        ['suspend', () => world.admin, (m, body) => request(app).patch(`${USERS}/${m.id}/status`).send({ status: 'suspended', reassign_reports: body })],
        ['delete', () => world.admin, (m, body) => request(app).delete(`${USERS}/${m.id}`).send({ reassign_reports: body })],
      ];
      const reportsTo = (report: TestPerson, manager: TestPerson) => world.db.query('UPDATE people SET reports_to_id = $2 WHERE id = $1', [report.id, manager.id]);
      const managerOf = async (report: TestPerson) => (await world.db.query('SELECT reports_to_id FROM people WHERE id = $1', [report.id])).rows[0].reports_to_id;

      it.each(ways)('%s: the new manager is anyone in the organization, an owner too', async (_name, actor, send) => {
        const gone = await world.person('gone');
        await world.db.query('UPDATE people SET deleted_at = now() WHERE id = $1', [gone.id]);
        for (const body of [one, each]) {
          for (const next of [await world.person('next'), world.owner]) {
            const [manager, report] = [await world.person('manager'), await world.person('report')];
            await reportsTo(report, manager);
            for (const nobody of [randomUUID(), next.email, gone.id]) {
              expect(code(await send(manager, body(report.id, nobody)).set(as(actor())))).toEqual([404, 'not_found']);
            }
            await send(manager, body(report.id, manager.id)).set(as(actor()));
            expect([await managerOf(report), await world.statusOf(manager.id)]).toEqual([manager.id, 'active']);
            const res = await send(manager, body(report.id, next.id)).set(as(actor()));
            expect([res.status, await managerOf(report)]).toEqual([200, next.id]);
          }
        }
      });

      it.each(ways)('%s: a report the actor may not change stays where they are', async (_name, actor, send) => {
        const [manager, next, second] = [await world.person('manager'), await world.person('next'), await world.person('second', { role: 'owner' })];
        await reportsTo(second, manager);
        for (const body of [one, each]) {
          const res = await send(manager, body(second.id, next.id)).set(as(actor()));
          expect(code(res)).toEqual([403, 'owner_only']);
          expect(res.body.error).toMatchObject({
            message: 'second Test is one of the reports, and you cannot change them: an owner has to move them. Nothing was changed.', details: { report_id: second.id },
          });
          expect([await managerOf(second), await world.statusOf(manager.id)]).toEqual([manager.id, 'active']);
        }
      });

      it('a report can be left without a manager', async () => {
        const [manager, report] = [await world.person('manager'), await world.person('report')];
        await reportsTo(report, manager);
        expect((await post(world.technician, `organization/users/${manager.id}/reassign-reports`, each(report.id, null))).body.data.reassigned_count).toBe(1);
        expect(await managerOf(report)).toBeNull();
      });
    });
  });

  describe('restoring a person whose address has a newer Google account', () => {
    const restore = (person: TestPerson) => request(app).patch(`${USERS}/${person.id}/restore`).set(as(world.admin)).send({ if_google_gone: 'link_existing' });
    async function removed(): Promise<TestPerson> {
      const person = await world.person('returning', { google: true });
      expect((await request(app).delete(`${USERS}/${person.id}`).set(as(world.admin)).send({ google_action: 'keep' })).status).toBe(200);
      vendors.google.delete(person.googleId);
      return person;
    }

    it('links the newer account once it is checked', async () => {
      const person = await removed();
      const newer = world.accountAt(person.email);
      expect((await restore(person)).status).toBe(200);
      expect(await world.linksOf(person.id)).toEqual({ google_workspace: newer.id });
    });

    it('refuses one that has an owner\'s address too, and leaves the person deleted', async () => {
      const person = await removed();
      const ownersOwn = at('owners');
      await world.db.query('UPDATE platform_accounts SET email = $2 WHERE external_id = $1', [world.owner.googleId, ownersOwn]);
      world.accountAt(person.email, { aliases: [ownersOwn] });
      expect(code(await restore(person))).toEqual([403, 'owner_only']);
      expect((await world.db.query('SELECT deleted_at FROM people WHERE id = $1', [person.id])).rows[0].deleted_at).not.toBeNull();
    });
  });

  describe('the directory syncs', () => {
    it('Google: an account whose addresses belong to two people is linked to neither, and the reply names it', async () => {
      const [first, second, alone] = [await world.person('first'), await world.person('second'), await world.person('alone')];
      const both = world.accountAt(first.email, { aliases: [second.email] });
      const plain = world.accountAt(alone.email, { aliases: [at('unknown')] });
      // A small directory: a sync takes its time for each account of the tests before this one.
      for (const id of [...vendors.google.keys()]) if (![both.id, plain.id, world.connectedAdmin.id].includes(id)) vendors.google.delete(id);
      const res = await post(world.admin, 'google-workspace/sync-now', { organization_id: org });
      expect(res.status).toBe(200);
      expect(res.body.data.not_linked).toContain(first.email);
      expect(res.body.data.not_linked).not.toContain(alone.email);
      expect([await world.linksOf(first.id), await world.linksOf(second.id), await world.linksOf(alone.id)]).toEqual([{}, {}, { google_workspace: plain.id }]);

      // The administrator links it; the next sync leaves it there and knows the account by its alias.
      expect((await edit(world.admin, first, { google_workspace_id: both.id, confirm_google_workspace_email: first.email })).status).toBe(200);
      const again = await post(world.admin, 'google-workspace/sync-now', { organization_id: org });
      expect(again.body.data.not_linked).not.toContain(first.email);
      expect(await world.linksOf(first.id)).toEqual({ google_workspace: both.id });
      const { targetFacts } = await import('../../lib/account-guard.js');
      expect((await targetFacts(world.admin.id, second.email)).map((f) => f.personId).sort()).toEqual([first.id, second.id].sort());
    });

    it('a listing read through the Google proxy: the same', async () => {
      const [first, second, alone] = [await world.person('first'), await world.person('second'), await world.person('alone')];
      world.accountAt(first.email, { nonEditableAliases: [second.email] });
      const plain = world.accountAt(alone.email);
      expect((await request(app).get('/api/v1/google/admin/directory/v1/users').set(as(world.admin))).status).toBe(200);
      for (let i = 0; i < 100 && !(await world.linksOf(alone.id)).google_workspace; i++) await new Promise((r) => setTimeout(r, 100));
      expect([await world.linksOf(first.id), await world.linksOf(second.id), await world.linksOf(alone.id)]).toEqual([{}, {}, { google_workspace: plain.id }]);
    });

    it('Microsoft: the same, by sign-in name, mail and proxy addresses', async () => {
      const { userSyncService } = await import('../../services/user-sync.service.js');
      const [first, second, third] = [await world.person('first'), await world.person('second'), await world.person('third')];
      const cache = (id: string, upn: string, email: string, proxies: string[] = []) => world.db.query(
        `INSERT INTO ms_synced_users (organization_id, ms_id, upn, email, display_name, is_account_enabled, raw_data) VALUES ($1, $2, $3, $4, 'X', true, $5)`,
        [org, id, upn, email, JSON.stringify({ proxyAddresses: proxies })],
      );
      await cache(randomUUID(), second.email, first.email);
      const plain = randomUUID();
      await cache(plain, at('third.upn'), third.email, [`SMTP:${third.email}`]);
      const fourth = await world.person('fourth');
      await cache(randomUUID(), at('fourth.upn'), fourth.email, [`smtp:${second.email}`]);
      const result = await userSyncService.reconcileMicrosoftUsersToOrgUsers(org);
      expect([...result.not_linked].sort()).toEqual([first.email, fourth.email].sort());
      expect([await world.linksOf(first.id), await world.linksOf(second.id), await world.linksOf(fourth.id)]).toEqual([{}, {}, {}]);
      expect(await world.linksOf(third.id)).toEqual({ microsoft_365: plain });
    });
  });
});
