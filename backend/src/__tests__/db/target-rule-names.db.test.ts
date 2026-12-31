/**
 * An identifier can name more than one person: one by their Helios address,
 * another by an address or id of their Google Workspace or Microsoft 365
 * account. The target rule (lib/account-guard.ts) is asked of each of them.
 * Against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * The sign-in cookie, Google and Microsoft are stood in for; every call to
 * either is kept, so a test can say which accounts were named.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `names-${tag}.example`;

/** Every vendor call, in order: the method, the address or SDK method, and what it was given. */
let calls: Array<{ method: string; to: string; args?: unknown }> = [];

/** The Google accounts the vendor has, read by any of their addresses. */
const atGoogle: Array<{ id: string; primaryEmail: string; aliases: string[] }> = [];

const http = async (config: any): Promise<any> => {
  const [method, to] = [String(config.method).toUpperCase(), decodeURIComponent(config.url)];
  calls.push({ method, to, args: config.data });
  const account = method === 'GET' && atGoogle.find((a) => [a.primaryEmail, ...a.aliases].some((address) => to.endsWith(`/users/${address}`)));
  return { status: 200, data: account || {}, headers: {} };
};
jest.unstable_mockModule('axios', () => ({
  // The sign-in to the vendor (a token) is not a call about a person.
  default: Object.assign(http, { post: async () => ({ status: 200, data: { access_token: 'stand-in', expires_in: 3600 } }), isAxiosError: () => false }),
}));
function recorder(path: string[] = []): any {
  return new Proxy((): undefined => undefined, {
    get: (_t, key): any => (typeof key === 'symbol' || key === 'then' ? undefined : recorder([...path, key])),
    apply: (_t, _self, args) => {
      calls.push({ method: 'SDK', to: path.join('.'), args: args[0] });
      return Promise.resolve({ data: {} });
    },
  });
}
jest.unstable_mockModule('googleapis', () => ({ google: new Proxy({}, { get: () => () => recorder() }) }));
jest.unstable_mockModule('../../services/encryption.service.js', () => ({
  encryptionService: { encrypt: async (text: string) => text, decrypt: async (text: string) => text },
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
const guard = await import('../../lib/account-guard.js');

run('An identifier that names more than one person (real database)', () => {
  interface Person { id: string; email: string }
  /** A person with a Google Workspace and a Microsoft 365 account, and every name those accounts have. */
  interface Linked extends Person {
    google: string; microsoft: string; googleRow: string; microsoftRow: string;
    /** The addresses, by where Helios reads each. */
    addresses: Record<string, string>;
  }
  let owner: Linked;
  let admin: Linked;
  let member: Linked;
  let technician: Person;
  let app: Express;
  let made = 0;

  async function person(name: string, email = `${name}-${++made}@${domain}`): Promise<Person> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, email],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId: org, email, status: 'active' });
    return { id, email };
  }

  async function link(p: Person, source: 'google_workspace' | 'microsoft_365', externalId: string, email: string): Promise<void> {
    await db.query(
      `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, $3, $4, $5)`,
      [org, p.id, source, externalId, email],
    );
  }

  async function linkedPerson(name: string): Promise<Linked> {
    const p = await person(name);
    const at = (kind: string) => `${name}.${kind}@${domain}`;
    const google = `2000000000000${String(made).padStart(8, '0')}`;
    const microsoft = randomUUID();
    const addresses = {
      'the Google account address': at('google'),
      'the synced Google primary': at('primary'),
      'a Google alias': at('alias'),
      'a Google alias it may not edit': at('fixed-alias'),
      'the Microsoft account address': at('microsoft'),
      'the synced Microsoft address': at('mail'),
      'the Microsoft sign-in name': at('upn'),
      'a Microsoft proxy address': at('proxy'),
    };
    await link(p, 'google_workspace', google, addresses['the Google account address']);
    atGoogle.push({ id: google, primaryEmail: addresses['the synced Google primary'], aliases: [addresses['a Google alias']] });
    await link(p, 'microsoft_365', microsoft, addresses['the Microsoft account address']);
    const g = await db.query(
      `INSERT INTO gw_synced_users (organization_id, google_id, email, raw_data) VALUES ($1, $2, $3, $4) RETURNING id`,
      [org, google, addresses['the synced Google primary'], JSON.stringify({
        aliases: [addresses['a Google alias']], nonEditableAliases: [addresses['a Google alias it may not edit']],
      })],
    );
    const m = await db.query(
      `INSERT INTO ms_synced_users (organization_id, ms_id, upn, email, raw_data) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [org, microsoft, addresses['the Microsoft sign-in name'], addresses['the synced Microsoft address'],
        JSON.stringify({ proxyAddresses: [`SMTP:${addresses['a Microsoft proxy address']}`] })],
    );
    return { ...p, google, microsoft, googleRow: g.rows[0].id, microsoftRow: m.rows[0].id, addresses };
  }

  const WHERE = [
    'the Google account address', 'the synced Google primary', 'a Google alias', 'a Google alias it may not edit',
    'the Microsoft account address', 'the synced Microsoft address', 'the Microsoft sign-in name', 'a Microsoft proxy address',
  ];
  /** An ordinary person whose Helios address is also `address`, made once per address. */
  const holders = new Map<string, Person>();
  async function holderOf(address: string): Promise<Person> {
    if (!holders.has(address)) holders.set(address, await person('holder', address));
    return holders.get(address)!;
  }

  const cookie = (who: Person) => ({ Cookie: `session=${who.id}` });
  const statusOf = async (p: Person) => (await db.query('SELECT status FROM accounts WHERE id = $1', [p.id])).rows[0].status;
  const changes = () => calls.filter((c) => c.method !== 'GET');

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Names', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    await db.query(
      `INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain) VALUES ($1, $2, $3, $4)`,
      [org, JSON.stringify({ client_email: `robot@${domain}`, private_key: privateKey }), `workspace-admin@${domain}`, domain],
    );
    await db.query(
      `INSERT INTO ms_credentials (organization_id, microsoft_tenant_id, client_id, client_secret_encrypted) VALUES ($1, $2, $3, 'stand-in')`,
      [org, randomUUID(), randomUUID()],
    );
    owner = await linkedPerson('owner');
    await bootstrapOwner(owner.id, org);
    admin = await linkedPerson('admin');
    await setBuiltInRole(admin.id, 'admin', owner.id);
    member = await linkedPerson('member');
    technician = await person('technician');
    await setBuiltInRole(technician.id, 'technician', admin.id);

    const { transparentProxyRouter } = await import('../../middleware/transparent-proxy.js');
    const { microsoftTransparentProxyRouter } = await import('../../middleware/microsoft-transparent-proxy.js');
    const { default: organization } = await import('../../routes/organization.routes.js');
    const { default: accessGroups } = await import('../../routes/access-groups.routes.js');
    app = express();
    app.use(express.json());
    app.use(transparentProxyRouter);
    app.use(microsoftTransparentProxyRouter);
    app.use('/api/v1/organization', organization);
    app.use('/api/v1/access-groups', accessGroups);
  });

  beforeEach(() => { calls = []; });
  afterAll(async () => { await db.close(); });

  describe.each(WHERE)('an ordinary person\'s Helios address is also %s of', (where) => {
    it('an owner: only an owner may act on it, and the person answered is the one it names in Helios', async () => {
      const address = owner.addresses[where];
      const holder = await holderOf(address);
      for (const key of [address, address.toUpperCase()]) {
        for (const who of [admin, technician]) {
          expect(await guard.checkTarget(who.id, key)).toMatchObject({ ok: false, status: 403, code: 'owner_only' });
          expect(await guard.checkKnownTarget(who.id, key)).toMatchObject({ ok: false, status: 403, code: 'owner_only' });
        }
        expect(await guard.checkTarget(owner.id, key)).toEqual({ ok: true, personId: holder.id });
      }
      // By id it is the ordinary person alone.
      expect(await guard.checkTarget(admin.id, holder.id)).toEqual({ ok: true, personId: holder.id });
      // The message says the refusal is about someone else, and does not say who.
      const shared = await guard.checkTarget(admin.id, address);
      expect(shared.error).toBe('This address also belongs to someone else, and this cannot be done to them. Name the person by their id.');
      expect((await guard.checkTarget(admin.id, owner.id)).error).toBe('Only an owner can change an owner.');
    });

    it('an administrator: a technician may not act on it, an administrator may', async () => {
      const address = admin.addresses[where];
      const holder = await holderOf(address);
      expect(await guard.checkTarget(technician.id, address)).toMatchObject({ ok: false, status: 403, code: 'admin_only' });
      expect(await guard.checkTarget(admin.id, address)).toEqual({ ok: true, personId: holder.id });
    });

    it('another ordinary person: allowed, naming the one whose Helios address it is', async () => {
      const address = member.addresses[where];
      const holder = await holderOf(address);
      expect(await guard.checkTarget(admin.id, address, { removesAccess: true })).toEqual({ ok: true, personId: holder.id });
    });
  });

  describe('the last owner and the last administrator, named by an ordinary person\'s address', () => {
    it('keep their access', async () => {
      const ownerAddress = owner.addresses['a Google alias'];
      const adminAddress = admin.addresses['a Google alias'];
      await holderOf(ownerAddress);
      await holderOf(adminAddress);
      expect(await guard.checkTarget(owner.id, ownerAddress, { removesAccess: true })).toMatchObject({ ok: false, status: 409, code: 'last_owner' });
      // Without its owner the organization has one administrator.
      await db.query(`UPDATE accounts SET status = 'locked', locked_at = now() WHERE id = $1`, [owner.id]);
      try {
        expect(await guard.checkTarget(admin.id, adminAddress, { removesAccess: true })).toMatchObject({ ok: false, status: 409, code: 'last_admin' });
        expect((await guard.checkTarget(admin.id, adminAddress)).ok).toBe(true);
      } finally {
        await db.query(`UPDATE accounts SET status = 'active', locked_at = NULL WHERE id = $1`, [owner.id]);
      }
    });
  });

  it('an account whose address is not its person\'s is named by it too', async () => {
    const other = await person('other');
    const address = `account-only@${domain}`;
    await db.query('UPDATE accounts SET email = $2 WHERE id = $1', [other.id, address]);
    for (const key of [address, address.toUpperCase(), other.email]) {
      expect(await guard.checkTarget(admin.id, key)).toEqual({ ok: true, personId: other.id });
    }
  });

  it('someone who was deleted is still one of the people an address names', async () => {
    const { setBuiltInRole } = await import('../../lib/role-store.js');
    const left = await person('left');
    await setBuiltInRole(left.id, 'owner', owner.id);
    await db.query('UPDATE people SET deleted_at = now() WHERE id = $1', [left.id]);
    await db.query(`UPDATE accounts SET status = 'deleted', deleted_at = now() WHERE id = $1`, [left.id]);
    const next = await person('next', left.email);
    expect(await guard.checkTarget(admin.id, left.email)).toMatchObject({ ok: false, code: 'owner_only' });
    expect(await guard.checkTarget(owner.id, left.email)).toEqual({ ok: true, personId: next.id });
    expect(await guard.checkTarget(admin.id, next.id)).toEqual({ ok: true, personId: next.id });
  });

  it('someone who may only be acted on by an owner, and is neither owner nor administrator, counts when an address names them second', async () => {
    const emergency = await linkedPerson('emergency');
    await db.query('DELETE FROM account_roles WHERE account_id = $1', [emergency.id]);
    await db.query('INSERT INTO account_roles (account_id, role_id, granted_by) VALUES ($1, core_recovery_role($2), $3)', [emergency.id, org, owner.id]);
    const address = emergency.addresses['a Google alias'];
    const holder = await holderOf(address);
    expect(await guard.checkTarget(admin.id, address)).toMatchObject({ ok: false, status: 403, code: 'target_refused', personId: holder.id });
    expect(await guard.checkTarget(admin.id, holder.id)).toEqual({ ok: true, personId: holder.id });
    expect(await guard.checkTarget(owner.id, address)).toEqual({ ok: true, personId: holder.id });
  });

  it('an administrator through a role of the organization\'s own is one of its administrators', async () => {
    const custom = await person('custom');
    const role = await db.query(`INSERT INTO roles (organization_id, name) VALUES ($1, 'Site lead') RETURNING id`, [org]);
    await db.query(`INSERT INTO role_permissions (role_id, permission) VALUES ($1, 'admin:full')`, [role.rows[0].id]);
    await db.query('INSERT INTO account_roles (account_id, role_id, granted_by) VALUES ($1, $2, $3)', [custom.id, role.rows[0].id, owner.id]);
    // Without its owner the organization has two administrators, then one.
    await db.query(`UPDATE accounts SET status = 'locked', locked_at = now() WHERE id = $1`, [owner.id]);
    try {
      expect(await guard.checkTarget(admin.id, admin.id, { removesAccess: true })).toEqual({ ok: true, personId: admin.id });
      expect(await guard.checkTarget(admin.id, custom.id, { removesAccess: true })).toEqual({ ok: true, personId: custom.id });
      await db.query('DELETE FROM account_roles WHERE account_id = $1 AND role_id = $2', [custom.id, role.rows[0].id]);
      expect(await guard.checkTarget(admin.id, admin.id, { removesAccess: true })).toMatchObject({ ok: false, status: 409, code: 'last_admin' });
    } finally {
      await db.query(`UPDATE accounts SET status = 'active', locked_at = NULL WHERE id = $1`, [owner.id]);
    }
  });

  it('people an address names equally come in a fixed order, however the database finds them', async () => {
    const client = await db.getClient();
    // Grouped by hash, as in a large organization, rows come out in no order.
    await client.query('SET enable_sort = off; SET jit = off');
    try {
      for (let i = 0; i < 8; i++) {
        const pair = [await linkedPerson(`twin-a${i}`), await linkedPerson(`twin-b${i}`)];
        const address = `team-${i}@${domain}`;
        await db.query(`UPDATE gw_synced_users SET raw_data = $2 WHERE id = ANY($1::uuid[])`, [pair.map((p) => p.googleRow), JSON.stringify({ aliases: [address] })]);
        const ids = (await guard.targetFacts(admin.id, address, client)).map((p) => p.personId);
        expect(ids).toEqual(pair.map((p) => p.id).sort());
      }
    } finally {
      await client.query('RESET enable_sort; RESET jit');
      client.release();
    }
  });

  describe('through PUT /users/:person_id', () => {
    const put = (key: string, body: object) =>
      request(app).put(`/api/v1/organization/users/${encodeURIComponent(key)}`).set(cookie(admin)).send(body);
    const nameOf = async (p: Person) => (await db.query('SELECT first_name FROM people WHERE id = $1', [p.id])).rows[0].first_name;

    it('an address or another id where the person\'s id belongs is refused, and nothing is changed', async () => {
      for (const key of [member.email, member.google, member.addresses['a Google alias']]) {
        const res = await put(key, { first_name: 'Changed' });
        expect([key, res.status, res.body]).toEqual([key, 400, { error: { code: 'invalid_id', message: 'Name the person by their Helios id, not by an address or another id.' } }]);
      }
      expect(await nameOf(member)).toBe('member');
      expect(changes()).toEqual([]);
    });

    it.each(['%', '%E0%A4%A', '100%', '%41', 'a%40b.example', '\0', 'nobody@elsewhere.example'])('%j names nobody and answers 404', async (key) => {
      const res = await put(key, { first_name: 'Changed' });
      expect([res.status, res.body]).toEqual([404, { error: { code: 'not_found', message: 'User not found' } }]);
    });

    it('a value is read once: what an address is when written twice names nobody', async () => {
      expect((await put(encodeURIComponent(member.email), { first_name: 'Changed' })).status).toBe(404);
      expect(await nameOf(member)).toBe('member');
    });

    it('a second account, held by someone else or by nobody, is not linked before the platform has answered for it', async () => {
      const other = await linkedPerson('linked-other');
      const links = async () => (await db.query('SELECT person_id, source, external_id FROM platform_accounts WHERE organization_id = $1 ORDER BY id', [org])).rows;
      const before = await links();
      for (const body of [{ google_workspace_id: other.google }, { google_workspace_id: '399999999999999999999' }, { microsoft_365_id: other.microsoft }]) {
        const res = await put(member.id, { first_name: 'Changed', ...body });
        expect([body, res.status, res.body.error.code]).toEqual([body, 502, 'upstream_error']);
      }
      expect(await links()).toEqual(before);
      expect(await nameOf(member)).toBe('member');
    });
  });

  describe('an id is the same id however it is written', () => {
    const WAYS: Array<[string, (id: string) => string]> = [
      ['capitals', (id) => id.toUpperCase()],
      ['no hyphens', (id) => id.replaceAll('-', '')],
      ['braces', (id) => `{${id}}`],
    ];
    it.each(WAYS)('%s', async (_way, written) => {
      for (const id of [owner.id, owner.microsoft, owner.googleRow, owner.microsoftRow]) {
        expect(await guard.checkKnownTarget(admin.id, written(id))).toMatchObject({ ok: false, code: 'owner_only' });
        expect(await guard.checkTarget(owner.id, written(id))).toEqual({ ok: true, personId: owner.id });
        // An API key no account made acts on nobody Helios knows.
        expect((await guard.checkProxyTargets(null, org, [written(id)])).code).toBe('target_refused');
      }
      expect(await guard.checkTarget(admin.id, written(member.id))).toEqual({ ok: true, personId: member.id });
    });

    it('a Microsoft account linked under its id in capitals is still found by its sign-in name', async () => {
      const typed = await linkedPerson('typed');
      await db.query(`UPDATE platform_accounts SET external_id = upper(external_id) WHERE person_id = $1 AND source = 'microsoft_365'`, [typed.id]);
      expect(await guard.checkTarget(admin.id, typed.addresses['the Microsoft sign-in name'])).toEqual({ ok: true, personId: typed.id });
      expect(await guard.checkTarget(admin.id, typed.microsoft)).toEqual({ ok: true, personId: typed.id });
    });

    it('linking someone else\'s Microsoft account, its id in capitals', async () => {
      const { checkAccountLink } = await import('../../lib/account-link.js');
      const relink = (person: Person, id: string) => checkAccountLink({
        organizationId: org, actorAccountId: admin.id, source: 'microsoft_365', value: id.toUpperCase(),
        personId: person.id, personEmail: null,
      });
      expect(await relink(technician, owner.microsoft)).toMatchObject({ ok: false, code: 'owner_only' });
      expect(await relink(technician, admin.microsoft)).toMatchObject({ ok: false, code: 'own_account' });
      expect(await relink(member, member.microsoft)).toEqual({ ok: true, link: null });
    });

    // Whichever of the two the database finds first.
    it.each([
      ['the owner first, in capitals', true, true], ['the owner first', true, false],
      ['the owner second, in capitals', false, true], ['the owner second', false, false],
    ])('linking a Microsoft account two people hold, its id written two ways, asks the rule about both: %s', async (_what, ownerFirst, ownerCapitals) => {
      const shared = randomUUID();
      const [ownersId, othersId] = ownerCapitals ? [shared.toUpperCase(), shared] : [shared, shared.toUpperCase()];
      const holders: Array<[Person, string]> = [[await person('holds-owner'), ownersId], [await person('holds'), othersId]];
      const { setBuiltInRole } = await import('../../lib/role-store.js');
      await setBuiltInRole(holders[0][0].id, 'owner', owner.id);
      for (const [p, id] of ownerFirst ? holders : [...holders].reverse()) await link(p, 'microsoft_365', id, p.email);
      const to = await person('takes');
      const { checkAccountLink } = await import('../../lib/account-link.js');
      for (const id of [shared, shared.toUpperCase()]) {
        const answer = (actor: Person) => checkAccountLink({
          organizationId: org, actorAccountId: actor.id, source: 'microsoft_365', value: id, personId: to.id, personEmail: to.email,
        });
        expect(await answer(admin)).toMatchObject({ ok: false, code: 'owner_only' });
        // The rule lets an owner through; the account is then looked up, and Microsoft 365 has no answer here.
        expect(await answer(owner)).toMatchObject({ ok: false, code: 'upstream_error' });
      }
    });

    it('a route still knows the caller\'s own account', async () => {
      const own = admin.id.toUpperCase();
      const role = await request(app).put(`/api/v1/organization/users/${own}/role`).set(cookie(admin)).send({ role: 'member' });
      const lower = await request(app).put(`/api/v1/organization/users/${admin.id}/role`).set(cookie(admin)).send({ role: 'member' });
      expect([lower.status, lower.body.error?.code]).toEqual([400, expect.any(String)]);
      expect([role.status, role.body]).toEqual([lower.status, lower.body]);
      const removed = await request(app).delete(`/api/v1/organization/users/${own}`).set(cookie(admin));
      const plain = await request(app).delete(`/api/v1/organization/users/${admin.id}`).set(cookie(admin));
      expect([removed.status, removed.body]).toEqual([plain.status, plain.body]);
      expect(await statusOf(admin)).toBe('active');
      expect(calls).toEqual([]);
    });

    it('a technician cannot add an owner to a group, and can add a member', async () => {
      const g = await db.query(`INSERT INTO groups (organization_id, name) VALUES ($1, 'Names') RETURNING id`, [org]);
      const add = (p: Person) => request(app).post(`/api/v1/access-groups/${g.rows[0].id}/members`).set(cookie(technician)).send({ userId: p.id.toUpperCase() });
      const refused = await add(owner);
      expect([refused.status, refused.body.error?.code]).toEqual([403, 'owner_only']);
      expect((await add(member)).status).toBeLessThan(300);
      const rows = await db.query('SELECT person_id FROM group_members WHERE group_id = $1', [g.rows[0].id]);
      expect(rows.rows).toEqual([{ person_id: member.id }]);
    });
  });

  describe('through the routes, as an admin', () => {
    const google = (who: Person, address: string) =>
      request(app).patch(`/api/v1/google/admin/directory/v1/users/${encodeURIComponent(address)}`).set(cookie(who)).send({ orgUnitPath: '/' });
    const graph = (who: Person, key: string) =>
      request(app).patch(`/api/v1/microsoft/graph/v1.0/users/${encodeURIComponent(key)}`).set(cookie(who)).send({ accountEnabled: false });

    it('a Google call naming an owner\'s alias is not passed on; one naming ordinary people is', async () => {
      const address = owner.addresses['a Google alias'];
      await holderOf(address);
      const refused = await google(admin, address);
      expect([refused.status, refused.body.error?.code]).toEqual([403, 'owner_only']);
      expect(calls).toEqual([]);
      const shared = member.addresses['a Google alias'];
      await holderOf(shared);
      expect((await google(admin, shared)).status).toBe(200);
      expect((await google(owner, address)).status).toBe(200);
      expect(changes().map((c) => c.to)).toEqual([member.google, owner.google].map((id) => expect.stringContaining(`/users/${id}`)));
    });

    it('a Microsoft call naming an owner by sign-in name or by id in capitals is not passed on', async () => {
      const name = owner.addresses['the Microsoft sign-in name'];
      await holderOf(name);
      for (const key of [name, owner.microsoft.toUpperCase()]) {
        const refused = await graph(admin, key);
        expect([refused.status, refused.body.error?.code]).toEqual([403, 'owner_only']);
      }
      expect(calls).toEqual([]);
      expect((await graph(admin, member.microsoft.toUpperCase())).status).toBe(200);
      expect(changes()).toHaveLength(1);
    });

    it('blocking a person whose address is an owner\'s alias: no change is sent to Google, and the reply says the steps failed', async () => {
      const address = owner.addresses['a Google alias it may not edit'];
      const holder = await holderOf(address);
      await link(holder, 'google_workspace', `3000000000000${String(made).padStart(8, '0')}`, `own-${tag}@${domain}`);
      const res = await request(app).post(`/api/v1/organization/users/${holder.id}/block`).set(cookie(admin)).send({ reason: 'test' });
      expect([res.status, res.body.error?.code]).toEqual([502, 'upstream_error']);
      expect(changes().filter((c) => JSON.stringify(c).includes(address))).toEqual([]);
      expect(await statusOf(holder)).toBe('suspended');
      expect(await statusOf(owner)).toBe('active');
    });
  });
});
