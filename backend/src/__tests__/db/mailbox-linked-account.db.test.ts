/**
 * Whose mailbox the email settings, the mail delegations and a block act on:
 * the person's linked Google Workspace account, at the primary address Google
 * gives for it in the same request. The real routers and services over a real
 * database; Google is a stand-in that answers as Google does
 * (helpers/vendor-directory.ts) and keeps who each Gmail call acted as.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import { as, authModule, linkedPeople, type TestPerson } from '../helpers/linked-people.js';
import { vendorDirectory, type GoogleUser } from '../helpers/vendor-directory.js';

const enabled = process.env['HELIOS_DB_TESTS'] === '1';
jest.setTimeout(60_000);

const org = randomUUID();
const domain = `mail-${org.slice(0, 8)}.example`;
const vendors = vendorDirectory();
jest.unstable_mockModule('googleapis', vendors.modules.googleapis);
jest.unstable_mockModule('google-auth-library', vendors.modules.googleAuth);
jest.unstable_mockModule('../../testing/google-replay.js', vendors.modules.googleReplay);
jest.unstable_mockModule('../../services/microsoft-graph.service.js', vendors.modules.microsoftGraph);
jest.unstable_mockModule('../../lib/auth.js', () => authModule(org));

type World = Awaited<ReturnType<typeof linkedPeople>>;
type Fields = Record<string, unknown>;

(enabled ? describe : describe.skip)('the mailbox of a linked account', () => {
  let world: World;
  let app: Express;

  beforeAll(async () => {
    world = await linkedPeople(org, domain, vendors);
    app = await world.app();
  });
  beforeEach(() => { vendors.clear(); vendors.delegates.clear(); });
  afterAll(async () => { await world.db.close(); });

  const ORG = '/api/v1/organization';
  const at = (name: string) => `${name}-${randomUUID().slice(0, 8)}@${domain}`;
  const code = (res: request.Response) => [res.status, res.body?.error?.code];
  const readSettings = (who: TestPerson, person: TestPerson) => request(app).get(`${ORG}/users/${person.id}/email-settings`).set(as(who));
  const saveSettings = (who: TestPerson, person: TestPerson, body: Fields) =>
    request(app).post(`${ORG}/users/${person.id}/email-settings`).set(as(who)).send(body);
  const delegation = (verb: 'post' | 'delete', mailbox: string, delegate: string, who: TestPerson = world.admin) =>
    request(app)[verb](`${ORG}/delegations`).set(as(who)).send({ mailbox, delegate_email: delegate });
  const block = (person: TestPerson, body: Fields = {}) => request(app).post(`${ORG}/users/${person.id}/block`).set(as(world.admin)).send({ reason: 'test', ...body });
  /** The Gmail calls: who they acted as. */
  const gmailAs = () => [...new Set(vendors.calls.filter((c) => c.method.startsWith('users.settings')).map((c) => c.subject))];
  /** The delegates Google was asked to add or remove, through the service or the proxy. */
  const delegatesSent = () => vendors.calls
    .filter((c) => /^users\.settings\.delegates\.(create|delete)$/.test(c.method) || /^POST gmail.*settings\/delegates$/.test(c.method))
    .map((c) => c.args?.requestBody?.delegateEmail ?? c.args?.delegateEmail);

  /** A linked person whose account has another primary address at Google than the one on file. */
  async function renamed(name: string, more: Partial<GoogleUser> = {}): Promise<TestPerson & { live: string }> {
    const person = await world.person(name, { google: true });
    const live = at(`${name}.live`);
    Object.assign(vendors.google.get(person.googleId)!, { primaryEmail: live, ...more });
    return { ...person, live };
  }
  /** Someone else's account that has the address Helios has on file for the person. */
  const takesAddressOf = (person: TestPerson) => vendors.addGoogle(person.email);

  const FORWARD = { forwarding: { enabled: true, forward_to: 'elsewhere@outside.example' } };

  describe('email settings', () => {
    it('reading and saving act as the linked account at its address now, not as the address on file', async () => {
      const person = await renamed('moved');
      takesAddressOf(person);
      const read = await readSettings(world.admin, person);
      expect([read.status, read.body.data.email]).toEqual([200, person.email]);
      expect(gmailAs()).toEqual([person.live]);

      vendors.clear();
      const saved = await saveSettings(world.admin, person, {
        ...FORWARD, vacation: { enabled: true, subject: 's', message: 'm' }, remove_delegates: ['old@outside.example'],
      });
      expect(saved.status).toBe(200);
      expect(saved.body.data.results).toEqual({
        forwarding: { success: true }, vacation: { success: true }, delegates_removed: [{ email: 'old@outside.example', success: true }],
      });
      expect(gmailAs()).toEqual([person.live]);
      vendors.clear();
      await saveSettings(world.admin, person, { forwarding: { enabled: false }, vacation: { enabled: false } });
      expect([gmailAs(), vendors.changes().length]).toEqual([[person.live], 2]);

      const rows = await world.db.query(
        `SELECT changes_before FROM audit_logs WHERE target_id = $1 AND action LIKE 'settings.email.update%' AND changes_before IS NOT NULL LIMIT 1`, [person.id]);
      expect(rows.rows[0].changes_before.mailbox).toBe(person.live);
    });

    it('a person with no linked account, or a link that is no account id: refused, Google not asked', async () => {
      const nobody = await world.person('unlinked');
      vendors.addGoogle(nobody.email);
      const odd = await world.person('odd');
      await world.link(odd, 'google_workspace', world.owner.email);
      for (const person of [nobody, odd]) {
        expect(code(await readSettings(world.admin, person))).toEqual([409, 'not_linked']);
        expect(code(await saveSettings(world.admin, person, FORWARD))).toEqual([409, 'not_linked']);
      }
      expect(vendors.calls).toEqual([]);
    });

    it('an account Google no longer has, or does not answer for: nothing is changed', async () => {
      const gone = await world.person('gone', { google: true });
      vendors.google.delete(gone.googleId);
      takesAddressOf(gone);
      const quiet = await world.person('quiet', { google: true });
      vendors.unanswered.add(quiet.googleId);
      for (const person of [gone, quiet]) {
        expect(code(await readSettings(world.admin, person))).toEqual([502, 'upstream_error']);
        expect(code(await saveSettings(world.admin, person, FORWARD))).toEqual([502, 'upstream_error']);
      }
      expect(gmailAs()).toEqual([]);
    });

    it('an account that has an address of someone the caller may not change: neither read nor changed', async () => {
      const person = await renamed('shared', { aliases: [world.owner.email.toUpperCase()] });
      expect(code(await readSettings(world.admin, person))).toEqual([403, 'owner_only']);
      expect(code(await saveSettings(world.admin, person, FORWARD))).toEqual([403, 'owner_only']);
      expect(gmailAs()).toEqual([]);
      const rows = await world.db.query(
        `SELECT action, outcome, changes_after->'_audit'->>'error_code' AS error_code FROM audit_logs WHERE target_id = $1 ORDER BY action`, [person.id]);
      expect(rows.rows).toEqual(['settings.email.read', 'settings.email.update'].map((action) => ({ action, outcome: 'blocked', error_code: 'owner_only' })));
      // The owner may.
      expect((await readSettings(world.owner, person)).status).toBe(200);
      expect((await saveSettings(world.owner, person, FORWARD)).status).toBe(200);
    });

    it('the admin account Helios connects with: read, not changed', async () => {
      const person = await world.person('it');
      await world.link(person, 'google_workspace', world.connectedAdmin.id);
      try {
        expect((await readSettings(world.owner, person)).status).toBe(200);
        expect(code(await saveSettings(world.owner, person, FORWARD))).toEqual([409, 'protected_admin']);
        expect(code(await delegation('post', world.workspaceAdmin, world.owner.email, world.owner))).toEqual([409, 'protected_admin']);
        expect(vendors.changes()).toEqual([]);
      } finally {
        await world.db.query('DELETE FROM platform_accounts WHERE person_id = $1', [person.id]);
      }
    });
  });

  describe('the delegate', () => {
    it('is someone in Helios, added by the primary address of their linked account; an owner may be one', async () => {
      const person = await world.person('mailbox', { google: true });
      const other = await renamed('helper', { aliases: [at('helper.alias')] });
      const alias = vendors.google.get(other.googleId)!.aliases[0]!;
      const res = await saveSettings(world.admin, person, { add_delegates: [other.email, alias, other.live, world.owner.email] });
      expect(res.body.data.results.delegates_added.map((d: any) => [d.email, d.success])).toEqual(
        [other.email, alias, other.live, world.owner.email].map((email) => [email, true]));
      expect(delegatesSent()).toEqual([other.live, other.live, other.live, world.owner.email]);
    });

    it('nobody Helios can place is given access, and the reply says why', async () => {
      const person = await world.person('mailbox', { google: true });
      const unlinked = await world.person('unlinked');
      vendors.addGoogle(unlinked.email);
      const stranger = vendors.addGoogle(at('stranger'));
      const swapped = await renamed('swapped');
      takesAddressOf(swapped);
      const quiet = await world.person('quiet', { google: true });
      vendors.unanswered.add(quiet.email);
      const suspended = await world.person('suspended', { google: true });
      vendors.google.get(suspended.googleId)!.suspended = true;
      const removed = await world.person('removed', { google: true });
      await world.db.query('UPDATE people SET deleted_at = now() WHERE id = $1', [removed.id]);
      const cases: Array<[string, number, string]> = [
        ['someone@outside.example', 400, 'delegate_outside_workspace'],
        [unlinked.email, 409, 'delegate_not_linked'],
        [stranger.primaryEmail, 409, 'delegate_not_linked'],
        [removed.email, 409, 'delegate_not_linked'],
        [at('nobody'), 404, 'not_found'],
        [swapped.email, 409, 'account_mismatch'],
        [person.email, 400, 'invalid_request'],
        [quiet.email, 502, 'upstream_error'],
        [suspended.email, 409, 'delegate_suspended'],
      ];
      for (const [email, status, why] of cases) {
        expect([email, ...code(await delegation('post', person.email, email))]).toEqual([email, status, why]);
      }
      const res = await saveSettings(world.admin, person, { add_delegates: cases.map(([email]) => email) });
      expect(res.body.data.results.delegates_added.map((d: any) => [d.email, d.success, typeof d.error])).toEqual(
        cases.map(([email]) => [email, false, 'string']));
      expect(delegatesSent()).toEqual([]);
    });
  });

  describe('a delegation for a mailbox named by its address', () => {
    it('acts on the account that has the address, and answers its primary address', async () => {
      const person = await renamed('moved', { aliases: [at('moved.alias')] });
      const helper = await world.person('helper', { google: true });
      const shared = vendors.addGoogle(at('shared'));
      for (const [mailbox, acts] of [
        [vendors.google.get(person.googleId)!.aliases[0]!, person.live], [person.live, person.live],
        // Google does not know the address on file any more: the person's linked account.
        [person.email, person.live],
        // Nobody in Helios has this one.
        [shared.primaryEmail, shared.primaryEmail],
      ]) {
        for (const verb of ['post', 'delete'] as const) {
          vendors.clear();
          const res = await delegation(verb, mailbox, helper.email);
          expect([res.status, res.body.data]).toEqual([200, { mailbox: acts, delegate_email: helper.email }]);
          expect([gmailAs(), delegatesSent()]).toEqual([[acts], [helper.email]]);
        }
      }
    });

    it('is refused for someone the caller may not change, also at an address only Google knows; at one Helios knows, Google is not asked', async () => {
      const boss = await world.person('boss', { google: true, role: 'owner' });
      const live = at('boss.live');
      vendors.google.get(boss.googleId)!.primaryEmail = live;
      const helper = await world.person('helper', { google: true });
      for (const verb of ['post', 'delete'] as const) {
        expect(code(await delegation(verb, boss.email, helper.email))).toEqual([403, 'owner_only']);
        expect(vendors.calls).toEqual([]);
        expect(code(await delegation(verb, live, helper.email))).toEqual([403, 'owner_only']);
        expect(gmailAs()).toEqual([]);
        vendors.clear();
      }
      const listed = (await request(app).get(`${ORG}/delegations`).set(as(world.admin))).body.data;
      expect(listed.errors).toContainEqual({ mailbox: boss.email, error: 'You cannot see the mail settings of this person.' });
      expect(gmailAs()).not.toContain(live);
    });

    it('is refused when the address is someone else\'s at Google, or nobody\'s', async () => {
      const swapped = await renamed('swapped');
      takesAddressOf(swapped);
      const unlinked = await world.person('unlinked');
      vendors.addGoogle(unlinked.email);
      const helper = await world.person('helper', { google: true });
      const quiet = vendors.addGoogle(at('quiet'));
      vendors.unanswered.add(quiet.primaryEmail);
      const owners = vendors.addGoogle(at('owners'), { nonEditableAliases: [world.owner.email] });
      for (const [mailbox, status, why] of [
        [swapped.email, 409, 'account_mismatch'], [unlinked.email, 409, 'not_linked'], [at('nobody'), 404, 'not_found'],
        [quiet.primaryEmail, 502, 'upstream_error'], [owners.primaryEmail, 403, 'owner_only'], [world.owner.email, 403, 'owner_only'],
      ] as const) {
        for (const verb of ['post', 'delete'] as const) {
          expect([mailbox, ...code(await delegation(verb, mailbox, helper.email))]).toEqual([mailbox, status, why]);
        }
      }
      expect(gmailAs()).toEqual([]);
    });

    it('the list: each linked account at its address now, and who could not be checked', async () => {
      const person = await renamed('listed');
      takesAddressOf(person);
      vendors.delegates.set(person.live, [world.admin.email]);
      vendors.delegates.set(person.email, ['wrong@outside.example']);
      vendors.delegates.set(world.owner.email, ['also@outside.example']);
      const gone = await world.person('gone', { google: true });
      vendors.google.delete(gone.googleId);
      const list = (who: TestPerson) => request(app).get(`${ORG}/delegations`).set(as(who));
      const { data } = (await list(world.admin)).body;
      expect(data.delegations).toEqual([{ mailbox: person.live, delegates: [{ email: world.admin.email, verification_status: 'accepted' }] }]);
      expect(data.errors.map((e: any) => e.mailbox)).toEqual(expect.arrayContaining([gone.email, world.owner.email]));
      expect(data.mailboxes_checked).toBe(gmailAs().length);
      expect(gmailAs()).not.toContain(person.email);
      expect(vendors.calls.filter((c) => c.method === 'users.list')).toHaveLength(1);
      expect(vendors.calls.filter((c) => c.method === 'users.get')).toEqual([]);
      const owners = (await list(world.owner)).body.data;
      expect(owners.delegations.map((d: any) => d.mailbox)).toEqual(expect.arrayContaining([person.live, world.owner.email]));
    });
  });

  it('the list: an account with an alias of someone the caller may not change is not read; one Google fails for without a reason is named', async () => {
    const person = await renamed('alias', { aliases: [world.owner.email.toUpperCase()] });
    const list = async (who: TestPerson) => (await request(app).get(`${ORG}/delegations`).set(as(who))).body.data;
    let first = true;
    vendors.state.onCall = async (method) => {
      if (method !== 'users.settings.delegates.list' || !first) return;
      first = false;
      throw new Error('');
    };
    const query = jest.spyOn(world.db, 'query');
    const data = await list(world.admin);
    // The target rule is asked once about everyone, not once for each name.
    expect(query.mock.calls.filter(([sql]) => String(sql).includes('core_may_act_on_person'))).toHaveLength(1);
    query.mockRestore();
    expect(data.errors).toContainEqual({ mailbox: person.email, error: 'You cannot see the mail settings of this person.' });
    expect(gmailAs()).not.toContain(person.live);
    expect(data.errors.filter((e: any) => e.error === 'The delegates could not be read.')).toHaveLength(1);
    expect(data.mailboxes_checked).toBe(gmailAs().length - 1);
    vendors.clear();
    await list(world.owner);
    expect(gmailAs()).toContain(person.live);
  });

  it('the list: a mailbox Google does not answer for is named as not checked, and the others are listed', async () => {
    const list = async () => (await request(app).get(`${ORG}/delegations`).set(as(world.owner))).body.data;
    await renamed('waits');
    const before = await list();
    let first = true;
    vendors.state.onCall = async (method) => {
      if (method !== 'users.settings.delegates.list' || !first) return;
      first = false;
      await new Promise(() => undefined);
    };
    const data = await list();
    expect(data.errors.filter((e: any) => e.error === 'Google did not answer in time.')).toHaveLength(1);
    expect(data.mailboxes_checked).toBe(before.mailboxes_checked - 1);
  });

  describe('a block', () => {
    it('gives the mailbox to the delegate\'s linked account', async () => {
      const person = await renamed('leaver');
      const helper = await renamed('helper');
      const res = await block(person, { delegate_to: helper.email });
      expect([res.status, res.body.data?.delegation_enabled]).toEqual([200, true]);
      expect(delegatesSent()).toEqual([helper.live]);
      expect(vendors.calls.some((c) => c.method.includes(`gmail/v1/users/${person.live}/settings/delegates`))).toBe(true);
    });

    it('a delegate who cannot be placed stops it before anything changes; one Google does not answer for fails that step only', async () => {
      const person = await world.person('leaver', { google: true });
      const stranger = vendors.addGoogle(at('stranger'));
      expect(code(await block(person, { delegate_to: stranger.primaryEmail }))).toEqual([409, 'delegate_not_linked']);
      expect([vendors.changes(), await world.statusOf(person.id)]).toEqual([[], 'active']);

      const quiet = await world.person('quiet', { google: true });
      vendors.unanswered.add(quiet.email);
      const res = await block(person, { delegate_to: quiet.email });
      expect([res.status, res.body.error.details.failed_steps]).toEqual([502, ['delegation_enabled']]);
      expect([delegatesSent(), await world.statusOf(person.id)]).toEqual([[], 'suspended']);
    });

    it('with the mailbox given away, everyone the account names is asked about; a plain block is not held up', async () => {
      const person = await world.person('leaver', { google: true });
      vendors.google.get(person.googleId)!.aliases.push(world.owner.email);
      const helper = await world.person('helper', { google: true });
      expect(code(await block(person, { delegate_to: helper.email }))).toEqual([403, 'owner_only']);
      expect(code(await block(person, { email_forwarding: { enabled: true, forward_to: [helper.email] } }))).toEqual([403, 'owner_only']);
      expect([vendors.changes(), await world.statusOf(person.id)]).toEqual([[], 'active']);
      expect((await block(person)).status).toBe(200);
    });
  });
});
