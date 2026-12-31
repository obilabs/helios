/**
 * Changing a person's email address with their Google Workspace and Microsoft
 * 365 accounts (lib/email-change.ts): the real routers, services and syncs over
 * a real database; the vendors are stand-ins that keep the old address as they
 * document it, refuse, or make the change without answering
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
const domain = `rename-${org.slice(0, 8)}.example`;
const second = `second-${domain}`;
const vendors = vendorDirectory();
jest.unstable_mockModule('googleapis', vendors.modules.googleapis);
jest.unstable_mockModule('google-auth-library', vendors.modules.googleAuth);
jest.unstable_mockModule('../../testing/google-replay.js', vendors.modules.googleReplay);
jest.unstable_mockModule('../../services/microsoft-graph.service.js', vendors.modules.microsoftGraph);
/** What the Microsoft relay passes on. */
const relayed: string[] = [];
jest.unstable_mockModule('../../testing/graph-replay.js', () => ({
  graphHttp: Object.assign(async (config: { method: string; url: string }) => { relayed.push(`${config.method} ${config.url}`); return { status: 200, data: {}, headers: {} }; },
    { post: async () => ({ data: { access_token: 'stand-in', expires_in: 3600 } }) }),
}));
jest.unstable_mockModule('../../lib/auth.js', () => authModule(org));
/** No Redis here: what is asked of the cache is kept. */
const cacheCleared: string[] = [];
jest.unstable_mockModule('../../services/cache.service.js', () => ({
  cacheService: {
    remember: async (_key: string, read: () => Promise<unknown>) => read(),
    del: async (): Promise<void> => undefined,
    invalidateDirectory: async (id: string): Promise<void> => { cacheCleared.push(id); },
    keys: { dashboardStats: (id: string) => id, dashboardWidgets: (id: string) => id, recentActivity: (id: string) => id },
  },
}));

type World = Awaited<ReturnType<typeof linkedPeople>>;
type Fields = Record<string, any>;

