/**
 * Bulk changes to people, one row at a time: the target rule is asked of each
 * row, and only a row it allows is sent to Google. Through the real routes and
 * services, against a real database (CI "Seed Schema Contract" job). Skipped
 * unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * The sign-in cookie, the queue and Google are stood in for. The Google
 * stand-in keeps every call, so a test can say which accounts were named.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `bulk-${tag}.example`;

/** Every Google call, in order: the method and what it was given. */
let calls: Array<{ method: string; args: any }> = [];
/** The account Google refuses to change, if any. */
let refusedByGoogle: string | null = null;

/** A client whose every method records the call and answers with nothing in it. */
function recorder(path: string[] = []): any {
  return new Proxy((): undefined => undefined, {
    get: (_t, key): any => (typeof key === 'symbol' || key === 'then' ? undefined : recorder([...path, key])),
    apply: (_t, _self, args) => {
      calls.push({ method: path.join('.'), args: args[0] });
      if (refusedByGoogle && args[0]?.userKey === refusedByGoogle) return Promise.reject(new Error('Not authorized to access this resource'));
      return Promise.resolve({ data: {} });
    },
  });
}
jest.unstable_mockModule('googleapis', () => ({ google: new Proxy({}, { get: () => () => recorder() }) }));
jest.unstable_mockModule('google-auth-library', () => ({ JWT: class { async authorize() { return {}; } } }));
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
jest.unstable_mockModule('../../services/queue.service.js', () => ({ queueService: { addBulkOperationJob: async () => ({ id: 1 }) } }));

const { db } = await import('../../database/connection.js');

