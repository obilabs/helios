/**
 * An offboarding asked for by MTP (POST /mtp/actions/offboard-user) follows the
 * rules of one asked for in Helios: the linked account is the one acted on, the
 * target rule is asked before the first change, and an account whose files are
 * transferred is deleted only when Google confirms the transfer. The real
 * router, pairing and services over a real database; Google is a stand-in
 * (helpers/vendor-directory.ts).
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import request from 'supertest';
import { authModule, linkedPeople, type TestPerson } from '../helpers/linked-people.js';
import { vendorDirectory } from '../helpers/vendor-directory.js';

const enabled = process.env['HELIOS_DB_TESTS'] === '1';
jest.setTimeout(60_000);
process.env['HELIOS_TRANSFER_POLL_INTERVAL_MS'] = '0';
process.env['HELIOS_TRANSFER_POLL_WINDOW_MS'] = '5';

const org = randomUUID();
const domain = `mtp-${org.slice(0, 8)}.example`;
const vendors = vendorDirectory();
jest.unstable_mockModule('googleapis', vendors.modules.googleapis);
jest.unstable_mockModule('google-auth-library', vendors.modules.googleAuth);
jest.unstable_mockModule('../../testing/google-replay.js', vendors.modules.googleReplay);
jest.unstable_mockModule('../../services/microsoft-graph.service.js', vendors.modules.microsoftGraph);
jest.unstable_mockModule('../../lib/auth.js', () => authModule(org));

(enabled ? describe : describe.skip)('an offboarding asked for by MTP', () => {
  let world: Awaited<ReturnType<typeof linkedPeople>>;
  let app: Express;
  /** A pairing key by who made it: the owner, an admin, or nobody. */
  const keys: Record<string, string> = {};
  let receiver: TestPerson;

  /** Files the account in the synced copy, as MTP lists it. */
  const synced = (googleId: string, email: string) => world.db.query(
    'INSERT INTO gw_synced_users (organization_id, google_id, email) VALUES ($1, $2, $3)', [org, googleId, email]);
  async function person(name: string, role?: 'owner' | 'admin'): Promise<TestPerson> {
    const p = await world.person(name, { google: true, role });
    await synced(p.googleId, p.email);
    return p;
  }
  const offboard = (body: object, by: string = 'owner') => request(app)
    .post('/mtp/actions/offboard-user')
    .set({ Authorization: `Bearer ${keys[by]}`, 'X-Actor-Email': 'tech@msp.example', 'X-Actor-Name': 'Tech' }).send(body);
  const remove = (p: { email: string }, more: object = {}, by: string = 'owner') =>
    offboard({ user_email: p.email, action: 'delete', ...more }, by);
  const toReceiver = () => ({ transfer_drive_to: receiver.email });
  /** What was changed at Google: the method, and the account. */
  const changes = () => vendors.changes().map(({ method, args }) => [method, args.userKey ?? args.requestBody?.oldOwnerUserId]);
  const cached = async (p: TestPerson) => (await world.db.query(
    'SELECT is_suspended FROM gw_synced_users WHERE organization_id = $1 AND google_id = $2', [org, p.googleId])).rows[0]?.is_suspended;
  const audited = async (address: string) => (await world.db.query(
    `SELECT * FROM audit_logs WHERE organization_id = $1 AND target_name = $2 ORDER BY chain_seq DESC LIMIT 1`, [org, address])).rows[0];

  beforeAll(async () => {
    world = await linkedPeople(org, domain, vendors);
    const { mtpPairingService } = await import('../../services/mtp-pairing.service.js');
    const { hashApiKey } = await import('../../utils/apiKey.js');
    const makers: Record<string, TestPerson | null> = { owner: world.owner, admin: world.admin, nobody: null, revoked: world.admin };
    for (const [by, maker] of Object.entries(makers)) {
      const { key } = await mtpPairingService.issuePairing(org, { name: by, scopes: ['mtp:read', 'people:offboard'], createdBy: maker?.id });
      await mtpPairingService.completeHandshake(hashApiKey(key), { ip: null, userAgent: null });
      keys[by as string] = key;
    }
    await synced(world.owner.googleId, world.owner.email);
    receiver = await person('receiver');
    app = express();
    app.use(express.json());
    app.use('/mtp', (await import('../../routes/mtp.routes.js')).default);
  });
  beforeEach(() => vendors.clear());
  afterAll(async () => { await world.db.close(); });

  describe('the Drive transfer', () => {
    it('confirmed: the files go to the linked account of the receiver, then the account is deleted; the reply is the contract\'s', async () => {
      const leaver = await person('leaver');
      const res = await remove(leaver, toReceiver());
      expect([res.status, res.body]).toEqual([200, { success: true, action: 'delete', user_email: leaver.email, outcome: 'deleted' }]);
      expect(changes()).toEqual([['transfers.insert', leaver.googleId], ['users.delete', leaver.googleId]]);
      expect(vendors.calls.find((c) => c.method === 'transfers.insert')!.args.requestBody).toEqual({
        oldOwnerUserId: leaver.googleId,
        newOwnerUserId: receiver.googleId,
        applicationDataTransfers: [{ applicationId: '55656082996', applicationTransferParams: [{ key: 'PRIVACY_LEVEL', value: ['PRIVATE', 'SHARED'] }] }],
      });
      expect(await cached(leaver)).toBeUndefined();
      expect(await audited(leaver.email)).toMatchObject({ outcome: 'success' });
    });

    it.each<[string, () => void]>([
      ['is still running', () => { vendors.state.transferStatus = () => vendors.transferThrough('inProgress'); }],
      ['has no id', () => { vendors.state.transferId = null; }],
      ['cannot be followed', () => { vendors.refused.add('transfers.get'); }],
      ['is finished and says nothing of the files', () => { vendors.state.transferStatus = () => ({ overallTransferStatusCode: 'completed' }); }],
    ])('%s: the account is suspended and not deleted, and the reply says so', async (_what, arrange) => {
      const leaver = await person('leaver');
      arrange();
      const res = await remove(leaver, toReceiver());
      expect([res.status, Object.keys(res.body).sort()]).toEqual([502, ['error', 'kind', 'message', 'success']]);
      expect(res.body).toMatchObject({ success: false, kind: 'drive_transfer_failed', error: 'Account suspended, not deleted' });
      expect(res.body.message).toMatch(/^The account was suspended and not deleted: Google .*\. Follow it in the Developer Console in Helios with "gw transfer (status transfer-1|list)"\. Once that is settled, ask for the deletion again without a transfer, or delete the person in Helios with "Delete in Google"\.$/);
      expect(changes()).toEqual([['transfers.insert', leaver.googleId], ['users.update', leaver.googleId]]);
      expect(vendors.calls.at(-1)!.args.requestBody).toEqual({ suspended: true });
      expect(await cached(leaver)).toBe(true);
      expect(await audited(leaver.email)).toMatchObject({
        outcome: 'failure', changes_after: { suspended: true, deleted: false, _audit: { error_code: 'drive_transfer_not_confirmed' } },
      });
    });

    it('not confirmed, and the account cannot be suspended: the reply says both', async () => {
      const leaver = await person('leaver');
      vendors.state.transferStatus = () => vendors.transferThrough('inProgress');
      vendors.refused.add('users.update');
      const res = await remove(leaver, toReceiver());
      expect([res.status, res.body.error]).toEqual([502, 'Account not deleted']);
      expect(res.body.message).toMatch(/^The account was not changed, and it could not be suspended either \(/);
      expect([await cached(leaver), changes().some(([m]) => m === 'users.delete')]).toEqual([false, false]);
    });

    it.each<[string, () => void]>([
      ['is refused', () => { vendors.refused.add('transfers.insert'); }],
      ['fails', () => { vendors.state.transferStatus = () => vendors.transferThrough('failed'); }],
    ])('%s: the account is suspended, for both actions, and the reply says what is true', async (_what, arrange) => {
      for (const [action, title] of [['delete', 'Account suspended, not deleted'], ['suspend', 'Drive transfer failed']]) {
        const leaver = await person('leaver');
        arrange();
        const res = await remove(leaver, { ...toReceiver(), action });
        expect([res.status, res.body.kind, res.body.error]).toEqual([502, 'drive_transfer_failed', title]);
        expect(res.body.message).toMatch(new RegExp(`^The account was suspended${action === 'delete' ? ' and not deleted' : ''}\\. Its files were not transferred: .*[^.]\\.$`));
        expect(changes()).toEqual([['transfers.insert', leaver.googleId], ['users.update', leaver.googleId]]);
        expect(await cached(leaver)).toBe(true);
        vendors.clear();
        arrange();
        vendors.refused.add('users.update');
        const still = await person('leaver');
        const { body } = await remove(still, { ...toReceiver(), action });
        expect([body.kind, await cached(still)]).toEqual(['drive_transfer_failed', false]);
        expect(body.message).toMatch(/^The account was not changed, and it could not be suspended either \(/);
        vendors.clear();
      }
    });

    it.each<[string, () => void, RegExp]>([
      ['another transfer from the account is unfinished', () => { vendors.state.otherTransfers = [{ id: 'other-1', ...vendors.transferThrough('inProgress') }]; }, /a transfer of files from this account \(other-1\) as finished yet.*gw transfer status other-1/],
      ['its transfers cannot be listed', () => { vendors.refused.add('transfers.list'); }, /could not ask Google whether files .*Hand over Drive and Calendar/],
    ])('%s: a deletion suspends, with a receiver or without; so does a repeat', async (_what, arrange, why) => {
      const leaver = await person('leaver');
      for (const more of [{}, toReceiver(), {}]) {
        vendors.clear();
        arrange();
        const res = await remove(leaver, more);
        expect([res.status, res.body.kind, res.body.error]).toEqual([502, 'drive_transfer_failed', 'Account suspended, not deleted']);
        expect(res.body.message).toMatch(why);
        expect(changes().at(-1)).toEqual(['users.update', leaver.googleId]);
        expect(vendors.calls.filter((c) => c.method === 'transfers.list').map((c) => c.args.oldOwnerUserId)).toEqual([leaver.googleId]);
      }
      vendors.clear();
      vendors.state.otherTransfers = [{ id: 'other-1', ...vendors.transferThrough('completed') }, { id: 'other-2', overallTransferStatusCode: 'failed' }];
      expect((await remove(leaver)).status).toBe(200);
    });

    describe('the permission for transfers is not granted', () => {
      const refusal = 'unauthorized_client: Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.';
      const without = (...methods: string[]) => { vendors.state.onCall = async (method: string) => {
        if (methods.includes(method)) throw Object.assign(new Error(refusal), { response: { status: 401, data: { error: 'unauthorized_client' } } });
      }; };

      it('no transfer asked for: deleted, the reply as always, and the audit says what was not looked at', async () => {
        const leaver = await person('leaver');
        without('transfers.list');
        const res = await remove(leaver);
        expect([res.status, res.body]).toEqual([200, { success: true, action: 'delete', user_email: leaver.email, outcome: 'deleted' }]);
        expect(changes()).toEqual([['users.delete', leaver.googleId]]);
        expect(await audited(leaver.email)).toMatchObject({ outcome: 'success', changes_after: { transfers_checked: false, note: expect.stringMatching(/started outside Helios: .*is not granted\.$/) } });
      });

      it.each([['refused', ['transfers.insert', 'transfers.list']], ['confirmed, and the list refused', ['transfers.list']]])('a transfer asked for, and %s: suspended', async (_what, methods) => {
        const leaver = await person('leaver');
        without(...methods);
        const res = await remove(leaver, toReceiver());
        expect([res.status, res.body.kind]).toEqual([502, 'drive_transfer_failed']);
        expect(changes().at(-1)).toEqual(['users.update', leaver.googleId]);
      });

      it.each([['is still running', 'inProgress', 502], ['is complete', 'completed', 200]])('no transfer asked for, and an earlier one from this account %s: %s, %i', async (_what, status, expected) => {
        const leaver = await person('leaver');
        vendors.state.transferStatus = () => vendors.transferThrough(status);
        await remove(leaver, { ...toReceiver(), action: 'suspend' });
        vendors.clear();
        without('transfers.list');
        const res = await remove(leaver);
        expect([res.status, changes()]).toEqual([expected, [[expected === 200 ? 'users.delete' : 'users.update', leaver.googleId]]]);
        if (expected === 200) return;
        expect([res.body.kind, res.body.error]).toEqual(['drive_transfer_failed', 'Account suspended, not deleted']);
        expect(res.body.message).toMatch(/^The account was suspended and not deleted: Helios started a transfer of files from this account, or from one that had its address before, \(transfer-1, asked for on .*\) and has no record that it has finished\. .*is not granted\. Grant that permission in Google and try again, or delete the person in Helios with "Delete in Google"\./);
      });
    });

    it('a suspension does not ask for the list', async () => {
      const leaver = await person('leaver');
      vendors.refused.add('transfers.list');
      expect((await remove(leaver, { action: 'suspend' })).status).toBe(200);
      expect(vendors.calls.some((c) => c.method === 'transfers.list')).toBe(false);
    });

    describe('what changed while the files moved', () => {
      /** Offboards, and does `change` when Google is asked how the transfer goes. */
      async function meanwhile(change: (p: TestPerson) => Promise<unknown>, by: string = 'owner', action = 'delete') {
        vendors.clear();
        const leaver = await person('leaver');
        let done = false;
        vendors.state.onCall = async (method: string) => { if (method === 'transfers.get' && !done) { done = true; await change(leaver); } };
        const res = await remove(leaver, { ...toReceiver(), action }, by);
        expect(done).toBe(true);
        expect(changes()).toEqual([['transfers.insert', leaver.googleId]]);
        expect(await cached(leaver)).toBe(false);
        expect(res.body.message).toMatch(/The account was not changed; the transfer of its files goes on\.$/);
        expect(await audited(leaver.email)).toMatchObject({ outcome: expect.stringMatching(/blocked|failure/), changes_after: { transfer: { transfer_id: 'transfer-1' } } });
        return res;
      }
      const sql = (text: string) => (p: TestPerson) => world.db.query(text, [p.id]);

      it.each(['delete', 'suspend'])('the person was made active, or removed: %s changes nothing', async (action) => {
        const { stopOffboardings, MADE_ACTIVE } = await import('../../lib/unfinished-offboardings.js');
        const back = await meanwhile((p) => stopOffboardings(p.id, { reason: MADE_ACTIVE }), 'owner', action);
        expect([back.status, back.body.kind]).toEqual([403, 'target_refused']);
        expect(back.body.message).toMatch(/^The person was made active again\./);
        const gone = await meanwhile(sql('UPDATE people SET deleted_at = now() WHERE id = $1'), 'owner', action);
        expect([gone.status, gone.body.kind]).toEqual([403, 'target_refused']);
      });

      it('the account was unlinked, or the person is an owner now', async () => {
        const unlinked = await meanwhile(sql(`DELETE FROM platform_accounts WHERE person_id = $1`));
        expect([unlinked.status, unlinked.body.kind]).toEqual([502, 'workspace_error']);
        const { grantRole } = await import('../../lib/accounts.js');
        const owner = await meanwhile((p) => grantRole(p.id, 'owner', world.owner.id), 'admin');
        expect([owner.status, owner.body.kind]).toEqual([403, 'target_refused']);
      });

      it.each([['delete', 'deleted', 'users.delete'], ['suspend', 'suspended', 'users.update']])('only the address: %s goes on, by the account id', async (action, outcome, call) => {
        vendors.clear();
        const leaver = await person('leaver');
        const address = `new-${leaver.email}`;
        let done = false;
        vendors.state.onCall = async (method: string) => {
          if (method !== 'transfers.get' || done) return;
          done = true;
          vendors.renameGoogle(vendors.google.get(leaver.googleId)!, address);
          await world.db.query('UPDATE people SET email = $2 WHERE id = $1', [leaver.id, address]);
          await world.db.query('UPDATE gw_synced_users SET email = $2 WHERE google_id = $1', [leaver.googleId, address]);
        };
        const res = await remove(leaver, { ...toReceiver(), action });
        expect([done, res.status, res.body.outcome]).toEqual([true, 200, outcome]);
        expect(changes()).toEqual([['transfers.insert', leaver.googleId], [call, leaver.googleId]]);
      });

      it('the pairing was revoked', async () => {
        const id = (await world.db.query(`SELECT id FROM api_keys WHERE organization_id = $1 AND name = 'revoked'`, [org])).rows[0].id;
        const res = await meanwhile(() => world.db.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [id]), 'revoked');
        expect([res.status, res.body.kind, res.body.revoked]).toEqual([403, 'revoked', true]);
      });
    });

    it('what changed while the account was read once more right before its deletion: not deleted', async () => {
      const { stopOffboardings, MADE_ACTIVE } = await import('../../lib/unfinished-offboardings.js');
      const cases: [(p: TestPerson) => Promise<unknown>, string][] = [
        [(p) => stopOffboardings(p.id, { reason: MADE_ACTIVE }), 'target_refused'],
        [(p) => world.db.query('DELETE FROM platform_accounts WHERE person_id = $1', [p.id]), 'workspace_error'],
      ];
      for (const [change, kind] of cases) {
        vendors.clear();
        const leaver = await person('leaver');
        let [listed, done] = [false, false];
        vendors.state.onCall = async (method: string) => {
          if (method === 'transfers.list') listed = true;
          else if (method === 'users.get' && listed && !done) { done = true; await change(leaver); }
        };
        const res = await remove(leaver);
        expect([done, res.body.kind, changes()]).toEqual([true, kind, []]);
        expect(res.body.message).toMatch(/The account was not changed\.$/);
        expect(await cached(leaver)).toBe(false);
      }
    });

    it('made active in any moment up to the deletion: not deleted; while it is sent, that is known', async () => {
      const { deletionSent, stopOffboardings, MADE_ACTIVE } = await import('../../lib/unfinished-offboardings.js');
      const real = world.db.query.bind(world.db);
      // `at` 0 changes nothing; then it is made active after the first question, the second, and so on.
      let at = 0;
      for (let changed = true; changed; at++) {
        vendors.clear();
        const leaver = await person('leaver');
        let [listed, reads, sent, seen] = [false, false, false, 0];
        changed = at === 0;
        vendors.state.onCall = async (method: string) => {
          if (method === 'transfers.list') listed = true;
          if (method === 'users.get' && listed) reads = true;
          if (method === 'users.delete') { reads = false; sent = deletionSent(leaver.id); }
        };
        // The questions Helios asks its database after the last read at Google, one after the other.
        const spy = jest.spyOn(world.db, 'query').mockImplementation(async (...args: any[]) => {
          const answer = await (real as any)(...args);
          if (reads && ++seen === at) { changed = true; reads = false; await stopOffboardings(leaver.id, { reason: MADE_ACTIVE }, { query: real } as any); }
          return answer;
        });
        const res = await remove(leaver).then((r) => r).finally(() => spy.mockRestore());
        if (at > 0 && changed) expect([at, res.body.kind, changes()]).toEqual([at, 'target_refused', []]);
        else expect([res.status, sent]).toEqual([200, true]);
      }
      expect(at).toBeGreaterThan(3);
    });

    it('Google never answers for the list: suspended within the time a request waits, however much of it is used', async () => {
      for (const used of [0, 17_500]) {
        vendors.clear();
        const leaver = await person('leaver');
        const now = Date.now;
        let ahead = 0;
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
        vendors.state.onCall = async (method: string) => {
          if (method === 'users.get') ahead = used;
          if (method === 'transfers.list') await new Promise(() => undefined);
        };
        const began = now();
        try {
          const res = await remove(leaver);
          expect([res.status, res.body.error]).toEqual([502, 'Account suspended, not deleted']);
        } finally { clock.mockRestore(); }
        expect(now() - began).toBeLessThan(used ? 4_500 : 12_000);
      }
    });

    it('for a suspension: it does not wait until the transfer is complete', async () => {
      const leaver = await person('leaver');
      process.env['HELIOS_TRANSFER_POLL_WINDOW_MS'] = '120000';
      vendors.state.transferStatus = () => vendors.transferThrough('inProgress');
      const res = await remove(leaver, { ...toReceiver(), action: 'suspend' });
      process.env['HELIOS_TRANSFER_POLL_WINDOW_MS'] = '5';
      expect([res.status, res.body.outcome]).toEqual([200, 'suspended']);
      expect(vendors.calls.filter((c) => c.method === 'transfers.get')).toHaveLength(1);
    });

    /** The clock moves by `step` ms each time Google is asked how the transfer goes. */
    async function asked(step: number, complete: number, before = 0) {
      const leaver = await person('leaver');
      const now = Date.now;
      let [ahead, looks] = [0, 0];
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
      process.env['HELIOS_TRANSFER_POLL_WINDOW_MS'] = '120000';
      // The first read and the request for the transfer take `before` ms each.
      const slow = new Set(['users.get', 'transfers.insert']);
      vendors.state.onCall = async (method: string) => { if (slow.delete(method)) ahead += before; };
      vendors.state.transferStatus = () => { ahead += step; return vendors.transferThrough(++looks < complete ? 'inProgress' : 'completed'); };
      try {
        const res = await remove(leaver, toReceiver());
        return { status: res.status, looks, waited: ahead };
      } finally {
        clock.mockRestore();
        process.env['HELIOS_TRANSFER_POLL_WINDOW_MS'] = '5';
      }
    }
    it('waits for it, and answers well within the 30 seconds MTP waits', async () => {
      expect(await asked(5000, 3)).toEqual({ status: 200, looks: 3, waited: 15_000 });
      const never = await asked(5000, Infinity);
      expect(never.status).toBe(502);
      // Five of the eighteen seconds are the list's, which is read after the transfer.
      expect(never.waited).toBe(15_000);
      // Counted from the request, not from the transfer.
      expect((await asked(5000, Infinity, 9000)).waited).toBeLessThanOrEqual(24_000);
    });
  });

  describe('who may be offboarded', () => {
    const refused = async (res: request.Response, address: string) => {
      expect([res.status, res.body.kind, res.body.success]).toEqual([403, 'target_refused', false]);
      expect(changes()).toEqual([]);
      expect(await audited(address)).toMatchObject({ outcome: 'blocked' });
    };

    it('an owner, by a pairing an admin made: refused before the transfer', async () => {
      const other = await person('owner', 'owner');
      await refused(await remove(other, toReceiver(), 'admin'), other.email);
      await refused(await remove(other, { action: 'suspend' }, 'admin'), other.email);
      expect((await remove(other, toReceiver(), 'owner')).status).toBe(200);
    });

    it('an account that has an address of an owner: refused, whoever it is linked to', async () => {
      const leaver = await person('leaver');
      vendors.google.get(leaver.googleId)!.aliases.push(world.owner.email);
      vendors.google.get(world.owner.googleId)!.primaryEmail = `elsewhere@${domain}`;
      await refused(await remove(leaver, toReceiver(), 'admin'), leaver.email);
      vendors.google.get(world.owner.googleId)!.primaryEmail = world.owner.email;
    });

    it('the last owner: refused for everyone', async () => {
      await world.db.query(`DELETE FROM account_roles ar USING roles r WHERE ar.role_id = r.id AND r.organization_id = $1
        AND core_account_holds_owner(ar.account_id) AND ar.account_id <> $2`, [org, world.owner.id]);
      await refused(await remove(world.owner, {}, 'owner'), world.owner.email);
    });

    it('a pairing whose maker is suspended or removed: refused for a person in Helios, and the reply says what to do', async () => {
      const { suspendAccount } = await import('../../lib/accounts.js');
      const id = world.admin.id;
      const leaver = await person('leaver');
      for (const [off, on] of [[() => suspendAccount(id, null, 'stand-in'), 'SELECT helios_reinstate_account($1, false)'],
        [() => world.db.query(`SELECT helios_delete_person($1, NULL, 'stand-in')`, [id]), 'SELECT helios_restore_person($1, NULL)']] as const) {
        await off();
        const res = await remove(leaver, {}, 'admin');
        await refused(res, leaver.email);
        expect(res.body.message).toMatch(/who made this pairing is suspended or no longer in Helios.*Make a new pairing in Helios\.$/);
        await world.db.query(on, [id]);
      }
      expect((await remove(leaver, { action: 'suspend' }, 'admin')).status).toBe(200);
    });

    it('a pairing nobody made: refused for a person in Helios, allowed for an account that is nobody\'s here', async () => {
      const leaver = await person('leaver');
      await refused(await remove(leaver, toReceiver(), 'nobody'), leaver.email);
      const shared = vendors.addGoogle(`shared-${randomUUID().slice(0, 8)}@${domain}`);
      await synced(shared.id, shared.primaryEmail);
      expect((await offboard({ user_email: shared.primaryEmail, action: 'suspend' }, 'nobody')).status).toBe(200);
    });

    it('the admin account Helios connects with: refused before the transfer', async () => {
      await synced(world.connectedAdmin.id, world.workspaceAdmin);
      const res = await offboard({ user_email: world.workspaceAdmin, action: 'delete', ...toReceiver() });
      expect([res.status, res.body.kind]).toEqual([502, 'workspace_error']);
      expect(res.body.message).toMatch(/admin Helios uses to stay connected/);
      expect(changes()).toEqual([]);
    });
  });

  describe('which account is meant', () => {
    const takesAddressOf = (p: TestPerson) => vendors.addGoogle(p.email);
    const renamed = (p: TestPerson, aliases: string[] = []) => Object.assign(vendors.google.get(p.googleId)!, { primaryEmail: `new-${p.email}`, aliases });
    const nothingDone = (res: request.Response, status: number, kind: string, message: RegExp) => {
      expect([res.status, res.body.kind]).toEqual([status, kind]);
      expect(res.body.message).toMatch(message);
      expect(changes()).toEqual([]);
    };

    it('an address that belongs to another account now: nothing is done to either', async () => {
      const leaver = await person('leaver');
      renamed(leaver);
      takesAddressOf(leaver);
      nothingDone(await remove(leaver, toReceiver()), 502, 'workspace_error', /belongs to another account/);
    });

    it('the same for an account Helios has no person for', async () => {
      const [before, now] = [vendors.addGoogle(`a-${randomUUID()}@${domain}`), vendors.addGoogle(`b-${randomUUID()}@${domain}`)];
      await synced(before.id, before.primaryEmail);
      now.primaryEmail = before.primaryEmail;
      before.primaryEmail = `c-${randomUUID()}@${domain}`;
      nothingDone(await offboard({ user_email: now.primaryEmail, action: 'suspend' }), 502, 'workspace_error', /belongs to another account/);
    });

    it('an account that was renamed and kept or lost the old address: the linked account', async () => {
      for (const keeps of [true, false]) {
        const leaver = await person('leaver');
        renamed(leaver, keeps ? [leaver.email] : []);
        expect((await remove({ email: leaver.email.toUpperCase() }, toReceiver())).status).toBe(200);
        expect(changes()).toEqual([['transfers.insert', leaver.googleId], ['users.delete', leaver.googleId]]);
        vendors.clear();
      }
    });

    it('an address Helios has no account for, or Google does not answer for: nothing is done', async () => {
      nothingDone(await offboard({ user_email: `nobody@${domain}`, action: 'delete' }), 404, 'user_not_found', /No Workspace user/);
      const leaver = await person('leaver');
      vendors.unanswered.add(leaver.email);
      nothingDone(await remove(leaver), 502, 'workspace_error', /could not read/);
    });

    it('the receiver: their linked account, or nobody', async () => {
      const leaver = await person('leaver');
      const moved = await person('moved');
      renamed(moved);
      takesAddressOf(moved);
      const unlinked = await world.person('unlinked');
      vendors.addGoogle(unlinked.email);
      for (const [to, why] of [[moved.email, /belongs to another account/], [unlinked.email, /not linked/], [`nobody@${domain}`, /no account with this address/], [leaver.email, /person who is leaving/]] as const) {
        nothingDone(await remove(leaver, { transfer_drive_to: to }), 502, 'drive_transfer_failed', why);
      }
    });
  });
});
