/**
 * Whom a relayed call acts on (middleware/relay-target.ts): the target rule
 * is asked about the account Google or Microsoft will act on, and that is the
 * account the request is sent for.
 *
 * Against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { relayApp, type RelayPerson } from '../helpers/relay-app.js';
import { withNames } from '../helpers/relay-ids.js';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const DIR = 'admin/directory/v1';

run('Relayed calls and the target rule (real database)', () => {
  let relay: Awaited<ReturnType<typeof relayApp>>;
  let owner: RelayPerson, admin: RelayPerson, member: RelayPerson;
  let boss: string, msBoss: string, colleague: string;

  type Reply = Awaited<ReturnType<typeof relay.send>>;
  const google = (who: { id: string }, call: string, body?: object, as?: string) => relay.send(who, { to: 'google', call, body, as } as any);
  const graph = (who: { id: string }, call: string, body?: object) => relay.send(who, { to: 'microsoft/graph', call, body } as any);
  /** What was sent, without the hosts and queries. */
  const went = (r: Reply) => r.sent.map((s) => `${s.method} ${withNames(decodeURIComponent(new URL(s.url).pathname.slice(1)))}`);
  /** What was sent apart from Helios's own look-ups. */
  const changes = (r: Reply) => r.sent.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${withNames(decodeURIComponent(new URL(s.url).pathname.slice(1)))}`);
  const answer = (r: Reply) => [r.status, r.body.error?.code];
  const last = (r: Reply) => r.audit.at(-1) as Record<string, unknown>;
  const connectAs = (address: string) => relay.db.query('UPDATE gw_credentials SET admin_email = $2 WHERE organization_id = $1', [relay.org, address]);

  beforeAll(async () => {
    relay = await relayApp();
    ({ owner, admin, member } = relay);
    // Names the vendors know and Helios has not read.
    boss = `boss@${relay.domain}`;
    msBoss = `ms-boss@${relay.domain}`;
    colleague = `colleague@${relay.domain}`;
    relay.vendors.google.find((u) => u.id === owner.google)!.aliases.push(boss);
    relay.vendors.google.find((u) => u.id === member.google)!.aliases.push(colleague);
    relay.vendors.microsoft.find((u) => u.id === owner.microsoft)!.userPrincipalName = msBoss;
    relay.vendors.microsoft.find((u) => u.id === member.microsoft)!.userPrincipalName = colleague;
    relay.vendors.files.set('drives/owner-onedrive', { driveType: 'business', owner: { user: { id: owner.microsoft, displayName: 'O' } } })
      .set('drives/boss-onedrive', { driveType: 'business', owner: { user: { email: msBoss } } })
      .set('drives/nameless-onedrive', { driveType: 'business', owner: { user: { displayName: 'O' } } })
      .set('drives/owner-library', { driveType: 'documentLibrary', owner: { user: { id: owner.microsoft } } })
      .set('drives/member-onedrive', { driveType: 'business', owner: { user: { id: member.microsoft } } })
      .set('sites/personal-site', { id: 'personal-site', webUrl: 'https://corp-my.sharepoint.example/personal/boss' })
      .set('sites/personal-site/drive', { driveType: 'business', owner: { user: { id: owner.microsoft } } })
      .set('sites/flagged-site/drive', { driveType: 'business', owner: { user: { email: msBoss } } })
      .set('sites/flagged-site', { id: 'flagged-site', isPersonalSite: true, webUrl: 'https://corp.sharepoint.example/x' })
      .set('sites/nameless-site', { id: 'x' });
    relay.vendors.mobile.set('owner-phone', [boss]).set('member-phone', [colleague]);
  });
  beforeEach(async () => { relay.vendors.clear(); relay.vendors.atOnce.wait = 0; relay.state.domains = [relay.domain]; await connectAs(relay.connected.email); });
  afterAll(async () => { await relay.db.close(); });

  const GOOGLE_ON_OWNER: Array<[string, () => Promise<Reply>]> = [
    ['a change', () => google(admin, `PATCH ${DIR}/users/${boss}`, { orgUnitPath: '/' })],
    ['a deletion', () => google(admin, `DELETE ${DIR}/users/${encodeURIComponent(boss)}`)],
    ['an alias', () => google(admin, `POST ${DIR}/users/${boss}/aliases`, { alias: `x@${relay.domain}` })],
    ['a sign-out', () => google(admin, `POST ${DIR}/users/${boss}/signOut`)],
    ['backup codes', () => google(admin, `GET ${DIR}/users/${boss}/verificationCodes`)],
    ['app passwords', () => google(admin, `GET ${DIR}/users/${boss}/asps`)],
    ['connected apps', () => google(admin, `GET ${DIR}/users/${boss}/tokens`)],
    ['a group member by address', () => google(admin, `POST ${DIR}/groups/team@${relay.domain}/members`, { email: boss })],
    ['a group member by address and id', () => google(admin, `POST ${DIR}/groups/team@${relay.domain}/members`, { email: member.email, id: owner.google })],
    ['a member removal', () => google(admin, `DELETE ${DIR}/groups/team@${relay.domain}/members/${boss}`)],
    ['a data transfer', () => google(admin, 'POST admin/datatransfer/v1/transfers', { oldOwnerUserId: owner.google, newOwnerUserId: admin.google })],
    ['a role assignment', () => google(admin, `POST ${DIR}/customer/my_customer/roleassignments`, { roleId: '1', assignedTo: owner.google })],
    ['a licence', () => google(admin, 'POST apps/licensing/v1/product/p/sku/s/user', { userId: boss })],
    ['a licence removal', () => google(admin, `DELETE apps/licensing/v1/product/p/sku/s/user/${boss}`)],
    ['a mail setting', () => google(admin, `PUT gmail/v1/users/${boss}/settings/vacation`, {}, boss)],
    ['a mail setting as "me"', () => google(admin, 'PUT gmail/v1/users/me/settings/vacation', {}, boss)],
    ['a calendar', () => google(admin, `POST calendar/v3/calendars/${boss}/acl`, { role: 'reader' })],
    ['a phone', () => google(admin, `POST ${DIR}/customer/my_customer/devices/mobile/owner-phone/action`, { action: 'admin_account_wipe' })],
  ];
  it.each(GOOGLE_ON_OWNER)('Google: %s on an owner under a name Helios has not read is refused for an administrator', async (_what, call) => {
    const r = await call();
    expect(answer(r)).toEqual([403, 'owner_only']);
    expect(r.sent.filter((s) => !/^GET .*\/(users|devices\/mobile)\/[^/]+$/.test(`${s.method} ${new URL(s.url).pathname}`))).toEqual([]);
    expect(last(r)).toMatchObject({ outcome: 'failure', status_code: 403, error: 'target-denied: owner_only' });
  });

  const ref = (id: string) => ({ '@odata.id': `https://graph.microsoft.com/v1.0/users/${id}` });
  const GRAPH_ON_OWNER: Array<[string, () => Promise<Reply>]> = [
    ['a change', () => graph(admin, `PATCH v1.0/users/${msBoss}`, { department: 'x' })],
    ['a deletion', () => graph(admin, `DELETE v1.0/users/${msBoss}`)],
    ['a licence', () => graph(admin, `POST beta/users/${msBoss}/assignLicense`, {})],
    ['sign-in methods', () => graph(admin, `GET v1.0/users/${msBoss}/authentication/methods`)],
    ['a group member', () => graph(admin, 'POST v1.0/groups/g1/members/$ref', ref(msBoss))],
    ['a member removal', () => graph(admin, `DELETE v1.0/groups/g1/members/${owner.microsoft}/$ref`)],
    ['a directory role', () => graph(admin, 'POST v1.0/directoryRoles/r1/members/$ref', ref(owner.microsoft))],
    ['a role assignment', () => graph(admin, 'POST v1.0/roleManagement/directory/roleAssignments', { principalId: owner.microsoft })],
    ['the directory object', () => graph(admin, `DELETE v1.0/directoryObjects/${owner.microsoft.toUpperCase()}`)],
    ['the id in braces', () => graph(admin, `PATCH v1.0/users/%7B${owner.microsoft}%7D`, { department: 'x' })],
    ['a file in their OneDrive', () => graph(admin, 'PATCH v1.0/drives/owner-onedrive/items/plan-item', { name: 'x' })],
    ['a OneDrive that gives their address', () => graph(admin, 'DELETE v1.0/drives/boss-onedrive/items/plan-item')],
    ['a OneDrive named beneath a site', () => graph(admin, 'POST v1.0/sites/team-site/drives/owner-onedrive/items/plan-item/invite', {})],
    ['mail notifications', () => graph(admin, 'POST v1.0/subscriptions', { resource: `users/${msBoss}/messages` })],
  ];
  it.each(GRAPH_ON_OWNER)('Microsoft: %s on an owner is refused for an administrator', async (_what, call) => {
    const r = await call();
    expect(answer(r)).toEqual([403, 'owner_only']);
    expect(r.sent.filter((s) => !/^GET .*\/(users|drives|sites)\/[^/]+$/.test(`${s.method} ${new URL(s.url).pathname}`))).toEqual([]);
  });

  it('Microsoft: a document library and a team site are nobody\'s; the site behind someone\'s OneDrive is theirs', async () => {
    const library = await graph(admin, 'PATCH v1.0/drives/owner-library/items/plan-item', { name: 'x' });
    expect(went(library)).toEqual(['GET v1.0/drives/owner-library', 'PATCH v1.0/drives/owner-library/items/plan-item']);
    const site = await graph(admin, 'POST v1.0/sites/team-site/lists', { displayName: 'x' });
    expect(went(site)).toEqual(['GET v1.0/sites/team-site', 'POST v1.0/sites/team-site/lists']);
    for (const id of ['personal-site', 'flagged-site']) {
      const r = await graph(admin, `POST v1.0/sites/${id}/lists`, { displayName: 'x' });
      expect([...answer(r), changes(r)]).toEqual([403, 'owner_only', []]);
      expect(changes(await graph(owner, `POST v1.0/sites/${id}/lists`, { displayName: 'x' }))).toEqual([`POST v1.0/sites/${id}/lists`]);
    }
    for (const call of ['PATCH v1.0/drives/nameless-onedrive/items/plan-item', 'POST v1.0/sites/nameless-site/lists']) {
      const r = await graph(owner, call, {});
      expect([...answer(r), changes(r)]).toEqual([502, 'lookup_failed', []]);
    }
    const gone = await graph(owner, 'PATCH v1.0/drives/no-onedrive/items/plan-item', {});
    expect([gone.status, changes(gone)]).toEqual([404, []]);
  });

  it('the owner does the same', async () => {
    const r = await google(owner, `PATCH ${DIR}/users/${boss}`, { orgUnitPath: '/' });
    expect(r.status).toBe(200);
    expect(went(r)).toEqual([`GET ${DIR}/users/${boss}`, `PATCH ${DIR}/users/${owner.google}`]);
    const m = await graph(owner, `PATCH v1.0/users/${msBoss}`, { department: 'x' });
    expect(went(m)).toEqual([`GET v1.0/users/${msBoss}`, `PATCH v1.0/users/${owner.microsoft}`]);
  });

  describe('an account Helios does not know', () => {
    it('is read once, and the change is sent to its id; the audit entry says so', async () => {
      const r = await google(admin, `PATCH ${DIR}/users/${colleague}`, { orgUnitPath: '/' });
      expect(went(r)).toEqual([`GET ${DIR}/users/${colleague}`, `PATCH ${DIR}/users/${member.google}`]);
      expect(r.sent[0]!.subject).toBe(relay.connected.email);
      expect(last(r)).toMatchObject({ target_id: `${DIR}/users/${colleague}`, sent_path: `${DIR}/users/${member.google}`, account_ids: [member.google] });
      const m = await graph(admin, 'POST v1.0/groups/g1/members/$ref', ref(colleague));
      expect(went(m)).toEqual([`GET v1.0/users/${colleague}`, 'POST v1.0/groups/g1/members/$ref']);
      expect(m.sent[1]!.body).toEqual({ '@odata.id': `https://graph.microsoft.com/v1.0/directoryObjects/${member.microsoft}` });
    });
    it('one named by the id Helios has linked is not read, and a read never is', async () => {
      expect(went(await google(admin, `PATCH ${DIR}/users/${member.google}`, { orgUnitPath: '/' }))).toEqual([`PATCH ${DIR}/users/${member.google}`]);
      expect(went(await graph(admin, `PATCH v1.0/users/${member.microsoft.toUpperCase()}`, { department: 'x' }))).toEqual([`PATCH v1.0/users/${member.microsoft.toUpperCase()}`]);
      expect(went(await google(admin, `GET ${DIR}/users/${colleague}`))).toEqual([`GET ${DIR}/users/${colleague}`]);
    });
    it('an address the vendor accepts as an address only stays as typed', async () => {
      const r = await google(admin, `PUT gmail/v1/users/${colleague}/settings/vacation`, {}, colleague);
      expect(went(r)).toEqual([`GET ${DIR}/users/${colleague}`, `PUT gmail/v1/users/${colleague}/settings/vacation`]);
    });
    it('the vendor has none: its own answer, and nothing is changed', async () => {
      for (const r of [await google(admin, `DELETE ${DIR}/users/nobody@${relay.domain}`), await graph(admin, `DELETE v1.0/users/nobody@${relay.domain}`)]) {
        expect(r.status).toBe(404);
        expect(changes(r)).toEqual([]);
        expect(last(r)).toMatchObject({ outcome: 'failure', status_code: 404 });
      }
      expect((await google(admin, `DELETE ${DIR}/users/nobody@${relay.domain}`)).body.error.message).toBe('Resource Not Found: userKey');
    });
    it.each<[string, unknown]>([
      ['an error', { status: 500, data: { error: {} } }], ['a refusal', { status: 403, data: { error: {} } }],
      ['no answer', 'no answer'], ['something else', { status: 200, data: '<html></html>' }],
      ['another account', { status: 200, data: { id: '999', primaryEmail: 'else@corp.test', userPrincipalName: 'else@corp.test' } }],
    ])('the vendor gives %s: 502, and nothing is changed', async (_what, given) => {
      relay.vendors.instead.push({ when: /^GET .*\/users\//, answer: given as any });
      for (const r of [
        await google(admin, `PATCH ${DIR}/users/${colleague}`, { orgUnitPath: '/' }), await graph(admin, `PATCH v1.0/users/${colleague}`, {}),
        await google(admin, `POST ${DIR}/groups/team@${relay.domain}/members`, { email: colleague }),
        await google(admin, `GET ${DIR}/users/${colleague}/verificationCodes`),
      ]) {
        expect(answer(r)).toEqual([502, 'lookup_failed']);
        expect(r.sent).toHaveLength(1);
        expect(last(r)).toMatchObject({ outcome: 'failure', status_code: 502, error: 'target-unread' });
      }
    });
    it('a vendor that asks to wait gives its own answer, and nothing is changed', async () => {
      const data = { error: { code: 429, message: 'Slow down' } };
      relay.vendors.instead.push({ when: /^GET .*\/(users|drives)\//, answer: { status: 429, data, headers: { 'retry-after': '17' } } });
      for (const r of [
        await google(admin, `PATCH ${DIR}/users/${colleague}`, { orgUnitPath: '/' }), await graph(admin, `PATCH v1.0/users/${colleague}`, {}), await graph(admin, 'PATCH v1.0/drives/sales-library/items/plan-item', {}),
      ]) {
        expect([r.status, r.body, r.retryAfter, r.sent.length]).toEqual([429, data, '17', 1]);
        expect(last(r)).toMatchObject({ outcome: 'failure', status_code: 429 });
      }
    });
    it('Microsoft answers with another account than the one asked for, by its name or its id: 502, and nothing is changed', async () => {
      const other = relay.atVendors(`answered-${Math.random().toString(36).slice(2)}`);
      const { id, userPrincipalName, mail } = relay.vendors.microsoft.find((u) => u.id === other.microsoft)!;
      relay.vendors.instead.push({ when: /^GET .*\/users\//, answer: { status: 200, data: { id, userPrincipalName, mail, proxyAddresses: [], accountEnabled: true } } });
      for (const key of [colleague, '66666666-0000-4000-8000-000000000009']) {
        const r = await graph(admin, `PATCH v1.0/users/${key}`, { department: 'x' });
        expect([answer(r), changes(r)]).toEqual([[502, 'lookup_failed'], []]);
      }
      expect((await graph(admin, `PATCH v1.0/users/${other.upn}`, { department: 'x' })).status).toBe(204);
    });
    it('a member of another workspace is added when Google gave this one\'s domains', async () => {
      relay.vendors.instead.push({ when: /^GET .*else\.example/, answer: { status: 403, data: { error: { code: 403 } } } });
      const add = () => google(admin, `POST ${DIR}/groups/team@${relay.domain}/members`, { email: 'guest@else.example' });
      expect((await add()).status).toBe(200);
      const { forgetAllowedImpersonationDomains } = await import('../../lib/google-delegation-subject.js');
      relay.state.domains = null;
      forgetAllowedImpersonationDomains(relay.org);
      expect(answer(await add())).toEqual([502, 'lookup_failed']);
      forgetAllowedImpersonationDomains(relay.org);
    });
  });

  describe('a linked account named by an address', () => {
    let leaver: RelayPerson;
    /** The leaver's address is given to someone else at both vendors; Helios has not read that yet. */
    const giveAway = (to: { google: string; microsoft: string }) => {
      const g = relay.vendors.google.find((u) => u.id === leaver.google)!;
      const m = relay.vendors.microsoft.find((u) => u.id === leaver.microsoft)!;
      g.primaryEmail = m.userPrincipalName = `former-${leaver.email}`;
      relay.vendors.google.find((u) => u.id === to.google)!.aliases.push(leaver.email);
      relay.vendors.microsoft.find((u) => u.id === to.microsoft)!.userPrincipalName = leaver.email;
    };
    beforeEach(async () => { leaver = await relay.person(`leaver-${Math.random().toString(36).slice(2)}`); });

    it('is read once, and the change is sent to its id where the vendor takes one', async () => {
      const g = await google(admin, `DELETE ${DIR}/users/${leaver.email}/aliases/x@${relay.domain}`);
      expect(went(g)).toEqual([`GET ${DIR}/users/${leaver.email}`, `DELETE ${DIR}/users/${leaver.google}/aliases/x@${relay.domain}`]);
      expect(last(g)).toMatchObject({ account_ids: [leaver.google] });
      expect(went(await google(admin, `GET ${DIR}/users/${leaver.email}/verificationCodes`))).toEqual([`GET ${DIR}/users/${leaver.email}`, `GET ${DIR}/users/${leaver.google}/verificationCodes`]);
      expect(went(await graph(admin, `PATCH v1.0/users/${leaver.upn}`, { accountEnabled: false }))).toEqual([`GET v1.0/users/${leaver.upn}`, `PATCH v1.0/users/${leaver.microsoft}`]);
      // Gmail takes the address: the one that was read. Acting as someone and naming them is one reading.
      const mail = `gmail/v1/users/${leaver.email}/settings/vacation`;
      expect(went(await google(admin, `PUT ${mail}`, {}, leaver.email))).toEqual([`GET ${DIR}/users/${leaver.email}`, `PUT ${mail}`]);
    });

    it('is not changed when the address is another account\'s now, whoever has it', async () => {
      const other = relay.atVendors(`next-${leaver.id}`);
      giveAway(other);
      const calls = async () => [
        await google(admin, `PATCH ${DIR}/users/${leaver.email}`, { suspended: true }), await google(admin, `PUT ${DIR}/users/${leaver.email}`, { password: 'a-long-word' }),
        await google(admin, `GET ${DIR}/users/${leaver.email}/verificationCodes`), await google(admin, `PUT gmail/v1/users/me/settings/vacation`, {}, leaver.email),
        await google(admin, `POST ${DIR}/groups/team@${relay.domain}/members`, { email: leaver.email }),
        await google(admin, 'POST apps/licensing/v1/product/p/sku/s/user', { userId: leaver.email }),
        await graph(admin, `PATCH v1.0/users/${leaver.upn}`, { accountEnabled: false }), await graph(admin, `DELETE v1.0/users/${leaver.upn}`),
        await graph(admin, 'POST v1.0/teams/t1/members', { 'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${leaver.upn}')` }),
      ];
      for (const r of await calls()) {
        expect([answer(r), changes(r), r.sent.length]).toEqual([[409, 'address_moved'], [], 1]);
        expect(r.body.error.message).toContain('directory sync');
        expect(last(r)).toMatchObject({ outcome: 'failure', status_code: 409, error: 'address-moved' });
      }
      // By its id it is the account Helios has.
      expect((await google(admin, `PATCH ${DIR}/users/${leaver.google}`, { suspended: true })).status).toBe(200);
      expect((await graph(admin, `PATCH v1.0/users/${leaver.microsoft}`, { accountEnabled: false })).status).toBe(204);
    });

    it('nobody has the address any more: the vendor\'s answer', async () => {
      relay.vendors.google.find((u) => u.id === leaver.google)!.primaryEmail = `former-${leaver.email}`;
      const r = await google(admin, `PATCH ${DIR}/users/${leaver.email}`, { suspended: true });
      expect([r.status, changes(r)]).toEqual([404, []]);
    });

    it('the account Helios connects to Google as is not read for a change made as it', async () => {
      await connectAs(leaver.email);
      expect(went(await google(admin, 'POST drive/v3/files', {}))).toEqual(['POST drive/v3/files']);
    });

    it('something is judged as its holder\'s by the id, and by an address only without one', async () => {
      relay.vendors.instead.push({ when: /^GET .*members\/m-1$/, answer: { status: 200, data: { id: 'm-1', userId: leaver.microsoft, email: `other-${leaver.email}` } } });
      expect(went(await graph(admin, 'DELETE v1.0/teams/t1/members/m-1'))).toEqual(['GET v1.0/teams/t1/members/m-1', 'DELETE v1.0/teams/t1/members/m-1']);
      relay.vendors.mobile.set('leaver-phone', [leaver.email]);
      const phone = `${DIR}/customer/my_customer/devices/mobile/leaver-phone`;
      expect(went(await google(admin, `DELETE ${phone}`))).toEqual([`GET ${phone}`, `GET ${DIR}/users/${leaver.email}`, `DELETE ${phone}`]);
    });
  });

  describe('a role or a grant named by its own id', () => {
    const CUSTOMER = `${DIR}/customer/my_customer`;
    /** The call, and what a read of the same address gives for this holder. */
    const KINDS: Array<[call: string, held: (id: string | null) => object]> = [
      [`google DELETE ${CUSTOMER}/roleassignments/77`, (id) => ({ roleAssignmentId: '77', roleId: '9', assignedTo: id })],
      ['graph DELETE v1.0/roleManagement/directory/roleAssignments/as-1', (id) => ({ id: 'as-1', principalId: id })],
      ['graph DELETE v1.0/servicePrincipals/s1/appRoleAssignedTo/as-1', (id) => ({ id: 'as-1', principalId: id, principalType: 'User' })],
      ["graph DELETE v1.0/servicePrincipals(appId='s1')/appRoleAssignments/as-1", (id) => ({ id: 'as-1', principalId: id })],
      ['graph DELETE v1.0/oauth2PermissionGrants/gr-1', (id) => ({ id: 'gr-1', consentType: 'Principal', principalId: id })],
      ['graph PATCH v1.0/oauth2PermissionGrants/gr-1', (id) => ({ id: 'gr-1', consentType: 'Principal', principalId: id })],
      ['graph DELETE v1.0/scopedRoleMemberships/s-1', (id) => ({ id: 's-1', roleMemberInfo: { id } })],
      ['graph DELETE v1.0/directory/administrativeUnits/u1/scopedRoleMembers/s-1', (id) => ({ id: 's-1', roleMemberInfo: { id } })],
    ];
    it.each(KINDS)('%s is judged as its holder\'s', async (call, held) => {
      const [to, method, path] = call.split(' ') as [string, string, string];
      const as = (who: RelayPerson, id: string | null, answered: Partial<{ status: number; data: unknown }> = {}) => {
        relay.vendors.instead.splice(0, Infinity, {
          when: { test: (said: string) => said.startsWith('GET ') && decodeURIComponent(said).includes(path) } as RegExp,
          answer: { status: 200, data: held(id), ...answered },
        });
        return (to === 'google' ? google : graph)(who, `${method} ${path}`, method === 'PATCH' ? { scope: 'User.Read' } : undefined);
      };
      const holder = to === 'google' ? 'google' : 'microsoft';
      const refused = await as(admin, owner[holder]);
      expect([answer(refused), changes(refused)]).toEqual([[403, 'owner_only'], []]);
      expect(last(refused)).toMatchObject({ outcome: 'failure', status_code: 403 });
      const sent = [`${method} ${path}`];
      const own = await as(owner, owner[holder]);
      expect([own.status < 300, changes(own)]).toEqual([true, sent]);
      expect(went(await as(admin, member[holder]))).toEqual([`GET ${path}`, ...sent]);
      // A group's, and one that is nobody's.
      for (const id of [holder === 'google' ? '03abc' : '66666666-0000-4000-8000-000000000001', null]) expect(changes(await as(admin, id))).toEqual(sent);
      const gone = await as(admin, null, { status: 404 });
      expect([gone.status, changes(gone)]).toEqual([404, []]);
      for (const answered of [{ status: 500 }, { data: { id: 'as-1' } }]) {
        const r = await as(owner, null, answered);
        expect([answer(r), changes(r)]).toEqual([[502, 'lookup_failed'], []]);
      }
    });
  });

  it('a role assignment given to someone else is judged as theirs too', async () => {
    relay.vendors.files.set('roleManagement/directory/roleAssignments/as-2', { principalId: member.microsoft }).set('servicePrincipals/s1/appRoleAssignedTo/as-2', { principalId: member.microsoft })
      .set(`${DIR}/customer/my_customer/roleassignments/78`, { assignedTo: member.google });
    for (const call of [
      (id: 'owner' | 'admin') => graph(admin, 'PATCH v1.0/roleManagement/directory/roleAssignments/as-2', { principalId: relay[id].microsoft }),
      (id: 'owner' | 'admin') => graph(admin, 'PATCH v1.0/servicePrincipals/s1/appRoleAssignedTo/as-2', { principalId: relay[id].microsoft }),
      (id: 'owner' | 'admin') => google(admin, `PATCH ${DIR}/customer/my_customer/roleassignments/78`, { assignedTo: relay[id].google }),
    ]) {
      expect(answer(await call('owner'))).toEqual([403, 'owner_only']);
      expect((await call('admin')).status).toBeLessThan(300);
    }
  });

  describe('a call that names many accounts', () => {
    const many = (n: number, last?: string) => {
      const names = Array.from({ length: n }, (_, i) => relay.atVendors(`many-${n}-${i}`).upn);
      if (last) names[n - 1] = last;
      return { values: names.map((name) => ({ '@odata.type': 'microsoft.graph.aadUserConversationMember', roles: ['owner'], 'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${name}')` })) };
    };
    const add = (body: object) => graph(admin, 'POST v1.0/teams/t1/members/add', body);

    it('they are read a few at a time, and all sent by id', async () => {
      relay.vendors.atOnce.most = 0;
      relay.vendors.atOnce.wait = 20;
      const r = await add(many(200));
      expect(r.status).toBe(200);
      expect(r.sent).toHaveLength(201);
      expect(relay.vendors.atOnce.most).toBeGreaterThan(1);
      expect(relay.vendors.atOnce.most).toBeLessThanOrEqual(10);
      const sent = (r.sent.at(-1)!.body as ReturnType<typeof many>).values.map((v) => v['user@odata.bind']);
      expect(sent.every((to) => /^https:\/\/graph\.microsoft\.com\/v1\.0\/directoryObjects\/[0-9a-f-]{36}$/.test(to))).toBe(true);
      expect(new Set(sent).size).toBe(200);
    });
    it('an owner among them is found; one that cannot be read stops the reading', async () => {
      const r = await add(many(30, msBoss));
      expect([answer(r), changes(r)]).toEqual([[403, 'owner_only'], []]);
      const known = await add(many(12, owner.upn));
      expect([answer(known), known.sent]).toEqual([[403, 'owner_only'], []]);
      relay.vendors.instead.push({ when: /^GET /, answer: { status: 500, data: {} } });
      const unread = await add(many(100));
      expect(answer(unread)).toEqual([502, 'lookup_failed']);
      expect(unread.sent.length).toBeLessThanOrEqual(10);
    });
    it('more than 200 are not passed on, whether Helios knows them or not', async () => {
      const r = await add(many(201));
      expect([answer(r), r.sent]).toEqual([[400, 'refused_shape'], []]);
      expect(r.body.error.message).toContain('200');
    });
  });

  describe('the account Google acts as', () => {
    beforeEach(() => connectAs(owner.email));
    it.each([
      ['PUT gmail/v1/users/me/settings/vacation'], ['GET gmail/v1/users/me/messages'], ['POST calendar/v3/calendars/primary/events'], ['POST calendar/v3/calendars'],
      ['POST drive/v3/files/f1/permissions'], ['DELETE drive/v3/files/f1'],
    ])('is an owner: %s is refused for an administrator, and goes on for the owner', async (call) => {
      const r = await google(admin, call, call.startsWith('GET') ? undefined : {});
      expect([answer(r), r.sent]).toEqual([[403, 'owner_only'], []]);
      expect((await google(owner, call, call.startsWith('GET') ? undefined : {})).status).toBeLessThan(300);
    });
    it('calls as someone else go on', async () => {
      expect((await google(admin, 'POST drive/v3/files', {}, member.email)).status).toBe(200);
      expect((await google(admin, 'GET drive/v3/files', undefined, member.email)).status).toBe(200);
      expect((await google(admin, 'POST calendar/v3/freeBusy', { items: [] })).status).toBe(200);
    });
  });

  describe('Google: a read of someone\'s mail, calendar and files', () => {
    const file = (address: string) => ({ id: 'x', owners: [{ emailAddress: address }] });
    beforeAll(() => {
      relay.vendors.files.set('drive/v3/files/owner-file', file(boss)).set('drive/v3/files/member-file', file(colleague)).set('drive/v3/files/shared-file', { id: 'shared-file', driveId: 'shared-drive' })
        .set('drive/v3/files/silent-file', { id: 'silent-file' }).set('drive/v3/drives/shared-drive', { id: 'shared-drive' });
    });
    const OF_THE_OWNER: Array<[string, () => [call: string, body?: object, as?: string]]> = [
      ['messages', () => [`GET gmail/v1/users/${boss}/messages`]], ['messages, as them', () => ['GET gmail/v1/users/me/messages', undefined, boss]],
      ['events', () => [`GET calendar/v3/calendars/${owner.email}/events`]], ['events under a name Helios has not read', () => [`GET calendar/v3/calendars/${encodeURIComponent(boss)}/events`]],
      ['events by an id', () => [`GET calendar/v3/calendars/${owner.google}/events`]], ['events, as a colleague', () => [`GET calendar/v3/calendars/${boss}/events`, undefined, member.email]],
      ['who may see a calendar', () => [`GET calendar/v3/calendars/${boss}/acl`]], ['calendar notifications', () => [`POST calendar/v3/calendars/${boss}/events/watch`, {}]],
      ['when they are busy', () => ['POST calendar/v3/freeBusy', { items: [{ id: colleague }, { id: boss }] }]], ['files, as them', () => ['GET drive/v3/files', undefined, boss]],
      ['a file', () => ['GET drive/v3/files/owner-file?alt=media']], ['a file, as a colleague', () => ['GET drive/v2/files/owner-file/permissions', undefined, member.email]],
    ];
    it.each(OF_THE_OWNER)('an owner\'s is for an owner: %s', async (_what, call) => {
      const r = await google(admin, ...call());
      expect(answer(r)).toEqual([403, 'owner_only']);
      expect(last(r)).toMatchObject({ outcome: 'failure', status_code: 403, error: 'target-denied: owner_only' });
      expect(r.sent.every((s) => s.method === 'GET' && /\/users\/[^/]+\?projection=basic$|\/drive\/v3\/files\/[\w-]+\?supportsAllDrives/.test(s.url))).toBe(true);
      expect((await google(owner, ...call())).status).toBe(200);
    });
    const OWN = ['gmail/v1/users/me/messages', 'calendar/v3/calendars/primary/events', 'calendar/v3/users/me/calendarList', 'calendar/v3/users/me/settings', 'drive/v3/files', 'drive/v3/about?fields=user', 'drive/v3/changes?pageToken=1',
      'drive/v2/files?corpora=user&driveId=shared-drive', 'drive/v3/files?driveId=shared-drive', 'drive/v3/files?corpora=drive&corpora=user&driveId=shared-drive', 'drive/v2/files?corpora=drive&corpus=DEFAULT&driveId=shared-drive', 'drive/v3/files/member-file', 'drive/v9/files'];
    it.each(OWN)('of the account Helios connects with, when that is an owner\'s: %s', async (path) => {
      await connectAs(owner.email);
      const r = await google(admin, `GET ${path}`);
      expect([answer(r), r.sent.filter((s) => !/supportsAllDrives/.test(s.url))]).toEqual([[403, 'owner_only'], []]);
      expect(went(await google(owner, `GET ${path}`))).toEqual([`GET ${path.split('?')[0]}`]);
      await connectAs(relay.connected.email);
      expect((await google(admin, `GET ${path}`)).status).toBe(200);
    });
    it('and "primary" in a list of calendars is that account\'s', async () => {
      await connectAs(owner.email);
      expect(answer(await google(admin, 'POST calendar/v3/freeBusy', { items: [{ id: 'primary' }] }))).toEqual([403, 'owner_only']);
    });
    it('shared drives, shared calendars and rooms are read as before, whichever account Helios connects with', async () => {
      await connectAs(owner.email);
      for (const path of ['drive/v3/files/generateIds', 'drive/v3/drives?useDomainAdminAccess=true', 'drive/v3/drives/shared-drive', 'drive/v2/teamdrives', 'calendar/v3/colors', 'calendar/v3/calendars/c_1@group.calendar.google.com/events', 'calendar/v3/calendars/c_1%40resource.calendar.google.com/events',
        'calendar/v3/calendars/en.canadian%23holiday%40group.v.calendar.google.com/events', `${DIR}/users/${owner.google}`, `${DIR}/users/${boss}/aliases`, `${DIR}/groups`]) {
        expect(went(await google(admin, `GET ${path}`))).toEqual([`GET ${decodeURIComponent(path.split('?')[0]!)}`]);
      }
      for (const path of ['drive/v3/files/shared-file', 'drive/v3/files/shared-file/permissions?supportsAllDrives=true', 'drive/v3/files/shared-drive/permissions?useDomainAdminAccess=true', 'drive/v3/files?corpora=drive&driveId=shared-drive', 'drive/v3/changes?driveId=shared-drive&pageToken=1']) {
        const r = await google(admin, `GET ${path}`);
        expect([r.status, went(r).at(-1), r.sent[0]!.subject]).toEqual([200, `GET ${path.split('?')[0]}`, owner.email]);
      }
      expect(answer(await google(admin, 'GET drive/v3/files?corpora=drive&driveId=no-drive'))[0]).toBe(404);
    });
    it('a colleague\'s, and what Google does not have, go on to Google', async () => {
      const mail = await google(admin, `GET gmail/v1/users/${colleague}/messages`);
      expect(went(mail)).toEqual([`GET ${DIR}/users/${colleague}`, `GET gmail/v1/users/${colleague}/messages`]);
      expect((await google(admin, `GET calendar/v3/calendars/${colleague}/events`)).status).toBe(200);
      expect((await google(admin, `GET calendar/v3/calendars/team@${relay.domain}/events`)).status).toBe(200);
      const read = await google(admin, 'GET drive/v3/files/member-file', undefined, member.email);
      expect([read.status, read.sent.filter((s) => s.url.includes('/drive/')).map((s) => s.subject)]).toEqual([200, [member.email, member.email]]);
      expect(went(await google(owner, 'PATCH drive/v3/files/member-file', {}))).toEqual([`GET ${DIR}/users/${relay.connected.email}`, 'PATCH drive/v3/files/member-file']);
      const gone = await google(admin, 'GET drive/v3/files/no-file/permissions');
      expect([gone.status, went(gone)]).toEqual([404, ['GET drive/v3/files/no-file']]);
    });
    it('Microsoft: someone named by any address is looked up in the list of people, and nothing is sent when that does not say', async () => {
      const ask = (name: string) => graph(admin, `POST v1.0/users/${member.microsoft}/calendar/getSchedule`, { schedules: [name] });
      const [one, two] = [{ id: owner.microsoft, userPrincipalName: owner.upn, proxyAddresses: ['smtp:both@corp.example'] }, { id: member.microsoft, userPrincipalName: colleague, proxyAddresses: ['smtp:both@corp.example'] }];
      const nobody = await ask('nobody@corp.example');
      expect([nobody.status, went(nobody)]).toEqual([200, ['GET v1.0/users', `POST v1.0/users/${member.microsoft}/calendar/getSchedule`]]);
      const stranger = relay.atVendors('unknown').microsoft;
      expect(went(await ask(stranger))).toEqual([`GET v1.0/users/${stranger}`, `POST v1.0/users/${member.microsoft}/calendar/getSchedule`]);
      const GIVEN: Array<[given: { status: number; data: unknown }, status: number, code?: string]> = [[{ status: 200, data: { value: [one] } }, 403, 'owner_only'], [{ status: 200, data: { value: [two] } }, 200], [{ status: 200, data: { value: [two, one] } }, 502, 'lookup_failed'], [{ status: 200, data: {} }, 502, 'lookup_failed'],
        [{ status: 500, data: {} }, 502, 'lookup_failed'], [{ status: 429, data: { asked: 'to wait' } }, 429]];
      for (const [given, status, code] of GIVEN) {
        relay.vendors.instead.splice(0, Infinity, { when: /^GET .*\/v1\.0\/users\?/, answer: given });
        const r = await ask('both@corp.example');
        expect([given, answer(r), changes(r).length]).toEqual([given, [status, code], status === 200 ? 1 : 0]);
      }
    });
    describe('the look-ups of one call', () => {
      const several = (...deviceIds: string[]) => graph(admin, 'POST beta/deviceManagement/managedDevices/executeAction', { actionName: 'syncDevice', deviceIds });
      const many = Array.from({ length: 40 }, (_one, i) => `pc-${i}`);
      const theirs = { status: 200, data: { userId: '' } };
      /** Fifteen seconds since then, and what a busy machine adds. */
      const fifteen = (started: number) => { const took = Date.now() - started; expect([took, took > 14_900 && took < 18_000]).toEqual([took, true]); };
      it('without an answer end after fifteen seconds together, however many there are, and nothing is sent', async () => {
        const readsOf = async (call: () => Promise<Reply>) => {
          const started = Date.now();
          const r = await call();
          expect([answer(r), changes(r)]).toEqual([[502, 'lookup_failed'], []]);
          fifteen(started);
          return r.sent.length;
        };
        relay.vendors.instead.push({ when: /^GET .*\/users\/colleague/, answer: 'never' }, { when: /managedDevices\/pc-/, answer: 'never' });
        expect(await readsOf(() => google(admin, `GET gmail/v1/users/${colleague}/messages`))).toBe(1);
        expect(await readsOf(() => several(...many))).toBe(10);
      });
      it('share that time when one follows another', async () => {
        const stranger = relay.atVendors('stranger').microsoft;
        relay.vendors.files.set('planner/tasks/slow-task', { planId: 'slow-plan' }).set('planner/plans/slow-plan', { container: { type: 'user', containerId: stranger } });
        relay.vendors.atOnce.wait = 6000;
        const started = Date.now();
        const r = await graph(admin, 'GET v1.0/planner/tasks/slow-task');
        expect([answer(r), went(r)]).toEqual([[502, 'lookup_failed'], ['GET v1.0/planner/tasks/slow-task', 'GET v1.0/planner/plans/slow-plan', `GET v1.0/users/${stranger}`]]);
        fifteen(started);
        relay.vendors.atOnce.wait = 10;
        expect((await graph(admin, 'GET v1.0/planner/tasks/slow-task')).status).toBe(200);
      });
      it.each<[string, { status: number; data: unknown } | 'no answer', number]>([['an error', { status: 500, data: {} }, 502], ['no such device', { status: 404, data: {} }, 404], ['no answer', 'no answer', 502], ['the vendor asks to wait', { status: 429, data: {} }, 429]])(
        'stop at the first failure: %s', async (_what, failure, status) => {
          relay.vendors.atOnce.wait = 20;
          relay.vendors.instead.push({ when: /managedDevices\/pc-0$/, answer: failure }, { when: /managedDevices\/pc-/, answer: theirs });
          const r = await several(...many);
          expect([r.status, changes(r)]).toEqual([status, []]);
          expect(r.sent.length).toBeLessThan(25);
        });
    });
    it('nothing is read when it cannot be told whose it is', async () => {
      expect(answer(await google(admin, 'GET drive/v3/files/silent-file'))).toEqual([502, 'lookup_failed']);
      relay.vendors.instead.push({ when: /^GET .*\/users\/colleague/, answer: { status: 500, data: {} } });
      const r = await google(admin, `GET calendar/v3/calendars/${colleague}/events`);
      expect([answer(r), went(r)]).toEqual([[502, 'lookup_failed'], [`GET ${DIR}/users/${colleague}`]]);
      expect(answer(await google(admin, 'GET calendar/v3/calendars/someone/events'))).toEqual([400, 'refused_shape']);
    });
  });

  it('a character the database cannot keep is answered, and the call is on record', async () => {
    for (const call of [() => google(admin, `GET ${DIR}/groups?query=a%00b`), () => google(admin, `GET ${DIR}/groups?%00=b`), () => google(admin, `PATCH ${DIR}/users/${member.google}`, { name: { givenName: 'a\0b' } }), () => graph(admin, 'GET v1.0/users?$filter=a%00')]) {
      const r = await call();
      expect([answer(r), r.sent]).toEqual([[400, 'refused_shape'], []]);
      expect(last(r)).toMatchObject({ outcome: 'failure', status_code: 400 });
    }
    // The text \\u0000 is not that character.
    expect((await google(admin, `GET ${DIR}/groups?query=%5Cu0000`)).status).toBe(200);
  });

  describe('a file that is copied or moved', () => {
    it.each([
      ['by its drive', { parentReference: { driveId: 'owner-onedrive', id: 'reports-folder' } }], ['by its path', { ParentReference: { Path: '/drives/owner-onedrive/root:/Reports' } }],
    ])('to an owner\'s OneDrive, named %s, is judged as the owner\'s', async (_how, body) => {
      for (const call of ['POST v1.0/drives/sales-library/items/plan-item/copy', `POST v1.0/users/${member.microsoft}/drive/items/plan-item/copy`, 'PATCH v1.0/groups/g1/drive/items/plan-item']) {
        const r = await graph(admin, call, body);
        expect([...answer(r), changes(r)]).toEqual([403, 'owner_only', []]);
        expect(changes(await graph(owner, call, body))).toHaveLength(1);
      }
    });
    it('within a drive, or to a library or a colleague, goes on', async () => {
      const within = await graph(admin, 'PATCH v1.0/drives/sales-library/items/plan-item', { parentReference: { driveId: 'sales-library', id: 'reports-folder' } });
      expect(went(within)).toEqual(['GET v1.0/drives/sales-library', 'PATCH v1.0/drives/sales-library/items/plan-item']);
      for (const driveId of ['sales-library', 'member-onedrive']) expect(changes(await graph(admin, 'POST v1.0/groups/g1/drive/items/plan-item/copy', { parentReference: { driveId, id: 'reports-folder' } }))).toHaveLength(1);
    });
  });

  describe('devices', () => {
    const CHROME = `${DIR}/customer/my_customer/devices/chromeos`;
    const LAPS = 'GET v1.0/directory/deviceLocalCredentials/', KEYS = 'GET v1.0/informationProtection/bitlocker/recoveryKeys/', VAULT = 'GET beta/deviceManagement/managedDevices/';
    beforeAll(() => {
      const devices = { 'owner-pc': [{ id: owner.microsoft }], 'member-pc': [{ id: member.microsoft }], 'nobodys-pc': [] as object[] };
      for (const [name, value] of Object.entries(devices)) {
        relay.vendors.files.set(`devices/${name}/registeredOwners`, { value }).set(`devices(deviceId='${name}')/registeredOwners`, { value })
          .set(`informationProtection/bitlocker/recoveryKeys/${name}-key`, { id: `${name}-key`, deviceId: name });
      }
      relay.vendors.files.set('informationProtection/bitlocker/recoveryKeys/no-key', { id: 'no-key' })
        .set('deviceManagement/managedDevices/owner-pc', { id: 'owner-pc', userId: owner.microsoft }).set('deviceManagement/managedDevices/member-pc', { id: 'member-pc', userId: member.microsoft })
        .set('deviceManagement/managedDevices/nobodys-pc', { id: 'nobodys-pc', userId: '', userPrincipalName: '' });
      const chromebook = (deviceId: string, more: object) => relay.vendors.files.set(`${CHROME}/${deviceId}`, { deviceId, ...more });
      chromebook('noted-book', { annotatedUser: boss, recentUsers: [{ type: 'USER_TYPE_MANAGED', email: colleague }] });
      chromebook('used-book', { recentUsers: [{ type: 'USER_TYPE_UNMANAGED' }, { type: 'USER_TYPE_MANAGED', email: owner.email }] });
      chromebook('labelled-book', { annotatedUser: 'Front desk', recentUsers: [{ email: owner.email }] });
      chromebook('member-book', { annotatedUser: colleague, recentUsers: [{ email: owner.email }] });
      chromebook('new-book', {});
    });
    it.each<[string, string, object | null]>([
      ['a device in Entra', 'DELETE v1.0/devices/owner-pc', null], ['one named by its device id', "PATCH v1.0/devices(deviceId='owner-pc')", { accountEnabled: false }],
      ['its local password', `${LAPS}owner-pc?$select=credentials`, null], ['its recovery key', `${KEYS}owner-pc-key?$select=key`, null], ['its FileVault key', `${VAULT}owner-pc/getFileVaultKey`, null],
      ['an action on several', 'POST beta/deviceManagement/managedDevices/executeAction', { actionName: 'delete', deviceIds: ['member-pc', 'owner-pc'] }],
    ])('Microsoft: %s is judged as the people\'s it is registered to', async (_what, call, given) => {
      const body = given ?? undefined;
      const refused = await graph(admin, call, body);
      expect([answer(refused), last(refused)['error']]).toEqual([[403, 'owner_only'], 'target-denied: owner_only']);
      expect(refused.sent.map((s) => decodeURIComponent(s.url)).filter((url) => url.endsWith(call.split('/').at(-1)!) && !/recoveryKeys|registeredOwners/.test(url))).toEqual([]);
      expect(refused.sent.some((s) => /select/.test(s.url) && /credentials|=key/.test(s.url))).toBe(false);
      expect((await graph(owner, call, body)).status).toBeLessThan(300);
      const theirs = JSON.parse(JSON.stringify(body ?? null)?.replace('owner-pc', 'member-pc')) ?? undefined;
      expect((await graph(admin, call.replace('owner-pc', 'member-pc'), theirs)).status).toBeLessThan(300);
    });
    it('Microsoft: a device of nobody is changed as before; its secrets are for an owner, and so are those of one Microsoft does not have', async () => {
      expect(changes(await graph(admin, 'DELETE v1.0/devices/nobodys-pc'))).toEqual(['DELETE v1.0/devices/nobodys-pc']);
      expect(changes(await graph(admin, 'POST beta/deviceManagement/managedDevices/nobodys-pc/syncDevice'))).toHaveLength(1);
      for (const call of [`${LAPS}nobodys-pc`, `${LAPS}gone-pc`, `${KEYS}nobodys-pc-key`, `${KEYS}no-key`, `${VAULT}nobodys-pc/getFileVaultKey`]) {
        const r = await graph(admin, call);
        expect([call, ...answer(r)]).toEqual([call, 403, 'owner_only']);
        expect(r.body.error.message).toContain('whose device');
        expect((await graph(owner, call)).status).toBe(200);
      }
    });
    it('a temporary access pass is judged as the person\'s', async () => {
      const call = `POST v1.0/users/${owner.microsoft}/authentication/temporaryAccessPassMethods`;
      expect(answer(await graph(admin, call, {}))).toEqual([403, 'owner_only']);
      expect((await graph(owner, call, {})).status).toBe(200);
    });
    it.each(['noted-book', 'used-book', 'labelled-book'])('Google: a Chromebook (%s) is judged as its user\'s', async (id) => {
      for (const [call, body] of [
        [`PATCH ${CHROME}/${id}`, { notes: 'x' }], [`POST ${CHROME}/${id}/action`, { action: 'disable' }], [`POST ${CHROME}/${id}:issueCommand`, { commandType: 'REMOTE_POWERWASH' }],
        [`POST ${CHROME}:batchChangeStatus`, { deviceIds: ['new-book', id] }], [`POST ${CHROME}/moveDevicesToOu`, { device_ids: [id] }],
      ] as const) {
        const r = await google(admin, call, body);
        expect([call, ...answer(r), changes(r)]).toEqual([call, 403, 'owner_only', []]);
        expect(changes(await google(owner, call, body))).toHaveLength(1);
      }
    });
    it('Google: one of a colleague, or of nobody yet, is changed as before, read once in full', async () => {
      const r = await google(admin, `POST ${CHROME}/member-book:issueCommand`, { commandType: 'REBOOT' });
      expect(went(r)).toEqual([`GET ${CHROME}/member-book`, `GET ${DIR}/users/${colleague}`, `POST ${CHROME}/member-book:issueCommand`]);
      expect(r.sent[0]!.url).toContain('projection=FULL');
      expect(changes(await google(admin, `PATCH ${CHROME}/new-book`, { notes: 'x' }))).toHaveLength(1);
    });
  });

  describe('Microsoft: a read of someone\'s mail, calendar, chats and files', () => {
    beforeAll(() => {
      relay.vendors.files.set('planner/plans/group-plan', { container: { type: 'group', containerId: 'g1' } }).set('chats/owner-chat/members', { value: [{ userId: member.microsoft }, { userId: owner.microsoft }] }).set('chats/others-chat/members', { value: [{ userId: member.microsoft }, { userId: null }] })
        .set('chats/long-chat/members', { value: [{ userId: member.microsoft }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next' })
        .set('shares/owner-share/driveItem', { id: 'plan-item', parentReference: { driveId: 'owner-onedrive' } }).set('shares/library-share/driveItem', { id: 'plan-item', parentReference: { driveId: 'sales-library' } });
    });
    const OF_THE_OWNER: Array<[string, () => string]> = [
      ['messages', () => `users/${owner.microsoft}/messages`], ['by a name Helios has not read', () => `users/${msBoss}/mailFolders/inbox/messages`], ['by an address in parentheses', () => `users('${msBoss}')/events`],
      ['as a directory object', () => `directoryObjects/${owner.microsoft}/microsoft.graph.user/calendarView`], ['through $expand', () => `users/${owner.microsoft}?$expand=drive`], ['OneDrive', () => `users/${owner.microsoft}/drive/root/children`],
      ['a drive', () => 'drives/owner-onedrive/root/children'], ['a drive that gives an address', () => 'drives/boss-onedrive/items/plan-item/content'], ['the OneDrive site', () => 'sites/personal-site/lists'], ['a site drive', () => 'sites/team-site/drives/owner-onedrive/root'],
      ['a sharing link', () => 'shares/owner-share/driveItem/content'], ['a chat', () => 'chats/owner-chat/messages'],
    ];
    it.each(OF_THE_OWNER)('an owner\'s is for an owner: %s', async (_what, path) => {
      const r = await graph(admin, `GET v1.0/${path()}`);
      expect(answer(r)).toEqual([403, 'owner_only']);
      expect(last(r)).toMatchObject({ outcome: 'failure', status_code: 403, error: 'target-denied: owner_only' });
      expect(r.sent.every((s) => /\/(users|drives|sites)\/[^/]+(\?|$)|\/members$|\/driveItem$|\/drive$/.test(s.url))).toBe(true);
      expect((await graph(owner, `GET v1.0/${path()}`)).status).toBe(200);
    });
    it('a colleague\'s, a group\'s and a site\'s are read as before', async () => {
      expect(went(await graph(admin, `GET v1.0/users/${member.microsoft}/messages`))).toEqual([`GET v1.0/users/${member.microsoft}/messages`]);
      expect(went(await graph(admin, `GET v1.0/users/${colleague}/messages`))).toEqual([`GET v1.0/users/${colleague}`, `GET v1.0/users/${member.microsoft}/messages`]);
      for (const path of ['groups/g1/drive/root/children', 'groups/g1/events', 'teams/t1/channels/c1/messages', `users/${owner.microsoft}`, `users/${owner.microsoft}/memberOf`, `users/${owner.microsoft}/licenseDetails`]) {
        expect(went(await graph(admin, `GET v1.0/${path}`))).toEqual([`GET v1.0/${path}`]);
      }
      expect(went(await graph(admin, 'GET v1.0/drives/sales-library/root/children'))).toEqual(['GET v1.0/drives/sales-library', 'GET v1.0/drives/sales-library/root/children']);
      for (const path of ['drives/member-onedrive/root/children', 'sites/team-site/lists', 'shares/library-share/driveItem', 'chats/others-chat/messages', 'planner/plans/group-plan/tasks']) expect((await graph(admin, `GET v1.0/${path}`)).status).toBe(200);
      expect((await graph(admin, `GET v1.0/users/nobody@${relay.domain}/messages`)).status).toBe(404);
    });
    it('what does not say whose it is, is for an owner', async () => {
      const search = (kind: string) => ({ requests: [{ entityTypes: [kind], query: { queryString: 'x' } }] });
      for (const [call, body] of [['POST v1.0/search/query', search('message')], ['POST v1.0/search/query', search('driveItem')], ['GET v1.0/chats/no-chat/messages'], ['GET v1.0/chats/getAllMessages'], ['GET beta/communications/onlineMeetings'], ['GET v1.0/planner/plans/no-plan'], ['PATCH v1.0/planner/tasks/no-task', {}], ['GET v1.0/chats/long-chat/messages'], ['GET v1.0/shares/no-share/driveItem/content']] as Array<[string, object?]>) {
        const r = await graph(admin, call, body);
        expect([call, ...answer(r), last(r)['error']]).toEqual([call, 403, 'owner_only', 'target-denied: owner_only']);
        expect([200, 204, 404]).toContain((await graph(owner, call, body)).status);
      }
      expect((await graph(admin, 'POST v1.0/search/query', search('site'))).status).toBe(200);
    });
  });

  describe('taking access away', () => {
    it.each([
      ['by its address', () => relay.connected.email], ['by its id', () => relay.connected.google], ['by an alias', () => `robot-admin@${relay.domain}`],
    ])('the account Helios connects to Google with is kept, %s', async (_how, key) => {
      const account = relay.vendors.google.find((u) => u.id === relay.connected.google)!;
      if (!account.aliases.length) account.aliases.push(`robot-admin@${relay.domain}`);
      for (const r of [
        await google(owner, `DELETE ${DIR}/users/${key()}`), await google(owner, `PATCH ${DIR}/users/${key()}`, { suspended: true }), await google(owner, `PUT ${DIR}/users/${key()}`, { archived: true }),
      ]) {
        expect(answer(r)).toEqual([409, 'protected_admin']);
        expect(changes(r)).toEqual([]);
      }
      expect((await google(owner, `PATCH ${DIR}/users/${key()}`, { suspended: false })).status).toBe(200);
    });
    it('and keeps its administrator role; other roles of it, and other people, are changed as before', async () => {
      for (const key of [relay.connected.email, relay.connected.google]) {
        for (const body of [{ status: false }, {}]) {
          const r = await google(owner, `POST ${DIR}/users/${key}/makeAdmin`, body);
          expect([...answer(r), changes(r)]).toEqual([409, 'protected_admin', []]);
          expect(r.body.error.message).toContain('administrator role');
        }
        expect((await google(owner, `POST ${DIR}/users/${key}/makeAdmin`, { status: true })).status).toBe(200);
      }
      expect((await google(owner, `POST ${DIR}/users/${colleague}/makeAdmin`, { status: false })).status).toBe(200);
    });
    it('it is found under a new address too, and nothing is done when it cannot be read', async () => {
      await connectAs(`robot-admin@${relay.domain}`);
      expect(answer(await google(owner, `DELETE ${DIR}/users/${relay.connected.email}`))).toEqual([409, 'protected_admin']);
      relay.vendors.instead.push({ when: /^GET /, answer: { status: 500, data: {} } });
      expect(answer(await google(owner, `DELETE ${DIR}/users/${member.email}`))).toEqual([502, 'lookup_failed']);
    });
    it('the last owner is kept', async () => {
      for (const r of [
        await google(owner, `DELETE ${DIR}/users/${owner.email}`), await google(owner, `PATCH ${DIR}/users/${boss}`, { suspended: true }),
        await graph(owner, `DELETE v1.0/users/${msBoss}`), await graph(owner, `PATCH v1.0/users/${owner.microsoft}`, { accountEnabled: false }),
        await graph(owner, `DELETE v1.0/directoryObjects/${owner.microsoft}`),
      ]) {
        expect(answer(r)).toEqual([409, 'last_owner']);
        expect(changes(r)).toEqual([]);
      }
      expect((await graph(owner, `PATCH v1.0/users/${owner.microsoft}`, { accountEnabled: true })).status).toBe(204);
    });
  });

  it('an address without one plain reading: 400, on record, and nothing is sent', async () => {
    // As typed on the wire: a client library would tidy some of these.
    for (const [to, call] of [
      ['google', `PATCH ${DIR}/users/x%5C${owner.email}`], ['google', `DELETE ${DIR}/Users/${owner.email}`], ['google', `POST ${DIR}/users/${owner.email}%2FsignOut`],
      ['microsoft/graph', `PATCH v1.0/users('${owner.upn}')`], ['microsoft/graph', `DELETE v1.0/users/${owner.upn}/microsoft.graph.user`], ['microsoft/graph', 'POST v1.0/$batch'],
    ] as const) {
      const r = await relay.send(owner, { to, call, body: {} } as any);
      expect([call, ...answer(r), r.sent.length]).toEqual([call, 400, 'refused_shape', 0]);
      expect(last(r)).toMatchObject({ outcome: 'failure', status_code: 400 });
    }
    const override = await relay.send(owner, { to: 'google', call: `POST ${DIR}/users/${member.email}`, body: {}, headers: { 'X-HTTP-Method-Override': 'DELETE' } } as any);
    expect([...answer(override), override.sent.length]).toEqual([400, 'refused_shape', 0]);
  });

  describe('changing the address of an account', () => {
    const fresh = () => `new-${Math.random().toString(36).slice(2)}@${relay.domain}`;
    const other = async () => { const at = relay.atVendors(`nobody-${Math.random().toString(36).slice(2)}`); return at; };
    const googleUser = () => relay.vendors.google.find((u) => u.id === member.google)!;
    const msUser = () => relay.vendors.microsoft.find((u) => u.id === member.microsoft)!;
    const personEmail = (r: Reply) => expect([answer(r), changes(r), last(r).error]).toEqual([[409, 'use_person_email'], [], 'use-person-email']);

    it('Google: a person\'s account, however it and the field are written', async () => {
      for (const key of [member.google, member.email, member.email.toUpperCase(), colleague, encodeURIComponent(colleague)]) {
        for (const method of ['PUT', 'PATCH']) personEmail(await google(admin, `${method} ${DIR}/users/${key}`, { primaryEmail: fresh() }));
      }
      for (const body of [{ primary_email: fresh() }, { PRIMARYEMAIL: fresh() }, { primaryEmail: '' }, { primaryEmail: colleague }, { emails: [{ address: fresh(), primary: true }] }]) {
        personEmail(await google(admin, `PATCH ${DIR}/users/${colleague}`, body));
      }
    });

    it('Microsoft: a person\'s account, however it and the field are written', async () => {
      const id = member.microsoft;
      for (const path of [`users/${id}`, `users/${id.toUpperCase()}`, `USERS/%7B${id}%7D`, `users/${id.replace(/-/g, '')}`, `users/${colleague}`, `directoryObjects/${id}`]) {
        personEmail(await graph(admin, `PATCH v1.0/${path}`, { userPrincipalName: fresh() }));
      }
      for (const body of [{ UserPrincipalName: fresh() }, { mail: fresh() }, { mail: null }, { identities: [{ signInType: 'userPrincipalName', issuerAssignedId: fresh() }] },
        { identities: [{ signInType: 'emailAddress', issuerAssignedId: fresh() }] }]) {
        personEmail(await graph(admin, `PATCH beta/users/${colleague}`, body as object));
      }
      personEmail(await graph(admin, `POST beta/users/${id}/convertExternalToInternalMemberUser`, { userPrincipalName: fresh() }));
      personEmail(await graph(admin, 'POST v1.0/invitations', { invitedUser: { id }, invitedUserEmailAddress: fresh(), resetRedemption: true }));
      expect((await graph(admin, `PATCH v1.0/users/${id}/microsoft.graph.user`, { mail: fresh() })).status).toBe(400);
    });

    it('the address the account has at the vendor is no change; the one Helios has on record is, when it is another', async () => {
      const same = await google(admin, `PUT ${DIR}/users/${colleague}`, { primaryEmail: googleUser().primaryEmail.toUpperCase(), emails: [{ address: googleUser().primaryEmail, primary: true }] });
      expect([same.status, changes(same)]).toEqual([200, [`PUT ${DIR}/users/${member.google}`]]);
      const ms = msUser();
      const identities = [{ signInType: 'userPrincipalName', issuerAssignedId: ms.userPrincipalName }, { signInType: 'federated', issuer: 'x', issuerAssignedId: '7' }];
      const both = await graph(admin, `PATCH v1.0/users/${member.microsoft}`, { userPrincipalName: ms.userPrincipalName, mail: ms.mail, identities });
      expect([both.status, changes(both)]).toEqual([204, [`PATCH v1.0/users/${member.microsoft}`]]);
      // The sign-in name and the mail address are two: one is not the other.
      expect(ms.mail).not.toBe(ms.userPrincipalName);
      personEmail(await graph(admin, `PATCH v1.0/users/${member.microsoft}`, { userPrincipalName: ms.mail }));
      personEmail(await graph(admin, `PATCH v1.0/users/${member.microsoft}`, { mail: ms.userPrincipalName }));
    });

    it('Microsoft: an account with no mail address has its sign-in name; its local identities are compared with the ones it has', async () => {
      const { mail } = msUser();
      const local = (issuerAssignedId: string) => ({ identities: [{ signInType: 'emailAddress', issuer: 'corp.test', issuerAssignedId }] });
      Object.assign(msUser(), { mail: null, ...local(`local@${relay.domain}`) });
      try {
        for (const body of [{ mail: null }, { mail: msUser().userPrincipalName }, local(`local@${relay.domain}`)]) {
          const r = await graph(admin, `PATCH v1.0/users/${member.microsoft}`, body);
          expect([r.status, changes(r)]).toEqual([204, [`PATCH v1.0/users/${member.microsoft}`]]);
        }
        for (const body of [{ mail: fresh() }, local(fresh())]) personEmail(await graph(admin, `PATCH v1.0/users/${member.microsoft}`, body));
      } finally {
        Object.assign(msUser(), { mail, identities: undefined });
      }
    });

    it('an account deleted at Microsoft is restored under its own name, not another', async () => {
      const gone = await relay.person('restored');
      const ms = relay.vendors.microsoft.find((u) => u.id === gone.microsoft)!;
      relay.vendors.microsoft.splice(relay.vendors.microsoft.indexOf(ms), 1);
      relay.vendors.deleted.push({ ...ms, userPrincipalName: `${ms.id.replace(/-/g, '')}${ms.userPrincipalName}` });
      await relay.db.query(`UPDATE platform_accounts SET platform_state = 'deleted' WHERE external_id = $1`, [gone.microsoft]);
      for (const path of ['directory/deletedItems', 'directoryObjects']) {
        personEmail(await graph(admin, `POST v1.0/${path}/${gone.microsoft}/restore`, { newUserPrincipalName: fresh() }));
        for (const body of [undefined, { newUserPrincipalName: gone.email }]) {
          const r = await graph(admin, `POST v1.0/${path}/${gone.microsoft}/restore`, body);
          expect([r.status, changes(r)]).toEqual([200, [`POST v1.0/${path}/${gone.microsoft}/restore`]]);
        }
      }
    });

    it('an account of nobody in Helios, and one the vendor does not have, are for the vendor to answer', async () => {
      const at = await other();
      const g = await google(admin, `PATCH ${DIR}/users/${at.email}`, { primaryEmail: fresh() });
      expect([g.status, changes(g)]).toEqual([200, [`PATCH ${DIR}/users/${at.google}`]]);
      const m = await graph(admin, `PATCH v1.0/users/${at.upn}`, { userPrincipalName: fresh(), mail: fresh() });
      expect([m.status, changes(m)]).toEqual([204, [`PATCH v1.0/users/${at.microsoft}`]]);
      const none = await google(admin, `PATCH ${DIR}/users/none@${relay.domain}`, { primaryEmail: fresh() });
      expect([none.status, changes(none)]).toEqual([404, []]);
    });

    it('the account Helios connects to Google with, when it is nobody\'s in Helios: only an owner', async () => {
      const at = await other();
      const alias = fresh();
      relay.vendors.google.find((u) => u.id === at.google)!.aliases.push(alias);
      for (const connected of [at.email, alias]) {
        await connectAs(connected);
        for (const key of [at.google, at.email]) {
          const r = await google(admin, `PATCH ${DIR}/users/${key}`, { primaryEmail: fresh() });
          expect([answer(r), changes(r), last(r).error]).toEqual([[403, 'owner_only'], [], 'target-denied: owner_only']);
        }
      }
      expect((await google(admin, `PATCH ${DIR}/users/${at.google}`, { primaryEmail: at.email, orgUnitPath: '/' })).status).toBe(200);
      const r = await google(owner, `PATCH ${DIR}/users/${at.google}`, { primaryEmail: fresh() });
      expect([r.status, changes(r)]).toEqual([200, [`PATCH ${DIR}/users/${at.google}`]]);
    });

    it('an account that cannot be read is not given an address; an owner\'s is refused as an owner\'s', async () => {
      relay.vendors.instead.push({ when: /^GET .*\/users\//, answer: { status: 500, data: {} } });
      const r = await google(admin, `PATCH ${DIR}/users/${member.google}`, { primaryEmail: fresh() });
      expect([answer(r), changes(r)]).toEqual([[502, 'lookup_failed'], []]);
      relay.vendors.clear();
      expect(answer(await google(admin, `PATCH ${DIR}/users/${boss}`, { primaryEmail: fresh() }))).toEqual([403, 'owner_only']);
    });
  });

  describe('what Helios keeps', () => {
    const kept = async (id: string) => (await relay.db.query(
      'SELECT upn, email, display_name, department, is_account_enabled FROM ms_synced_users WHERE organization_id = $1 AND ms_id = $2', [relay.org, id])).rows[0];

    it('a read of a few fields leaves the others as they are', async () => {
      const before = await kept(admin.microsoft);
      expect(before.upn).toBe(admin.upn);
      await graph(admin, 'GET v1.0/users?$select=id');
      await graph(admin, `GET v1.0/users/${admin.microsoft}?$select=id`);
      expect(await kept(admin.microsoft)).toEqual(before);
      await relay.db.query('UPDATE ms_synced_users SET is_account_enabled = false WHERE ms_id = $1', [admin.microsoft]);
      relay.vendors.instead.push({ when: /^GET .*\/users\?/, answer: { status: 200, data: { value: [
        { id: admin.microsoft, displayName: 'New name', mail: null }, { id: 'not-read-yet' }, { id: owner.microsoft, '@removed': { reason: 'changed' }, displayName: 'x' },
      ] } } });
      await graph(admin, 'GET v1.0/users?$select=id,displayName,mail');
      expect(await kept(admin.microsoft)).toEqual({ ...before, display_name: 'New name', email: null, is_account_enabled: false });
      expect(await kept('not-read-yet')).toBeUndefined();
      expect((await kept(owner.microsoft)).display_name).not.toBe('x');
    });
    it('the same for groups', async () => {
      const group = '77777777-0000-4000-8000-000000000001';
      const groups = async () => (await relay.db.query('SELECT display_name, mail, group_types FROM ms_synced_groups WHERE organization_id = $1 AND ms_id = $2', [relay.org, group])).rows[0];
      relay.vendors.instead.push({ when: /\/groups$/, answer: { status: 200, data: { value: [{ id: group, displayName: 'Team', mail: 'team@corp.test', groupTypes: ['Unified'] }] } } });
      await graph(admin, 'GET v1.0/groups');
      expect(await groups()).toEqual({ display_name: 'Team', mail: 'team@corp.test', group_types: ['Unified'] });
      relay.vendors.instead.unshift({ when: /\/groups\?/, answer: { status: 200, data: { value: [{ id: group }] } } });
      await graph(admin, 'GET v1.0/groups?$select=id');
      expect(await groups()).toEqual({ display_name: 'Team', mail: 'team@corp.test', group_types: ['Unified'] });
    });
    it('removing someone\'s manager keeps the person; deleting them by another name removes them', async () => {
      await graph(admin, `DELETE v1.0/users/${member.microsoft}/manager/$ref`);
      expect(await kept(member.microsoft)).toBeDefined();
      expect((await graph(admin, `DELETE v1.0/users/${colleague}`)).status).toBe(204);
      expect(await kept(member.microsoft)).toBeUndefined();
      expect((await google(admin, `DELETE ${DIR}/users/${colleague}`)).status).toBe(204);
      const { rows } = await relay.db.query(`SELECT platform_state FROM platform_accounts WHERE organization_id = $1 AND source = 'google_workspace' AND external_id = $2`, [relay.org, member.google]);
      expect(rows).toEqual([{ platform_state: 'deleted' }]);
    });
    it('an address of an account on record as deleted is read again: someone else can have it now', async () => {
      relay.vendors.google.find((u) => u.id === owner.google)!.aliases.push(member.email);
      expect(answer(await google(admin, `PATCH ${DIR}/users/${member.email}`, { orgUnitPath: '/' }))).toEqual([403, 'owner_only']);
    });
  });

  it('restoring a deleted account asks about the account', async () => {
    const id = '88888888-0000-4000-8000-000000000001';
    relay.vendors.deleted.push({ id, userPrincipalName: `${id.replace(/-/g, '')}${owner.email}`, mail: null, displayName: 'x', proxyAddresses: [], accountEnabled: false });
    expect(answer(await graph(admin, `POST v1.0/directory/deletedItems/${id}/restore`))).toEqual([403, 'owner_only']);
    expect((await graph(owner, `POST v1.0/directory/deletedItems/${id}/restore`)).status).toBe(200);
  });
});
