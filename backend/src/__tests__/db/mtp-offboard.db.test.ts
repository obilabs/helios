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
  const keys = {} as Record<'owner' | 'admin' | 'nobody', string>;
  let receiver: TestPerson;

  /** Files the account in the synced copy, as MTP lists it. */
  const synced = (googleId: string, email: string) => world.db.query(
    'INSERT INTO gw_synced_users (organization_id, google_id, email) VALUES ($1, $2, $3)', [org, googleId, email]);
  async function person(name: string, role?: 'owner' | 'admin'): Promise<TestPerson> {
    const p = await world.person(name, { google: true, role });
    await synced(p.googleId, p.email);
    return p;
  }
  const offboard = (body: object, by: keyof typeof keys = 'owner') => request(app)
    .post('/mtp/actions/offboard-user')
    .set({ Authorization: `Bearer ${keys[by]}`, 'X-Actor-Email': 'tech@msp.example', 'X-Actor-Name': 'Tech' }).send(body);
  const remove = (p: { email: string }, more: object = {}, by: keyof typeof keys = 'owner') =>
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
    const makers: Record<string, TestPerson | null> = { owner: world.owner, admin: world.admin, nobody: null };
    for (const [by, maker] of Object.entries(makers)) {
      const { key } = await mtpPairingService.issuePairing(org, { name: by, scopes: ['mtp:read', 'people:offboard'], createdBy: maker?.id });
      await mtpPairingService.completeHandshake(hashApiKey(key), { ip: null, userAgent: null });
      keys[by as keyof typeof keys] = key;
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
      expect(res.body.message).toMatch(/^The account was suspended and not deleted: Google .*\. When the transfer is complete in the Google Admin console, delete the account\.$/);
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
      expect(res.body.message).toMatch(/^The account was not deleted, and it could not be suspended either \(/);
      expect([await cached(leaver), changes().some(([m]) => m === 'users.delete')]).toEqual([false, false]);
    });

    it.each<[string, () => void]>([
      ['is refused', () => { vendors.refused.add('transfers.insert'); }],
      ['fails', () => { vendors.state.transferStatus = () => vendors.transferThrough('failed'); }],
    ])('%s: the account stays as it is, for both actions', async (_what, arrange) => {
      for (const action of ['delete', 'suspend']) {
        const leaver = await person('leaver');
        arrange();
        const res = await remove(leaver, { ...toReceiver(), action });
        expect([res.status, res.body.kind]).toEqual([502, 'drive_transfer_failed']);
        expect(res.body.message).toMatch(/\. The account was not changed\.$/);
        expect(changes().map(([method]) => method)).toEqual(['transfers.insert']);
        vendors.clear();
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
    async function asked(step: number, complete: number) {
      const leaver = await person('leaver');
      const now = Date.now;
      let [ahead, looks] = [0, 0];
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
      process.env['HELIOS_TRANSFER_POLL_WINDOW_MS'] = '120000';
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
      expect(never.waited).toBeGreaterThan(10_000);
      expect(never.waited).toBeLessThanOrEqual(20_000);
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