(enabled ? describe : describe.skip)('changing the email of a person', () => {
  let world: World;
  let app: Express;
  let sync: { google(): Promise<unknown>; secondGoogle(): Promise<unknown>; microsoft(): Promise<unknown> };

  beforeAll(async () => {
    world = await linkedPeople(org, domain, vendors);
    app = await world.app();
    const { default: me } = await import('../../routes/me.routes.js');
    const { requireAuth } = await import('../../middleware/auth.js');
    app.use('/api/v1/me', requireAuth, me);
    vendors.state.googleDomains = [domain, second, `unverified-${domain}`];
    vendors.state.microsoftDomains = [
      { name: domain, isVerified: true, authenticationType: 'Managed' },
      { name: second, isVerified: true, authenticationType: 'Managed' },
      { name: `federated-${domain}`, isVerified: true, authenticationType: 'Federated' },
      { name: `unverified-${domain}`, isVerified: false, authenticationType: 'Managed' },
    ];
    vendors.state.googleDomains.push(`federated-${domain}`);
    const { syncScheduler } = await import('../../services/sync-scheduler.service.js');
    const { googleWorkspaceSyncService } = await import('../../services/google-workspace-sync.service.js');
    const { microsoftSyncService } = await import('../../services/microsoft-sync.service.js');
    const { userSyncService } = await import('../../services/user-sync.service.js');
    sync = {
      google: () => syncScheduler.syncOrganizationData(org),
      secondGoogle: async () => {
        const done = await googleWorkspaceSyncService.performFullSync(org, domain, world.workspaceAdmin, { client_email: `robot@${domain}`, private_key: vendors.privateKey });
        expect(done.error).toBeUndefined();
      },
      microsoft: async () => { await microsoftSyncService.syncUsers(org); await userSyncService.reconcileMicrosoftUsersToOrgUsers(org); },
    };
  });
  beforeEach(() => vendors.clear());
  afterAll(async () => { await world.db.close(); });

  const at = (name: string, where = domain) => `${name}-${randomUUID().slice(0, 8)}@${where}`;
  const change = (who: TestPerson, person: TestPerson, body: Fields) =>
    request(app).put(`/api/v1/organization/users/${person.id}/email`).set(as(who)).send(body);
  /** Asks, then confirms exactly what was asked. */
  async function confirmed(who: TestPerson, person: TestPerson, email: string) {
    const asked = await change(who, person, { email });
    expect(code(asked)).toEqual([409, 'account_confirmation_required']);
    return change(who, person, { email, confirm_email_change: asked.body.error.details.confirm_email_change });
  }
  const code = (res: request.Response) => [res.status, res.body?.error?.code];
  const outcomes = (res: request.Response) => Object.fromEntries(
    ((res.body.data ?? res.body.error.details).accounts as Fields[]).map((a) => [a['source'], a['outcome']]));
  const both = async (name = 'both') => world.person(name, { google: true, microsoft: true });

  /** Every address Helios holds of a person. */
  async function stored(p: TestPerson) {
    const row = (await world.db.query(
      `SELECT p.email AS person, a.email AS helios_account,
              (SELECT email FROM platform_accounts WHERE person_id = p.id AND source = 'google_workspace') AS google,
              (SELECT email FROM platform_accounts WHERE person_id = p.id AND source = 'microsoft_365') AS microsoft
         FROM people p LEFT JOIN accounts a ON a.person_id = p.id WHERE p.id = $1`, [p.id])).rows[0];
    return row as { person: string; helios_account: string; google: string | null; microsoft: string | null };
  }
  const all = (email: string) => ({ person: email, helios_account: email, google: email, microsoft: email });
  const unfinished = async (p: TestPerson) =>
    (await request(app).get(`/api/v1/organization/users/${p.id}/details`).set(as(world.admin))).body.data.email_change_unfinished;
  const audits = async (p: TestPerson) => (await world.db.query(
    `SELECT action, outcome, changes_before, changes_after FROM audit_logs WHERE target_id = $1 AND action LIKE 'person.email.update%' ORDER BY chain_seq`, [p.id])).rows;
  const peopleAt = async (email: string) => (await world.db.query('SELECT id FROM people WHERE organization_id = $1 AND lower(email) = lower($2)', [org, email])).rows.map((r: Fields) => r['id']);
  /** Nothing changed: not at a vendor, not in Helios. */
  async function refuses(person: TestPerson, body: Fields, expected: [number, string], who = world.admin) {
    const before = await stored(person);
    vendors.calls.length = 0;
    const res = await change(who, person, body);
    expect(code(res)).toEqual(expected);
    expect(vendors.changes()).toEqual([]);
    expect(await stored(person)).toEqual(before);
    return res;
  }

  /** Helios stops right after it recorded that it starts: the vendor may or may not have been asked by then. */
  async function stopped(p: TestPerson, email: string) {
    const { changeEmail } = await import('../../lib/email-change.js');
    const { beginAudit } = await import('../../lib/audited-change.js');
    const asked = await change(world.admin, p, { email });
    await expect(changeEmail({
      organizationId: org, actorAccountId: world.admin.id, personId: p.id, newEmail: email, mayChangeAccounts: true,
      confirmed: asked.body.error.details.confirm_email_change,
      audit: async (entry) => {
        const req = { user: { userId: world.admin.id, organizationId: org, email: world.admin.email }, headers: {}, get: (): undefined => undefined };
        expect(await beginAudit(req as any, entry)).not.toBeNull();
        throw new Error('stopped');
      },
    })).rejects.toThrow('stopped');
  }

  describe('the question first', () => {
    it('says what would change in each account, and changes nothing', async () => {
      const p = await both();
      const email = at('new');
      const res = await refuses(p, { email }, [409, 'account_confirmation_required']);
      const { details, message } = res.body.error;
      expect(details).toMatchObject({
        old_email: p.email, new_email: email, confirm_field: 'confirm_email_change',
        confirm_email_change: [
          { source: 'google_workspace', external_id: p.googleId, names: ['email'], old_emails: [p.email], new_email: email },
          { source: 'microsoft_365', external_id: p.microsoftId, names: ['sign_in_name', 'email'], old_emails: [p.email], new_email: email },
        ],
        accounts: [{ source: 'google_workspace', will_change: true }, { source: 'microsoft_365', will_change: true }],
        helios_sign_in: { email, changes: true },
      });
      expect(message).toContain(`The Google Workspace account changes from ${p.email} to ${email}.`);
      expect(message).toContain(`Google keeps ${p.email} as an alias`);
      expect(message).toContain('The Microsoft 365 account\'s sign-in name and email address change');
      expect(message).toContain('Nothing is changed until you confirm.');
      expect(details.warning).toBeNull();
      expect(await audits(p)).toEqual([]);
    });

    it('says when an address of the accounts is another person\'s in Helios', async () => {
      const p = await both();
      const other = await world.person('other');
      vendors.google.get(p.googleId)!.aliases.push(other.email);
      const res = await refuses(p, { email: at('new') }, [409, 'account_confirmation_required']);
      expect(res.body.error.details.warning).toBe('One of the addresses of these accounts is another person\'s in Helios.');
      expect(res.body.error.message).toContain(res.body.error.details.warning);
    });

    it.each<[string, (c: Fields[]) => unknown]>([
      ['one account of two', (c) => c.slice(0, 1)],
      ['another account', (c) => [{ ...c[0], external_id: '1' }, c[1]]],
      ['another old address', (c) => [{ ...c[0], old_emails: ['x@y.example'] }, c[1]]],
      ['another new address', (c) => [{ ...c[0], new_email: 'x@y.example' }, c[1]]],
      ['fewer names', (c) => [c[0], { ...c[1], names: ['email'] }]],
      ['the same account twice', (c) => [c[0], c[0]]],
      ['nothing', () => []],
    ])('a confirmation of %s is asked again', async (_what, alter) => {
      const p = await both();
      const email = at('new');
      const asked = await change(world.admin, p, { email });
      await refuses(p, { email, confirm_email_change: alter(asked.body.error.details.confirm_email_change) }, [409, 'account_confirmation_required']);
    });

    it('asks again when the account was renamed since', async () => {
      const p = await both();
      const email = at('new');
      const asked = await change(world.admin, p, { email });
      const meanwhile = at('meanwhile');
      vendors.renameGoogle(vendors.google.get(p.googleId)!, meanwhile);
      const res = await refuses(p, { email, confirm_email_change: asked.body.error.details.confirm_email_change }, [409, 'account_confirmation_required']);
      expect(res.body.error.details.confirm_email_change[0].old_emails).toEqual([meanwhile]);
    });

    it('asks again when the person was linked to another account since', async () => {
      const p = await world.person('relinked', { google: true });
      const email = at('new');
      const asked = await change(world.admin, p, { email });
      const other = world.accountAt(at('other'));
      await world.db.query('UPDATE platform_accounts SET external_id = $2 WHERE person_id = $1', [p.id, other.id]);
      const res = await refuses(p, { email, confirm_email_change: asked.body.error.details.confirm_email_change }, [409, 'account_confirmation_required']);
      expect(res.body.error.details.confirm_email_change[0].external_id).toBe(other.id);
    });
  });

  describe('the change', () => {
    it('is made at Google and Microsoft by account id, then in Helios, and recorded', async () => {
      const p = await both();
      const email = at('new');
      const order: string[] = [];
      vendors.state.onCall = async (method) => { if (method === 'users.update') order.push(`google with ${(await stored(p)).person}`); };
      vendors.state.onMicrosoftCall = async (method) => { if (method === 'updateUser') order.push(`microsoft with ${(await stored(p)).person}`); };
      const res = await confirmed(world.admin, p, ` ${email.toUpperCase()} `);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ person_id: p.id, email, old_email: p.email, helios_sign_in: { email, changes: true } });
      expect(outcomes(res)).toEqual({ google_workspace: 'changed', microsoft_365: 'changed' });
      expect(res.body.data.accounts.map((a: Fields) => a['other_addresses'])).toEqual([[p.email], [p.email]]);
      expect(res.body.data.accounts[0].message).toContain(`The account keeps ${p.email} as well`);
      expect(vendors.changes().map((c) => [c.vendor, c.args.userKey ?? c.args.id, c.args.requestBody ?? c.args.body])).toEqual([
        ['google', p.googleId, { primaryEmail: email }],
        ['microsoft', p.microsoftId, { sign_in_name: email, email }],
      ]);
      expect(order).toEqual([`google with ${p.email}`, `microsoft with ${p.email}`]);
      expect(await stored(p)).toEqual(all(email));
      const [asked, done] = await audits(p);
      expect(asked).toMatchObject({ action: 'person.email.update.requested', changes_before: { email: p.email, new_email: email } });
      expect(done).toMatchObject({ action: 'person.email.update', outcome: 'success', changes_after: { email, helios_sign_in: email } });
      expect(done.changes_after.accounts.map((a: Fields) => [a['source'], a['outcome'], a['old_emails'], a['new_email']])).toEqual([
        ['google_workspace', 'changed', [p.email], email], ['microsoft_365', 'changed', [p.email], email]]);
    });

    it('moves everything Helios keeps under the old address', async () => {
      const p = await both();
      const email = at('new');
      await sync.google();
      await sync.microsoft();
      const q = world.db.query.bind(world.db);
      await q(`INSERT INTO user_initial_passwords (organization_id, user_email, encrypted_password) VALUES ($1, $2, 'mine'), ($1, $3, 'a former holder')`, [org, p.email, email]);
      await q(`INSERT INTO user_oauth_tokens (organization_id, user_email, client_id) VALUES ($1, $2, 'app-1'), ($1, $2, 'app-2'), ($1, $3, 'app-1')`, [org, p.email, email]);
      await q(`INSERT INTO scheduled_user_actions (organization_id, user_id, action_type, scheduled_for, target_email, status)
               VALUES ($1, $2, 'suspend', now() + interval '1 day', $3, 'pending'), ($1, $2, 'suspend', now(), $3, 'completed')`, [org, p.id, p.email]);
      expect((await confirmed(world.admin, p, email)).status).toBe(200);

      const rows = async (sql: string, args: unknown[]) => (await q(sql, args)).rows;
      expect(await rows('SELECT user_email, encrypted_password FROM user_initial_passwords WHERE organization_id = $1 AND user_email = ANY($2)', [org, [p.email, email]]))
        .toEqual([{ user_email: email, encrypted_password: 'mine' }]);
      expect(await rows('SELECT user_email, client_id FROM user_oauth_tokens WHERE organization_id = $1 AND user_email = ANY($2) ORDER BY client_id', [org, [p.email, email]]))
        .toEqual([{ user_email: email, client_id: 'app-1' }, { user_email: email, client_id: 'app-2' }]);
      expect(await rows('SELECT status, target_email FROM scheduled_user_actions WHERE user_id = $1 ORDER BY status', [p.id]))
        .toEqual([{ status: 'completed', target_email: p.email }, { status: 'pending', target_email: email }]);
      const [g] = await rows('SELECT email, raw_data FROM gw_synced_users WHERE google_id = $1', [p.googleId]);
      expect([g.email, g.raw_data.primaryEmail, g.raw_data.aliases]).toEqual([email, email, [p.email]]);
      const [m] = await rows('SELECT upn, email, raw_data, sync_hash FROM ms_synced_users WHERE ms_id = $1', [p.microsoftId]);
      expect([m.upn, m.email, m.raw_data.userPrincipalName, m.raw_data.mail, m.sync_hash]).toEqual([email, email, email, email, null]);
      expect(m.raw_data.proxyAddresses).toEqual([`SMTP:${email}`, `smtp:${p.email}`]);
    });

    describe('what is kept under an address that had other holders', () => {
      const keep = async (email: string, what: string, googleId: string | null = null) => {
        await world.db.query(
          `INSERT INTO user_initial_passwords (organization_id, user_email, encrypted_password) VALUES ($1, $2, $3)
           ON CONFLICT (organization_id, user_email) DO UPDATE SET encrypted_password = $3, created_at = now()`, [org, email, what]);
        await world.db.query(
          `INSERT INTO user_oauth_tokens (organization_id, user_email, client_id, display_name, user_key) VALUES ($1, $2, 'app-1', $3, $4)
           ON CONFLICT (organization_id, user_email, client_id) DO UPDATE SET display_name = $3, user_key = $4, synced_at = now()`, [org, email, what, googleId]);
      };
      const keptAt = async (email: string) => (await world.db.query(
        `SELECT (SELECT encrypted_password FROM user_initial_passwords WHERE organization_id = $1 AND user_email = $2) AS password,
                (SELECT display_name FROM user_oauth_tokens WHERE organization_id = $1 AND user_email = $2) AS app`, [org, email])).rows[0];
      const has = (what: string | null) => ({ password: what, app: what });
      const moveTo = (p: TestPerson, email: string) => world.db.query('UPDATE people SET email = $2 WHERE id = $1', [p.id, email]);
      const drop = (p: TestPerson) => world.db.query('UPDATE people SET deleted_at = now() WHERE id = $1', [p.id]);
      /** Deleted, with no Helios account that would go on holding the address. */
      const gone = async (p: TestPerson) => { await drop(p); await world.db.query(`UPDATE accounts SET status = 'deleted', deleted_at = now() WHERE person_id = $1`, [p.id]); };
      const google = () => world.person('holder', { google: true });

      it.each(['live', 'deleted since'])('a former address someone else has had: %s', async (how) => {
        const p = await google();
        const [b, c] = [at('b'), at('c')];
        expect((await confirmed(world.admin, p, b)).status).toBe(200);
        const other = await world.person('next');
        await moveTo(other, p.email);
        await keep(p.email, 'of the next holder');
        if (how !== 'live') await drop(other);
        await keep(b, 'mine');
        expect((await confirmed(world.admin, p, c)).status).toBe(200);
        expect([await keptAt(p.email), await keptAt(b), await keptAt(c)]).toEqual([has('of the next holder'), has(null), has('mine')]);
      });

      it.each(['live', 'deleted since'])('the address of the account in Google, when it is someone else\'s in Helios: %s', async (how) => {
        const p = await google();
        const other = await world.person('holder-there');
        vendors.renameGoogle(vendors.google.get(p.googleId)!, other.email);
        await keep(other.email, 'theirs');
        if (how !== 'live') await drop(other);
        const email = at('new');
        expect((await confirmed(world.admin, p, email)).status).toBe(200);
        // Someone who is there now keeps it. After a deletion nobody can tell, so it does not wait for the next holder.
        expect([await keptAt(other.email), await keptAt(email)]).toEqual([has(how === 'live' ? 'theirs' : null), has(null)]);
      });

      it('an address whose earlier holder was deleted: what the person brought there goes on with them', async () => {
        const p = await google();
        await keep(p.email, 'mine');
        const earlier = await world.person('earlier');
        await keep(earlier.email, 'of the earlier holder');
        await gone(earlier);
        const removed = async () => (await audits(p)).at(-1).changes_after.removed_entries;
        expect((await confirmed(world.admin, p, earlier.email)).status).toBe(200);
        expect([await keptAt(earlier.email), await removed()]).toEqual([has('mine'), { first_passwords: 1, app_grants: 1 }]);
        const next = at('next');
        expect((await confirmed(world.admin, p, next)).status).toBe(200);
        expect([await keptAt(earlier.email), await keptAt(next), await removed()]).toEqual([has(null), has('mine'), { first_passwords: 0, app_grants: 0 }]);
      });

      it('an address whose earlier holder was deleted, when a sync gave it: nobody can tell whose it is, so no one gets it', async () => {
        const p = await google();
        const earlier = await world.person('earlier');
        await keep(earlier.email, 'someone\'s');
        await gone(earlier);
        vendors.renameGoogle(vendors.google.get(p.googleId)!, earlier.email);
        await moveTo(p, earlier.email);
        // Saving the address they have already removes nothing, and is no proof.
        expect((await change(world.admin, p, { email: earlier.email })).status).toBe(200);
        expect(await keptAt(earlier.email)).toEqual(has('someone\'s'));
        const next = at('next');
        expect((await confirmed(world.admin, p, next)).status).toBe(200);
        expect([await keptAt(earlier.email), await keptAt(next)]).toEqual([has(null), has(null)]);
        expect((await audits(p)).at(-1).changes_after.removed_entries).toEqual({ first_passwords: 1, app_grants: 1 });
      });

      it('a change that a sync brought in: what was there before it began is theirs, what came later is not', async () => {
        for (const later of [false, true]) {
          const p = await google();
          const email = at('new');
          await keep(p.email, 'mine');
          await stopped(p, email);
          vendors.renameGoogle(vendors.google.get(p.googleId)!, email);
          await moveTo(p, email);
          if (later) await keep(p.email, 'of the next holder');
          expect((await change(world.admin, p, { email })).status).toBe(200);
          expect([await keptAt(p.email), await keptAt(email)]).toEqual(later ? [has('of the next holder'), has(null)] : [has(null), has('mine')]);
        }
      });

      it('an app is theirs when Google names their account, whoever has the address', async () => {
        const p = await google();
        await keep(p.email, 'mine', p.googleId);
        const email = at('new');
        await keep(email, 'of another account', '1');
        expect((await confirmed(world.admin, p, email)).status).toBe(200);
        expect(await keptAt(email)).toEqual(has('mine'));
        await keep(email, 'of another account', '1');
        const next = at('next');
        expect((await confirmed(world.admin, p, next)).status).toBe(200);
        expect([(await keptAt(email)).app, (await keptAt(next)).app]).toEqual(['of another account', null]);
      });

      it('what a former holder left under the new address does not become theirs', async () => {
        const p = await google();
        const email = at('new');
        await keep(email, 'of a former holder');
        expect((await confirmed(world.admin, p, email)).status).toBe(200);
        expect(await keptAt(email)).toEqual(has(null));
      });

      it('their own app under the new address stays when they arrive', async () => {
        const p = await google();
        const email = at('new');
        await keep(email, 'mine already', p.googleId);
        expect((await confirmed(world.admin, p, email)).status).toBe(200);
        expect(await keptAt(email)).toEqual({ password: null, app: 'mine already' });
      });

      it('a person without a Google account gets nothing of a former holder either', async () => {
        const p = await world.person('plain');
        const email = at('new');
        await keep(email, 'of a former holder');
        expect((await change(world.admin, p, { email })).status).toBe(200);
        expect(await keptAt(email)).toEqual(has(null));
      });
    });

    it('queues the signature again, as a corrected link does', async () => {
      const q = world.db.query.bind(world.db);
      const template = (await q(`INSERT INTO signature_templates (organization_id, name, html_content) VALUES ($1, $2, '<p></p>') RETURNING id`, [org, `T ${randomUUID()}`])).rows[0].id;
      const status = async (p: TestPerson) => (await q('SELECT sync_status FROM user_signature_status WHERE user_id = $1', [p.id])).rows[0].sync_status;
      const signed = async (p: TestPerson) => q(
        `INSERT INTO user_signature_status (user_id, organization_id, current_template_id, sync_status) VALUES ($1, $2, $3, 'synced')
         ON CONFLICT (user_id) DO UPDATE SET current_template_id = $3, sync_status = 'synced'`, [p.id, org, template]);
      const p = await world.person('signed', { google: true });
      await signed(p);
      expect((await confirmed(world.admin, p, at('new'))).status).toBe(200);
      expect(await status(p)).toBe('pending');
      const { storeAccountLink } = await import('../../lib/account-link.js');
      const other = world.accountAt(at('other'));
      await signed(p);
      await storeAccountLink(org, p.id, {
        source: 'google_workspace', externalId: other.id, email: other.primaryEmail, replaces: p.googleId, takenFrom: [], suspends: false,
      } as any);
      expect(await status(p)).toBe('pending');
    });

    it('a person without a linked account: a plain edit, no vendor asked', async () => {
      const p = await world.person('plain');
      const email = at('new');
      const res = await change(world.admin, p, { email });
      expect([res.status, res.body.data.accounts]).toEqual([200, []]);
      expect(await stored(p)).toEqual({ person: email, helios_account: email, google: null, microsoft: null });
      expect(vendors.calls).toEqual([]);
    });

    it('the same address again changes nothing and needs no confirmation', async () => {
      const p = await both();
      const res = await change(world.admin, p, { email: p.email });
      expect([res.status, outcomes(res)]).toEqual([200, { google_workspace: 'already_there', microsoft_365: 'already_there' }]);
      expect(vendors.changes()).toEqual([]);
    });

    it('back to the old address, which is an alias of the same account by then', async () => {
      const p = await both();
      expect((await confirmed(world.admin, p, at('new'))).status).toBe(200);
      expect((await confirmed(world.admin, p, p.email)).status).toBe(200);
      expect(await stored(p)).toEqual(all(p.email));
    });

    it('a Microsoft sign-in name on another domain stays, and the answer says so', async () => {
      const p = await world.person('split', { google: true });
      const account = vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: at('login', 'tenant.example'), mail: p.email });
      await world.link(p, 'microsoft_365', account.id);
      const email = at('new');
      const res = await confirmed(world.admin, p, email);
      expect(res.status).toBe(200);
      expect(vendors.changes()[1]!.args.body).toEqual({ email });
      expect(res.body.data.accounts[1].message).toContain(`They go on signing in to Microsoft as ${account.userPrincipalName}.`);
      expect(await stored(p)).toMatchObject({ person: email, microsoft: account.userPrincipalName.toLowerCase() });
    });

    it('a Microsoft account with neither name at the old address stays as it is', async () => {
      const p = await world.person('apart', { google: true });
      const account = vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: at('login', 'tenant.example') });
      await world.link(p, 'microsoft_365', account.id);
      const res = await confirmed(world.admin, p, at('new'));
      expect([res.status, outcomes(res)]).toEqual([200, { google_workspace: 'changed', microsoft_365: 'stays' }]);
      expect(vendors.changes()).toHaveLength(1);
    });

    it('says when Microsoft did not keep the old address', async () => {
      vendors.state.microsoftKeepsOld = false;
      const p = await world.person('lost', { microsoft: true });
      const res = await confirmed(world.admin, p, at('new'));
      expect(res.body.data.accounts[0].message).toContain(`Microsoft does not show ${p.email} on the account, so mail to it may not arrive.`);
    });
  });

  describe('accounts the cloud cannot rename', () => {
    it.each([
      ['directory-synced', { onPremisesSyncEnabled: true }, /on-premises Active Directory/],
      ['guest', { isGuest: true }, /guest account/],
    ])('a %s Microsoft account: refused alone, left as it is beside Google', async (_what, more, why) => {
      const alone = await world.person('alone');
      const p = await world.person('beside', { google: true });
      for (const who of [alone, p]) {
        const account = vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: who.email, mail: who.email, ...more });
        await world.link(who, 'microsoft_365', account.id);
      }
      const refused = await refuses(alone, { email: at('new') }, [409, 'account_not_changeable']);
      expect(refused.body.error.message).toMatch(why);
      const res = await confirmed(world.admin, p, at('new'));
      expect(outcomes(res)).toEqual({ google_workspace: 'changed', microsoft_365: 'stays' });
      expect(res.body.data.accounts[1].message).toMatch(why);
      expect(vendors.changes()).toHaveLength(1);
    });
  });

  describe('partly done', () => {
    it('Google done, Microsoft refused: said plainly, stored as it is, and finished later', async () => {
      const p = await both();
      const email = at('new');
      vendors.state.addressChange.microsoft = { status: 403, message: 'Insufficient privileges to complete the operation.' };
      cacheCleared.length = 0;
      const res = await confirmed(world.admin, p, email);
      expect(code(res)).toEqual([502, 'partially_applied']);
      // The router clears it after a success only.
      expect(cacheCleared).toEqual([org]);
      expect(outcomes(res)).toEqual({ google_workspace: 'changed', microsoft_365: 'not_changed' });
      expect(res.body.error.details).toMatchObject({ person_id: p.id, email });
      expect(res.body.error.message).toContain('Microsoft refused the change: Insufficient privileges to complete the operation.');
      expect(res.body.error.message).toContain('To finish Microsoft 365, save the same address again.');
      expect(await stored(p)).toEqual({ ...all(email), microsoft: p.email });
      expect((await audits(p)).at(-1)).toMatchObject({ outcome: 'partial', changes_after: { email } });
      expect(await unfinished(p)).toEqual([{ source: 'microsoft_365', old_emails: [p.email] }]);
      // Google confirmed its change, so a list that is behind does not bring it back into the question.
      await world.db.query(`UPDATE platform_accounts SET email = $2 WHERE person_id = $1 AND source = 'google_workspace'`, [p.id, p.email]);
      expect(await unfinished(p)).toEqual([{ source: 'microsoft_365', old_emails: [p.email] }]);

      vendors.clear();
      const again = await confirmed(world.admin, p, email);
      expect([again.status, outcomes(again)]).toEqual([200, { google_workspace: 'already_there', microsoft_365: 'changed' }]);
      expect(vendors.changes().map((c) => c.vendor)).toEqual(['microsoft']);
      expect(await stored(p)).toEqual(all(email));
      expect(await unfinished(p)).toEqual([]);
    });

    it('Google refused: Microsoft is not asked, and Helios keeps the old address', async () => {
      const p = await both();
      vendors.state.addressChange.google = { status: 403, message: 'Not Authorized' };
      const res = await confirmed(world.admin, p, at('new'));
      expect(code(res)).toEqual([409, 'vendor_refused']);
      expect(outcomes(res)).toEqual({ google_workspace: 'not_changed', microsoft_365: 'not_tried' });
      expect(res.body.error.message).toContain('The address in Helios was not changed.');
      expect(vendors.changes().map((c) => c.vendor)).toEqual(['google']);
      expect(await stored(p)).toEqual(all(p.email));
      expect((await audits(p)).at(-1)).toMatchObject({ outcome: 'failure', changes_after: { email: p.email } });
    });

    it.each<[number, [number, string]]>([
      [409, [409, 'vendor_refused']], [412, [409, 'vendor_refused']], [429, [409, 'vendor_refused']],
      [500, [502, 'outcome_unknown']], [503, [502, 'outcome_unknown']],
    ])('Google answers %s and still shows the old address: nothing is claimed', async (status, expected) => {
      const p = await both();
      vendors.state.addressChange.google = { status, message: 'Conditions not met' };
      const res = await confirmed(world.admin, p, at('new'));
      expect(code(res)).toEqual(expected);
      expect(outcomes(res)).toEqual({ google_workspace: expected[1] === 'vendor_refused' ? 'not_changed' : 'unknown', microsoft_365: 'not_tried' });
      expect(await stored(p)).toEqual(all(p.email));
    });

    it('an error after the change was made counts as made', async () => {
      const p = await both();
      const email = at('new');
      vendors.state.addressChange = { google: { status: 503, made: true }, microsoft: { status: 504, made: true } };
      const res = await confirmed(world.admin, p, email);
      expect([res.status, outcomes(res)]).toEqual([200, { google_workspace: 'changed', microsoft_365: 'changed' }]);
      expect(await stored(p)).toEqual(all(email));
    });

    describe('no answer', () => {
      // Reads have this limit too, so it is long enough for a busy machine.
      let limit: { timeoutMs: number };
      beforeAll(async () => { limit = (await import('../../lib/email-change.js')).vendorAnswer; limit.timeoutMs = 5_000; });
      afterAll(() => { limit.timeoutMs = 30_000; });

      it('but the change was made: found by reading the account again', async () => {
        const p = await both();
        const email = at('new');
        vendors.state.addressChange.google = 'made_no_answer';
        const res = await confirmed(world.admin, p, email);
        expect([res.status, outcomes(res)]).toEqual([200, { google_workspace: 'changed', microsoft_365: 'changed' }]);
      });

      it('and still the old address: not known, Helios unchanged, and the next try looks first', async () => {
        const p = await both();
        const email = at('new');
        vendors.state.addressChange.google = 'no_answer';
        const res = await confirmed(world.admin, p, email);
        expect(code(res)).toEqual([502, 'outcome_unknown']);
        expect(outcomes(res)).toEqual({ google_workspace: 'unknown', microsoft_365: 'not_tried' });
        expect(res.body.error.message).toContain('Not asked for: the Google Workspace account comes first, and its change is not confirmed.');
        expect(await stored(p)).toEqual(all(p.email));
        // Google makes it a moment later.
        vendors.renameGoogle(vendors.google.get(p.googleId)!, email);
        vendors.clear();
        const again = await confirmed(world.admin, p, email);
        expect([again.status, outcomes(again)]).toEqual([200, { google_workspace: 'already_there', microsoft_365: 'changed' }]);
        expect(await stored(p)).toEqual(all(email));
      });

      it('Microsoft unknown after Google: partial, and Helios has the new address', async () => {
        const p = await both();
        const email = at('new');
        vendors.state.addressChange.microsoft = 'no_answer';
        const res = await confirmed(world.admin, p, email);
        expect([...code(res), outcomes(res)]).toEqual([502, 'partially_applied', { google_workspace: 'changed', microsoft_365: 'unknown' }]);
        expect((await stored(p)).person).toBe(email);
      });
    });

    it('Helios cannot save it: says the vendors have it, and the next try catches up without asking', async () => {
      const p = await both();
      const email = at('new');
      const blocker = await world.person('blocker');
      vendors.state.onMicrosoftCall = async (method) => {
        if (method === 'updateUser') await world.db.query('UPDATE people SET email = $2 WHERE id = $1', [blocker.id, email]);
      };
      const res = await confirmed(world.admin, p, email);
      expect(code(res)).toEqual([502, 'partially_applied']);
      expect(res.body.error.message).toContain('Helios could not save the new address.');
      expect((await stored(p)).person).toBe(p.email);
      expect((await audits(p)).at(-1)).toMatchObject({ outcome: 'partial', changes_after: { email: p.email } });
      await world.db.query('UPDATE people SET email = $2 WHERE id = $1', [blocker.id, at('moved')]);
      vendors.clear();
      const again = await change(world.admin, p, { email });
      expect(again.status).toBe(200);
      expect(vendors.changes()).toEqual([]);
      expect(await stored(p)).toEqual(all(email));
    });

    it('the link was corrected meanwhile: the person keeps their address', async () => {
      const p = await world.person('switched', { google: true });
      const other = world.accountAt(at('other'));
      vendors.state.onCall = async (method) => {
        if (method === 'users.update') await world.db.query('UPDATE platform_accounts SET external_id = $2 WHERE person_id = $1', [p.id, other.id]);
      };
      const res = await confirmed(world.admin, p, at('new'));
      expect(code(res)).toEqual([502, 'partially_applied']);
      expect(res.body.error.message).toContain('linked to another account meanwhile');
      expect((await stored(p)).person).toBe(p.email);
    });
  });

  describe('refused before anything is changed', () => {
    it('something that is no address', async () => {
      const p = await both();
      const odd = [undefined, null, '', 'word', 'a@b', 'a b@c.example', 7, true, [at('x')], { toString: 1 }, `a\u0000${at('x')}`, `\u0007${at('x')}`];
      for (const email of odd) await refuses(p, { email }, [400, 'invalid_request']);
      expect(vendors.calls).toEqual([]);
    });

    it('a confirmation that is not of the form the reply gave', async () => {
      const p = await both();
      const email = at('new');
      const [google, microsoft] = (await change(world.admin, p, { email })).body.error.details.confirm_email_change;
      vendors.clear();
      for (const confirmation of [
        true, 'yes', 1, {}, { toString: 1 }, [null, null], ['yes', 'yes'], [google, { ...microsoft, external_id: { toString: 1 } }],
        [{ ...google, old_emails: [{ toString: 1 }] }, microsoft], [{ ...google, names: 'email' }, microsoft], [{ ...google, new_email: 5 }, microsoft],
      ]) await refuses(p, { email, confirm_email_change: confirmation }, [400, 'invalid_request']);
      expect(vendors.calls).toEqual([]);
    });

    it('an address someone else has in Helios: their own, their account\'s, or an alias', async () => {
      const p = await both();
      const other = await both('other');
      await refuses(p, { email: other.email.toUpperCase() }, [409, 'email_held']);
      expect(vendors.calls).toEqual([]);
      await world.db.query('UPDATE accounts SET email = $2 WHERE id = $1', [other.id, at('login')]);
      const login = (await stored(other)).helios_account;
      await refuses(p, { email: login }, [409, 'email_held']);
    });

    it.each<[string, (email: string) => void, string]>([
      ['a Google account', (e) => { vendors.addGoogle(e); }, 'google_workspace'],
      ['an alias of a Google account', (e) => { vendors.addGoogle(at('x'), { aliases: [e] }); }, 'google_workspace'],
      ['a Google group', (e) => { vendors.googleGroups.set(e, []); }, 'google_workspace'],
      ['an alias of a Google group', (e) => { vendors.googleGroups.set(at('g'), [e]); }, 'google_workspace'],
      ['a Microsoft account', (e) => { vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: e }); }, 'microsoft_365'],
      ['another address of a Microsoft account', (e) => { vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: at('x'), proxyAddresses: [`smtp:${e}`] }); }, 'microsoft_365'],
      ['a Microsoft group', (e) => { vendors.microsoftGroups.set(e, []); }, 'microsoft_365'],
    ])('an address that belongs to %s', async (_what, take, source) => {
      const p = await both();
      const email = at('taken');
      take(email);
      const res = await refuses(p, { email }, [409, 'email_held']);
      expect(res.body.error.details.held_by.source).toBe(source);
    });

    it('a domain a vendor does not have, or has not verified', async () => {
      const g = await world.person('g', { google: true });
      const m = await world.person('m', { microsoft: true });
      for (const p of [g, m]) {
        await refuses(p, { email: at('new', 'elsewhere.example') }, [409, 'domain_not_verified']);
        await refuses(p, { email: at('new', `unverified-${domain}`) }, [409, 'domain_not_verified']);
      }
      await refuses(m, { email: at('new', `federated-${domain}`) }, [409, 'domain_not_verified']);
      expect((await confirmed(world.admin, g, at('new', second))).status).toBe(200);
    });

    it('the Google admin account Helios connects with', async () => {
      const p = await world.person('connected');
      // A sync may have filed it already, as a person of its own.
      await world.db.query('DELETE FROM platform_accounts WHERE external_id = $1', [world.connectedAdmin.id]);
      await world.link(p, 'google_workspace', world.connectedAdmin.id);
      const res = await refuses(p, { email: at('new') }, [409, 'protected_admin']);
      expect(res.body.error.message).toContain('Connect Helios with another admin account first');
      expect(res.body.error.message).not.toMatch(/console/i);
    });

    it('an account that is gone, does not answer or is not connected', async () => {
      const p = await both();
      vendors.unanswered.add(p.microsoftId);
      await refuses(p, { email: at('new') }, [502, 'upstream_error']);
      vendors.clear();
      vendors.state.microsoftConnected = false;
      await refuses(p, { email: at('new') }, [409, 'not_configured']);
      vendors.clear();
      vendors.google.delete(p.googleId);
      await refuses(p, { email: at('new') }, [409, 'account_not_found']);
    });

    it('a vendor that cannot say whether the address is free', async () => {
      const p = await both();
      for (const method of ['groups.get', 'domains.list']) {
        vendors.refused.add(method);
        await refuses(p, { email: at('new') }, [502, 'upstream_error']);
        vendors.refused.clear();
      }
      const email = at('new');
      vendors.unanswered.add(email);
      await refuses(p, { email }, [502, 'upstream_error']);
    });

    it('a link on record that is an address, not an account id', async () => {
      const p = await world.person('old-link');
      await world.link(p, 'google_workspace', p.email);
      await refuses(p, { email: at('new') }, [409, 'not_linked']);
      expect(vendors.calls).toEqual([]);
    });

    it('characters Microsoft does not take in a sign-in name', async () => {
      const p = await world.person('m', { microsoft: true });
      const res = await refuses(p, { email: `a+b@${domain}` }, [400, 'invalid_request']);
      expect(res.body.error.message).toContain('Microsoft 365 takes only');
    });

    it('a person who is deleted in Helios', async () => {
      const p = await both();
      await world.db.query('SELECT helios_delete_person($1, NULL, NULL)', [p.id]);
      expect((await change(world.admin, p, { email: at('new') })).status).toBeGreaterThanOrEqual(404);
      expect(vendors.changes()).toEqual([]);
    });

    it('when the change cannot be recorded', async () => {
      const p = await both();
      const email = at('new');
      const asked = await change(world.admin, p, { email });
      await world.db.query(`ALTER TABLE audit_logs ADD CONSTRAINT stop_email CHECK (action NOT LIKE 'person.email.update%') NOT VALID`);
      try {
        await refuses(p, { email, confirm_email_change: asked.body.error.details.confirm_email_change }, [500, 'internal_error']);
      } finally {
        await world.db.query('ALTER TABLE audit_logs DROP CONSTRAINT stop_email');
      }
    });
  });

  describe('who may change it', () => {
    it('a technician: a person with no linked account only, and not what they sign in to Helios with', async () => {
      const linked = await both();
      const res = await refuses(linked, { email: at('new') }, [403, 'forbidden'], world.technician);
      expect(res.body.error.details).toEqual({ permission: 'accounts:write' });
      const plain = await world.person('plain');
      const email = at('new');
      const ok = await change(world.technician, plain, { email });
      expect([ok.status, ok.body.data.helios_sign_in]).toEqual([200, expect.objectContaining({ email: plain.email, changes: false })]);
      expect(await stored(plain)).toMatchObject({ person: email, helios_account: plain.email });
    });

    it('a member and a visitor: refused', async () => {
      const p = await both();
      await refuses(p, { email: at('new') }, [403, 'forbidden'], await world.person('member'));
      expect((await request(app).put(`/api/v1/organization/users/${p.id}/email`).send({ email: at('new') })).status).toBe(401);
    });

    it('an administrator does not change an owner; an owner does', async () => {
      const owner = await world.person('second-owner', { google: true, role: 'owner' });
      await refuses(owner, { email: at('new') }, [403, 'owner_only']);
      expect((await confirmed(world.owner, owner, at('new'))).status).toBe(200);
    });

    it('an account that carries an address of someone the actor may not change', async () => {
      const p = await world.person('carrier', { google: true });
      const owner = await world.person('third-owner', { role: 'owner' });
      vendors.google.get(p.googleId)!.aliases.push(owner.email);
      await refuses(p, { email: at('new') }, [403, 'owner_only']);
    });

    it('a caller that is no account in Helios is refused by the change itself, not only by its route', async () => {
      const { changeEmail } = await import('../../lib/email-change.js');
      for (const p of [await both(), await world.person('plain')]) {
        for (const actorAccountId of ['', randomUUID()]) {
          vendors.calls.length = 0;
          const answer = await changeEmail({ organizationId: org, actorAccountId, personId: p.id, newEmail: at('new'), mayChangeAccounts: true, audit: async () => { throw new Error('must not get this far'); } });
          expect(answer).toMatchObject({ ok: false });
          expect([403, 404]).toContain((answer as { status: number }).status);
          expect([vendors.changes(), (await stored(p)).person]).toEqual([[], p.email]);
        }
      }
    });
  });

  describe('signing in to Helios', () => {
    const pinned = async (p: TestPerson) => world.db.query(
      `SELECT core_set_sign_in_provider($1, (SELECT id FROM sign_in_providers WHERE organization_id = $2 AND provider_key = 'google'), $3)`,
      [p.id, org, world.owner.id]);
    beforeAll(async () => {
      await world.db.query(
        `INSERT INTO sign_in_providers (organization_id, kind, provider_key, name, updated_by) VALUES ($1, 'social_google', 'google', 'Google', $2) ON CONFLICT DO NOTHING`,
        [org, world.owner.id]);
    });

    it('what Helios remembers of their access is read again', async () => {
      const { requestAccess } = await import('../../lib/session-gate.js');
      const p = await world.person('signed-in');
      expect(await requestAccess(p.id)).toMatchObject({ allowed: true, mustChangePassword: false });
      await world.db.query('UPDATE accounts SET must_change_password = true WHERE id = $1', [p.id]);
      expect(await requestAccess(p.id)).toMatchObject({ mustChangePassword: false });
      expect((await change(world.admin, p, { email: at('new') })).status).toBe(200);
      expect(await requestAccess(p.id)).toMatchObject({ mustChangePassword: true });
    });

    it('with Google: a move to another domain is said before it is confirmed', async () => {
      const p = await world.person('google-signer', { google: true });
      await pinned(p);
      const res = await refuses(p, { email: at('new', second) }, [409, 'account_confirmation_required']);
      expect(res.body.error.message).toContain('They will no longer be able to sign in to Helios');
      const same = await refuses(p, { email: at('new') }, [409, 'account_confirmation_required']);
      expect(same.body.error.message).toContain('They go on signing in to Helios with Google.');
    });

    it('a domain whose sign-in rules do not allow their role: refused before a vendor is asked', async () => {
      const p = await world.person('role-holder', { google: true, role: 'technician' });
      await world.db.query(
        `INSERT INTO sign_in_domains (organization_id, domain, audience, default_role_id, maximum_role_id, updated_by)
         VALUES ($1, $2, 'external', core_member_role($1), core_member_role($1), $3)`, [org, second, world.owner.id]);
      try {
        await refuses(p, { email: at('new', second) }, [409, 'sign_in_rule']);
      } finally {
        await world.db.query('DELETE FROM sign_in_domains WHERE organization_id = $1 AND domain = $2', [org, second]);
      }
    });
  });

  describe('two at once', () => {
    it('the second edit of the same person is told to wait, and one change is made', async () => {
      const p = await both();
      const [a, b] = [at('a'), at('b')];
      const ask = async (email: string) => (await change(world.admin, p, { email })).body.error.details.confirm_email_change;
      const [ca, cb] = [await ask(a), await ask(b)];
      let second: request.Response | undefined;
      vendors.state.onCall = async (method) => {
        if (method === 'users.update' && !second) second = await change(world.owner, p, { email: b, confirm_email_change: cb });
      };
      const first = await change(world.admin, p, { email: a, confirm_email_change: ca });
      expect(first.status).toBe(200);
      expect(code(second!)).toEqual([409, 'email_change_running']);
      expect(await stored(p)).toEqual(all(a));
    });

    it('two people cannot be given one address', async () => {
      const [p, other] = [await both('one'), await both('two')];
      const email = at('wanted');
      const asked = (await change(world.admin, other, { email })).body.error.details.confirm_email_change;
      let second: request.Response | undefined;
      vendors.state.onCall = async (method) => {
        if (method === 'users.update' && !second) second = await change(world.owner, other, { email, confirm_email_change: asked });
      };
      expect((await confirmed(world.admin, p, email)).status).toBe(200);
      expect(code(second!)).toEqual([409, 'email_change_running']);
      vendors.clear();
      await refuses(other, { email, confirm_email_change: asked }, [409, 'email_held']);
    });

    it('the lock is let go afterwards, also after a refusal', async () => {
      const p = await both();
      await refuses(p, { email: at('new', 'elsewhere.example') }, [409, 'domain_not_verified']);
      await refuses(p, { email: at('new') }, [409, 'account_confirmation_required']);
      const held = await world.db.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = (hashtext('helios.email_change')::bigint & 4294967295)::oid`);
      expect(held.rows[0].n).toBe(0);
    });
  });

  describe('the next sync', () => {
    // A sync takes its time over every account: only the ones these tests are about.
    beforeEach(() => {
      for (const id of [...vendors.google.keys()]) if (id !== world.connectedAdmin.id) vendors.google.delete(id);
      vendors.microsoft.clear();
    });
    const runs = async () => { await sync.google(); await sync.secondGoogle(); await sync.microsoft(); };

    it('keeps the new address and makes no second person', async () => {
      const p = await both();
      const email = at('new');
      await runs();
      expect((await confirmed(world.admin, p, email)).status).toBe(200);
      await runs();
      expect(await stored(p)).toEqual(all(email));
      expect([await peopleAt(email), await peopleAt(p.email)]).toEqual([[p.id], []]);
    });

    it('a list that still has the old address does not take the change back', async () => {
      const p = await both();
      const email = at('new');
      expect((await confirmed(world.admin, p, email)).status).toBe(200);
      const google = vendors.google.get(p.googleId)!;
      const microsoft = vendors.microsoft.get(p.microsoftId)!;
      Object.assign(google, { primaryEmail: p.email, aliases: [] });
      Object.assign(microsoft, { userPrincipalName: p.email, mail: p.email, proxyAddresses: [] });
      await runs();
      expect(await stored(p)).toEqual(all(email));
      expect([await peopleAt(email), await peopleAt(p.email)]).toEqual([[p.id], []]);
      const copies = await world.db.query(
        `SELECT email FROM gw_synced_users WHERE google_id = $1 UNION ALL SELECT email FROM ms_synced_users WHERE ms_id = $2 UNION ALL SELECT upn FROM ms_synced_users WHERE ms_id = $2`,
        [p.googleId, p.microsoftId]);
      expect(copies.rows.map((r: Fields) => r['email'])).toEqual([email, email, email]);

      // Later, an old address that is still listed was given back there.
      const { staleListing } = await import('../../lib/account-address.js');
      expect(staleListing.window).toBe('1 hour');
      staleListing.window = '0 seconds';
      try {
        await sync.google();
      } finally {
        staleListing.window = '1 hour';
      }
      expect((await stored(p)).person).toBe(p.email);
    });

    it('a sync that runs in the middle of the change', async () => {
      const p = await both();
      const email = at('new');
      await runs();
      let ran = 0;
      vendors.state.onMicrosoftCall = async (method) => {
        if (method === 'updateUser' && ran++ === 0) await sync.google();
      };
      expect((await confirmed(world.admin, p, email)).status).toBe(200);
      expect(ran).toBe(1);
      expect(await stored(p)).toEqual(all(email));
      await runs();
      expect(await stored(p)).toEqual(all(email));
      expect(await peopleAt(p.email)).toEqual([]);
    });

    it('a sync that read its list before the change and writes it after', async () => {
      const p = await both();
      const email = at('new');
      let done: request.Response | undefined;
      const old = structuredClone(vendors.google.get(p.googleId)!);
      vendors.state.onCall = async (method) => {
        if (method !== 'users.list' || done) return;
        done = await confirmed(world.admin, p, email);
        Object.assign(vendors.google.get(p.googleId)!, old);
      };
      await sync.google();
      expect(done!.status).toBe(200);
      expect(await stored(p)).toEqual(all(email));
      expect(await peopleAt(p.email)).toEqual([]);
    });

    it.each(['Helios stopped after Google had changed it', 'Google did not confirm it, and made it later'])(
      '%s: a sync takes what each vendor has, and the person is shown as unfinished', async (how) => {
        const p = await both();
        const email = at('new');
        await runs();
        if (how.startsWith('Helios')) await stopped(p, email);
        else {
          vendors.state.addressChange.google = { status: 503 };
          expect(code(await confirmed(world.admin, p, email))).toEqual([502, 'outcome_unknown']);
          vendors.clear();
        }
        expect(await unfinished(p)).toEqual([]);
        const google = vendors.google.get(p.googleId)!;
        vendors.renameGoogle(google, email);
        await runs();
        const now = { person: email, google: email, microsoft: p.email, helios_account: p.email };
        expect(await stored(p)).toEqual(now);
        expect(await unfinished(p)).toEqual([{ source: 'microsoft_365', old_emails: [p.email] }, { source: 'helios', old_emails: [p.email] }]);
        const copy = (await world.db.query('SELECT upn, email FROM ms_synced_users WHERE ms_id = $1', [p.microsoftId])).rows[0];
        expect(copy).toEqual({ upn: p.email, email: p.email });

        // Finished from the address the person has by now.
        const done = await confirmed(world.admin, p, email);
        expect([done.status, outcomes(done)]).toEqual([200, { google_workspace: 'already_there', microsoft_365: 'changed' }]);
        expect([await stored(p), await unfinished(p)]).toEqual([all(email), []]);
      });

    it('Helios stopped before it saved: a list from before does not take back what this account is stored with', async () => {
      const p = await both();
      const email = at('new');
      await runs();
      await stopped(p, email);
      const google = vendors.google.get(p.googleId)!;
      const before = structuredClone(google);
      vendors.renameGoogle(google, email);
      await runs();
      Object.assign(google, before);
      await runs();
      expect(await stored(p)).toMatchObject({ person: email, google: email, microsoft: p.email });
    });

    it('several changes within the hour: a list from before any of them is followed to the last', async () => {
      const p = await both();
      const [b, c] = [at('b'), at('c')];
      const google = vendors.google.get(p.googleId)!;
      const microsoft = vendors.microsoft.get(p.microsoftId)!;
      const lists = [structuredClone([google, microsoft])];
      expect((await confirmed(world.admin, p, b)).status).toBe(200);
      lists.push(structuredClone([google, microsoft]));
      expect((await confirmed(world.admin, p, c)).status).toBe(200);
      for (const [oldGoogle, oldMicrosoft] of lists) {
        Object.assign(google, oldGoogle);
        Object.assign(microsoft, oldMicrosoft);
        await runs();
        expect(await stored(p)).toEqual(all(c));
      }
      // Back to the first one: the list is right again.
      Object.assign(google, { primaryEmail: c });
      Object.assign(microsoft, { userPrincipalName: c, mail: c });
      expect((await confirmed(world.admin, p, p.email)).status).toBe(200);
      await runs();
      expect(await stored(p)).toEqual(all(p.email));
    });

    it('a group that still lists the old address keeps its member', async () => {
      const p = await both();
      const address = at('team');
      vendors.groupMembers.set(address, [{ id: p.googleId, email: p.email, role: 'MEMBER' }]);
      const members = async () => (await world.db.query(
        `SELECT m.person_id FROM group_members m JOIN groups g ON g.id = m.group_id WHERE g.organization_id = $1 AND g.email = $2`, [org, address])).rows.map((r: Fields) => r['person_id']);
      const { googleWorkspaceService } = await import('../../services/google-workspace.service.js');
      const groupSync = async () => expect(await googleWorkspaceService.syncGroups(org)).toMatchObject({ success: true, count: 1 });
      try {
        await groupSync();
        expect(await members()).toEqual([p.id]);
        expect((await confirmed(world.admin, p, at('new'))).status).toBe(200);
        // Someone else has the old address by now.
        await world.db.query('UPDATE people SET email = $2 WHERE id = $1', [(await world.person('next')).id, p.email]);
        await groupSync();
        expect(await members()).toEqual([p.id]);
      } finally {
        vendors.groupMembers.clear();
      }
    });

    it('a refused change leaves nothing for a sync to keep', async () => {
      const p = await both();
      vendors.state.addressChange.google = { status: 403 };
      await confirmed(world.admin, p, at('new'));
      await runs();
      expect(await stored(p)).toEqual(all(p.email));
    });
  });

  describe('an offboarding that is still to be done', () => {
    let templateId: string;
    let runDue: () => Promise<unknown>;
    beforeAll(async () => {
      app.use('/api/v1/lifecycle', (await import('../../routes/lifecycle.routes.js')).default);
      templateId = (await world.db.query(
        `INSERT INTO offboarding_templates (organization_id, name, drive_action, email_action, account_action, remove_from_all_groups, revoke_oauth_tokens,
           sign_out_all_devices, reset_password, calendar_decline_future_meetings, calendar_transfer_meeting_ownership, remove_signature)
         VALUES ($1, 'Plain', 'keep', 'keep', 'suspend_immediately', true, false, true, true, false, false, false) RETURNING id`, [org])).rows[0].id;
      const { scheduledActionService } = await import('../../services/scheduled-action.service.js');
      // Only this organization's due actions: the database is shared with other suites.
      const pending = scheduledActionService.getPendingActions.bind(scheduledActionService);
      jest.spyOn(scheduledActionService, 'getPendingActions').mockImplementation((_all, limit) => pending(org, limit));
      runDue = () => scheduledActionService.processPendingActions(50);
    });

    const planned = async (p: TestPerson) => {
      const res = await request(app).post('/api/v1/lifecycle/offboard').set(as(world.owner)).send({ person_id: p.id, template_id: templateId, scheduled_for: '2031-01-01T09:00:00Z' });
      expect(res.status).toBe(201);
      return res.body.data.id as string;
    };
    const makeDue = (id: string) => world.db.query(`UPDATE scheduled_user_actions SET scheduled_for = now() - interval '1 minute', next_retry_at = NULL WHERE id = $1`, [id]);
    const actionRow = async (id: string) => (await world.db.query('SELECT status, retry_count, target_email, error_message FROM scheduled_user_actions WHERE id = $1', [id])).rows[0];
    /** The old address is someone else's at both vendors by the time the offboarding runs. */
    const giveAway = (p: TestPerson) => {
      const google = vendors.google.get(p.googleId)!;
      google.aliases = google.aliases.filter((a) => a !== p.email);
      const microsoft = vendors.microsoft.get(p.microsoftId)!;
      microsoft.proxyAddresses = microsoft.proxyAddresses.filter((a) => !a.toLowerCase().endsWith(p.email));
      return [vendors.addGoogle(p.email).id, vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: p.email, mail: p.email }).id];
    };
    /** Whom the calls that change something name. */
    const actedOn = () => [...new Set(vendors.changes().flatMap(({ args }) => [args?.userKey, args?.memberKey, args?.id]).filter(Boolean) as string[])].sort();
    const suspended = (p: TestPerson) => vendors.calls.some((c) => c.method === 'users.update' && c.args.userKey === p.googleId && c.args.requestBody.suspended === true);

    it('planned: it runs on the same accounts, whoever has the old address by then', async () => {
      const p = await both('leaver');
      const id = await planned(p);
      const email = at('new');
      expect((await confirmed(world.admin, p, email)).status).toBe(200);
      expect(await actionRow(id)).toMatchObject({ status: 'pending', target_email: email });
      giveAway(p);
      vendors.clear();
      await makeDue(id);
      await runDue();
      expect(await actionRow(id)).toMatchObject({ status: 'completed', error_message: null });
      expect([actedOn(), suspended(p)]).toEqual([[p.googleId, p.microsoftId].sort(), true]);
    });

    it('waiting for its next try: it goes on with the same accounts and repeats nothing', async () => {
      const p = await both('leaver');
      const id = await planned(p);
      await makeDue(id);
      vendors.refused.add('users.signOut');
      await runDue();
      expect(await actionRow(id)).toMatchObject({ status: 'pending', retry_count: 1 });
      expect(suspended(p)).toBe(true);
      vendors.clear();
      const email = at('new');
      expect((await confirmed(world.admin, p, email)).status).toBe(200);
      expect(await actionRow(id)).toMatchObject({ status: 'pending', target_email: email });
      giveAway(p);
      vendors.clear();
      await makeDue(id);
      await runDue();
      expect(await actionRow(id)).toMatchObject({ status: 'completed', error_message: null });
      // The step that failed, on the same account; what the first try did is not done again.
      expect(vendors.changes().map((c) => [c.method, c.args.userKey ?? c.args.id])).toEqual([['users.signOut', p.googleId]]);
    });
  });

  describe('every other way to change an address', () => {
    it('editing the person: refused with where to do it; the same address is ignored', async () => {
      const p = await both();
      const edit = (body: Fields) => request(app).put(`/api/v1/organization/users/${p.id}`).set(as(world.admin)).send(body);
      expect(code(await edit({ email: at('new'), bio: 'x' }))).toEqual([409, 'email_changes_separately']);
      expect(vendors.calls).toEqual([]);
      expect((await edit({ email: p.email.toUpperCase(), bio: 'x' })).status).toBe(200);
      expect(await stored(p)).toEqual(all(p.email));
    });

    it('one\'s own profile: refused with a reason', async () => {
      const p = await both();
      const res = await request(app).put('/api/v1/me/profile').set(as(p)).send({ email: at('new'), bio: 'x' });
      expect(code(res)).toEqual([400, 'email_not_editable']);
      expect(await stored(p)).toEqual(all(p.email));
    });

    it('a relayed Google call: refused for a person\'s account, by id or address', async () => {
      const p = await both();
      const relay = (key: string, body: Fields, method: 'put' | 'patch' = 'put') =>
        request(app)[method](`/api/v1/google/admin/directory/v1/users/${encodeURIComponent(key)}`).set(as(world.admin)).send(body);
      for (const key of [p.googleId, p.email.toUpperCase()]) {
        for (const method of ['put', 'patch'] as const) {
          expect(code(await relay(key, { primaryEmail: at('new') }, method))).toEqual([409, 'use_person_email']);
        }
      }
      expect(vendors.changes()).toEqual([]);
      expect((await relay(p.googleId, { primaryEmail: p.email, orgUnitPath: '/' })).status).toBe(200);
      expect((await relay(world.accountAt(at('nobody')).id, { primaryEmail: at('new') })).status).toBe(200);
    });

    it('a relayed Microsoft call: the same, for either name in any case', async () => {
      const { refusedRename } = await import('../../middleware/relayed-rename.js');
      const p = await both();
      const relay = (key: string, body: unknown, method = 'PATCH') => refusedRename('microsoft', org, method, `v1.0/users/${encodeURIComponent(key)}`, body);
      for (const body of [{ userPrincipalName: at('new') }, { MAIL: at('new') }, { mail: null as string | null }]) { // vocabulary-allow: Microsoft Graph user field
        expect(await relay(p.microsoftId.toUpperCase(), body)).toContain('Change their email address on the person');
      }
      expect(await relay(p.email, { mail: at('new') })).not.toBeNull();
      expect(await relay(p.email, { mail: p.email, jobTitle: 'x' })).toBeNull(); // vocabulary-allow: Microsoft Graph user field
      expect(await relay(p.email, { mail: at('new') }, 'POST')).toBeNull();
      expect(await relay(randomUUID(), { mail: at('new') })).toBeNull();
    });

    it('the Microsoft relay passes on what renames nobody, and refuses the rest', async () => {
      app.use((await import('../../middleware/microsoft-transparent-proxy.js')).default);
      const { encryptionService } = await import('../../services/encryption.service.js');
      await world.db.query(
        `INSERT INTO ms_credentials (organization_id, microsoft_tenant_id, client_id, client_secret_encrypted, access_token_encrypted) VALUES ($1, $2, 'c-1', $3, $3)`,
        [org, randomUUID(), encryptionService.encrypt('stand-in')]);
      const p = await both();
      const relay = (body: Fields) => request(app).patch(`/api/v1/microsoft/graph/v1.0/users/${p.microsoftId}`).set(as(world.admin)).send(body);
      expect(code(await relay({ userPrincipalName: at('new') }))).toEqual([409, 'use_person_email']); // vocabulary-allow: Microsoft Graph user field
      expect(relayed).toEqual([]);
      expect((await relay({ jobTitle: 'x' })).status).toBe(200); // vocabulary-allow: Microsoft Graph user field
      expect(relayed).toEqual([expect.stringMatching(new RegExp(`^PATCH .*/users/${p.microsoftId}$`))]);
      expect(await stored(p)).toEqual(all(p.email));
    });
  });
});