run('Bulk changes ask the target rule of each row (real database)', () => {
  interface Person { id: string; email: string; google: string }
  let owner: Person;
  let admin: Person;
  let app: Express;
  let made = 0;

  async function person(name: string, linked = true): Promise<Person> {
    const id = randomUUID();
    const email = `${name}-${++made}@${domain}`;
    const google = `10000000000000${String(made).padStart(7, '0')}`;
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, email],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId: org, email, status: 'active' });
    if (linked) {
      await db.query(
        `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email)
         VALUES ($1, $2, 'google_workspace', $3, $4)`,
        [org, id, google, email],
      );
    }
    return { id, email, google };
  }

  const post = (path: string, body: object) =>
    request(app).post(`/bulk${path}`).set({ Cookie: `session=${admin.id}` }).send(body);
  const statusOf = async (p: Person) => (await db.query('SELECT status FROM accounts WHERE id = $1', [p.id])).rows[0].status;
  const profileOf = async (p: Person) =>
    (await db.query('SELECT department, organizational_unit FROM person_directory WHERE id = $1', [p.id])).rows[0];
  /** The accounts Google was asked about or told to change. */
  const named = () => [...new Set(calls.map((c) => c.args?.userKey ?? c.args?.memberKey ?? c.args?.requestBody?.email).filter(Boolean))].sort();
  const updates = () => calls.filter((c) => c.method === 'users.update').map((c) => c.args);

  /** Queues an operation through the route, runs it as the worker does and answers its rows. */
  async function runQueued(operationType: string, items: object[]): Promise<Array<{ success: boolean; result?: any; error?: string }>> {
    const res = await post('/execute', { operation_type: operationType, items });
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    const { bulkOperationsService } = await import('../../services/bulk-operations.service.js');
    return (await bulkOperationsService.processBulkOperation(res.body.data.bulk_operation_id)).results;
  }

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Bulk rows', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    await db.query(
      `INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain) VALUES ($1, $2, $3, $4)`,
      [org, JSON.stringify({ client_email: `robot@${domain}`, private_key: 'stand-in' }), `workspace-admin@${domain}`, domain],
    );
    await db.query(
      `INSERT INTO organization_modules (organization_id, module_id, is_enabled)
       SELECT $1, id, true FROM modules WHERE slug = 'google_workspace'`, [org]);
    owner = await person('owner');
    await bootstrapOwner(owner.id, org);
    admin = await person('admin');
    await setBuiltInRole(admin.id, 'admin', owner.id);

    const { default: router } = await import('../../routes/bulk-operations.routes.js');
    app = express();
    app.use(express.json());
    app.use('/bulk', router);
  });

  beforeEach(() => {
    calls = [];
    refusedByGoogle = null;
  });

  afterAll(async () => {
    await db.close();
  });

  describe('POST /bulk/sync/users', () => {
    it('a refused row and an unknown address are not sent to Google; the reply says what happened to each', async () => {
      const ordinary = await person('ordinary');
      const nobody = `nobody@${domain}`;
      const before = await profileOf(owner);
      const res = await post('/sync/users', {
        items: [owner.email, nobody, ordinary.email].map((email) => ({ email, department: 'Moved', organizational_unit: '/Moved' })),
      });
      expect(res.status).toBe(200);
      expect(named()).toEqual([ordinary.google]);
      expect(res.body.data).toEqual({
        total_items: 3,
        success_count: 1,
        failure_count: 2,
        results: [
          { email: owner.email, success: false, error: `${owner.email}: Only an owner can change an owner.` },
          { email: nobody, success: false, error: `User not found: ${nobody}` },
          { email: ordinary.email, success: true, person_id: ordinary.id, google_workspace: 'updated' },
        ],
      });
      expect(await profileOf(owner)).toEqual(before);
      expect(await profileOf(ordinary)).toEqual({ department: 'Moved', organizational_unit: '/Moved' });
    });

    const update = async (item: object, options: object = {}) => {
      const res = await post('/sync/users', { items: [item], ...options });
      expect(res.status).toBe(200);
      return res.body.data.results[0];
    };
    const unchanged: Record<string, string | null> = { department: null, organizational_unit: null };

    it('a row Google refuses changes nothing in Helios, and the reply carries the reason', async () => {
      const ordinary = await person('ordinary');
      refusedByGoogle = ordinary.google;
      const row = await update({ email: ordinary.email, organizational_unit: '/Moved' });
      expect(row).toEqual({ email: ordinary.email, success: false, error: expect.stringMatching(/Google Workspace refused.*Not authorized.*Nothing was changed/) });
      expect(await profileOf(ordinary)).toEqual(unchanged);
    });

    it('manager_email is set on the linked account, with other fields or on its own; empty clears it', async () => {
      const ordinary = await person('ordinary');
      const made = { email: ordinary.email, success: true, person_id: ordinary.id, google_workspace: 'updated' };
      expect(await update({ email: ordinary.email, organizational_unit: '/Moved', manager_email: owner.email })).toEqual(made);
      expect(await update({ email: ordinary.email, manager_email: owner.email })).toEqual(made);
      expect(await update({ email: ordinary.email, manager_email: '' })).toEqual(made);
      const manager = { relations: [{ type: 'manager', value: owner.email }] };
      expect(updates()).toEqual([{ ...manager, orgUnitPath: '/Moved' }, manager, { relations: [] }]
        .map((requestBody) => ({ userKey: ordinary.google, requestBody })));
    });

    it('a manager with no account to set it on fails the row', async () => {
      const unlinked = await person('unlinked', false);
      const linked = await person('linked');
      const row = await update({ email: unlinked.email, department: 'Moved', manager_email: owner.email });
      expect(row).toMatchObject({ success: false, error: expect.stringContaining('no linked account') });
      const local = await update({ email: linked.email, department: 'Moved', manager_email: owner.email }, { sync_to_google_workspace: false });
      expect(local).toMatchObject({ success: false, error: expect.stringContaining('not sent') });
      expect(calls).toEqual([]);
      expect(await Promise.all([profileOf(unlinked), profileOf(linked)])).toEqual([unchanged, unchanged]);
    });

    it('google_workspace_id is the person\'s own account or the row fails', async () => {
      const ordinary = await person('ordinary');
      const row = await update({ email: ordinary.email, department: 'Moved', google_workspace_id: owner.google });
      expect(row).toMatchObject({ success: false, error: expect.stringContaining('is not this person\'s') });
      expect(calls).toEqual([]);
      expect(await profileOf(ordinary)).toEqual(unchanged);
      expect((await update({ email: ordinary.email, department: 'Moved', google_workspace_id: ordinary.google })).google_workspace).toBe('updated');
      expect(named()).toEqual([ordinary.google]);
    });

    it('Helios only: a person with no linked account, a request that says so, and the module turned off', async () => {
      const unlinked = await person('unlinked', false);
      const linked = await person('linked');
      const off = await person('off');
      const moved = (p: Person) => ({ email: p.email, department: 'Moved' });
      expect((await update(moved(unlinked))).google_workspace).toBe('not linked');
      expect((await update(moved(linked), { sync_to_google_workspace: false })).google_workspace).toBe('not sent');
      const setModule = (on: boolean) => db.query('UPDATE organization_modules SET is_enabled = $2 WHERE organization_id = $1', [org, on]);
      await setModule(false);
      try {
        expect((await update(moved(off))).google_workspace).toBe('not sent');
      } finally {
        await setModule(true);
      }
      expect(calls).toEqual([]);
      for (const p of [unlinked, linked, off]) expect((await profileOf(p)).department).toBe('Moved');
    });

    it('a value the database does not take fails its row with fixed text', async () => {
      const unlinked = await person('unlinked', false);
      expect(await update({ email: unlinked.email, department: 'a\u0000b' })).toEqual({ email: unlinked.email, success: false, error: 'Helios could not save this row' });
    });

    it('a row that is not an object or changes nothing fails on its own', async () => {
      const ordinary = await person('ordinary');
      const res = await post('/sync/users', { items: [null, { email: ordinary.email }, { email: ordinary.email, department: 'Moved' }] });
      expect(res.body.data.results.map((r: { success: boolean }) => r.success)).toEqual([false, false, true]);
    });
  });

  describe('the queued operations', () => {
    it('user_suspend: a refused row makes no Google call; an allowed one is suspended by its Google id', async () => {
      const ordinary = await person('ordinary');
      const rows = await runQueued('user_suspend', [{ email: owner.email }, { email: `nobody@${domain}` }, { email: ordinary.email }]);
      expect(rows.map((r) => r.success)).toEqual([false, false, true]);
      expect(rows[0].error).toContain('Only an owner can change an owner.');
      expect(named()).toEqual([ordinary.google]);
      expect(updates()).toEqual([{ userKey: ordinary.google, requestBody: { suspended: true } }]);
      expect(await Promise.all([statusOf(owner), statusOf(ordinary)])).toEqual(['active', 'suspended']);
    });

    it('user_update moves people to an organizational unit, row by row', async () => {
      const ordinary = await person('ordinary');
      const rows = await runQueued('user_update', [owner, ordinary].map(({ email }) => ({ email, organizational_unit: '/New' })));
      expect(rows.map((r) => r.success)).toEqual([false, true]);
      expect(named()).toEqual([ordinary.google]);
      expect(updates()).toEqual([{ userKey: ordinary.google, requestBody: { orgUnitPath: '/New' } }]);
      expect((await profileOf(ordinary)).organizational_unit).toBe('/New');
    });

    it('group_membership_add and group_membership_remove change a group named by its id', async () => {
      const ordinary = await person('ordinary');
      const group = await db.query(
        `INSERT INTO groups (organization_id, name, email, external_source, external_id)
         VALUES ($1, 'Team', $2, 'google_workspace', $3) RETURNING id`,
        [org, `team@${domain}`, `team-${tag}`],
      );
      const items = [owner, ordinary].map(({ email }) => ({ person_email: email, group_id: group.rows[0].id }));
      const members = async () => (await db.query('SELECT person_id FROM group_members WHERE group_id = $1', [group.rows[0].id])).rows.map((r: { person_id: string }) => r.person_id);
      for (const [type, after] of [['group_membership_add', [ordinary.id]], ['group_membership_remove', []]] as const) {
        calls = [];
        const rows = await runQueued(type, items);
        expect(rows.map((r) => r.success)).toEqual([false, true]);
        expect(named()).toEqual([ordinary.email]);
        expect(await members()).toEqual(after);
      }
    });
  });

  it.each([
    ['suspend', (p: Person[]) => ({ person_emails: p.map((x) => x.email) })],
    ['move-ou', (p: Person[]) => ({ person_emails: p.map((x) => x.email), target_organizational_unit: '/New' })],
    ['group-members', (p: Person[]) => ({ operations: p.map((x) => ({ person_email: x.email, group_id: randomUUID(), operation: 'add' })) })],
  ])('POST /bulk/sync/%s is not a route', async (path, body) => {
    const ordinary = await person('ordinary');
    const res = await post(`/sync/${path}`, body([owner, ordinary]));
    expect(calls).toEqual([]);
    expect(res.status).toBe(404);
    expect(await Promise.all([statusOf(owner), statusOf(ordinary)])).toEqual(['active', 'active']);
  });

  it('GET /bulk/sync/estimate is not a route', async () => {
    expect((await request(app).get('/bulk/sync/estimate?item_count=3').set({ Cookie: `session=${admin.id}` })).status).toBe(404);
  });
});
