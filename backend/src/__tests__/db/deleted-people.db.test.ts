/**
 * /organization/deleted-people: the one place deleted people are shown, a hold
 * on one of them, and the permanent erase. Against a real database (CI "Seed
 * Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that
 * database. Storage is stood in for.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';
import { auditLog, errorReply } from '@obilabs/core';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `deleted-${tag}.example`;

const storage = { refuse: false, asked: [] as string[] };
jest.unstable_mockModule('../../services/s3.service.js', () => ({
  s3Service: { deleteFile: async (path: string) => { storage.asked.push(path); return !storage.refuse; } },
}));
jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
        return id ? { user: { id, email: `${id}@${domain}`, organizationId: org }, session: { token: `t-${id}` } } : null;
      },
    },
  },
}));

const { db } = await import('../../database/connection.js');
const { noticesFor, setNotices } = await import('../../lib/person-notices.js');
const { removeErasedFiles } = await import('../../services/erased-files.service.js');

run('/organization/deleted-people (real database)', () => {
  const ids = { owner: '', admin: '', tech: '', live: '' };
  let app: Express;
  const send = (method: 'get' | 'put' | 'post' | 'delete', path: string, who: string, body?: object) => {
    const r = request(app)[method](`/deleted-people${path}`).set({ Cookie: `session=${who}` });
    return body ? r.send(body) : r;
  };
  const code = (body: unknown) => errorReply.parse(body).error.code;

  async function person(name: string, email: string | null = `${name}@${domain}`): Promise<string> {
    const id = randomUUID();
    await db.query(`INSERT INTO people (id, organization_id, person_type, first_name, last_name, email) VALUES ($1, $2, 'staff', $3, 'Test', $4)`, [id, org, name, email]);
    if (email) {
      const { createAccount } = await import('../../lib/accounts.js');
      await createAccount({ personId: id, organizationId: org, email, status: 'active' });
    }
    return id;
  }
  async function deleted(name: string, email?: string | null): Promise<string> {
    const id = await person(name, email);
    await db.query('SELECT helios_delete_person($1, $2, $3)', [id, ids.owner, `${name} left`]);
    return id;
  }
  const link = (id: string, source: string, state: string) => db.query(
    `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email, platform_state) VALUES ($1, $2, $3, $4, $5, $6)`,
    [org, id, source, randomUUID(), `${source}-${id.slice(0, 6)}@${domain}`, state]);
  const erased = async (id: string) => (await db.query('SELECT erased_at IS NOT NULL AS erased FROM people WHERE id = $1', [id])).rows[0].erased as boolean;

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Deleted people test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.admin = await person('admin');
    await setBuiltInRole(ids.admin, 'admin', ids.owner);
    ids.tech = await person('tech');
    await setBuiltInRole(ids.tech, 'technician', ids.owner);
    ids.live = await person('live');
    app = express();
    app.use(express.json());
    app.use('/deleted-people', (await import('../../routes/deleted-people.routes.js')).default);
  });
  beforeEach(() => { storage.refuse = false; storage.asked = []; });
  afterAll(async () => { await db.close?.(); });

  it('lists who is deleted, the last one first; finds by name and by any address; pages', async () => {
    const [ann, bob] = [await deleted('Ann'), await deleted('Bob')];
    await link(ann, 'google_workspace', 'deleted');
    const gone = await deleted('Gone');
    await db.query('SELECT helios_erase_person($1, $2)', [gone, ids.owner]);
    const all = await send('get', '', ids.admin);
    expect(all.status).toBe(200);
    expect(all.body.data.map((p: any) => p.id)).toEqual([bob, ann]);
    expect(all.body.data[1]).toMatchObject({
      first_name: 'Ann', email: `Ann@${domain}`, deleted_reason: 'Ann left', deleted_by_name: 'owner Test', hold: null,
      linked_accounts: [{ source: 'google_workspace', state: 'deleted', last_seen_at: null }],
    });
    for (const [search, found] of [['ann t', [ann]], [`google_workspace-${ann.slice(0, 6)}`, [ann]], ['nobody', []], ['100%', []]] as Array<[string, string[]]>) {
      expect([search, (await send('get', `?search=${encodeURIComponent(search)}`, ids.owner)).body.data.map((p: any) => p.id)]).toEqual([search, found]);
    }
    const first = await send('get', '?limit=1', ids.owner);
    expect(first.body.data).toHaveLength(1);
    expect((await send('get', `?limit=1&cursor=${first.body.next_cursor}`, ids.owner)).body).toMatchObject({ data: [{ id: ann }], next_cursor: null });
  });

  it('reading is for owners and administrators; holding and erasing for owners', async () => {
    const id = await deleted('Rae');
    for (const path of ['', `/${id}`, `/${id}/logs`]) {
      expect((await send('get', path, ids.tech)).status).toBe(403);
      expect((await send('get', path, ids.admin)).status).toBe(200);
    }
    for (const [method, path] of [['put', 'hold'], ['delete', 'hold'], ['post', 'erase']] as const) {
      const body = { reason: 'x', confirm: `Rae@${domain}` };
      expect((await send(method, `/${id}/${path}`, ids.tech, body)).status).toBe(403);
      const admin = await send(method, `/${id}/${path}`, ids.admin, body);
      expect([admin.status, code(admin.body)]).toEqual([403, 'owner_only']);
    }
    expect(await erased(id)).toBe(false);
  });

  it('someone who is not deleted is not found here', async () => {
    for (const [method, path, body] of [['get', '', undefined], ['get', '/logs', undefined], ['put', '/hold', { reason: 'x' }], ['post', '/erase', { confirm: `live@${domain}` }]] as const) {
      expect((await send(method, `/${ids.live}${path}`, ids.owner, body)).status).toBe(404);
    }
    expect((await send('get', `/live@${domain}`, ids.owner)).status).toBe(400);
    expect(await erased(ids.live)).toBe(false);
  });

  it('details say what to type and which accounts may still be there; the log has what was done to them and by them', async () => {
    const id = await deleted('Dee');
    await link(id, 'google_workspace', 'suspended');
    await link(id, 'microsoft_365', 'deleted');
    const { body } = await send('get', `/${id}`, ids.admin);
    expect((await send('get', `/${id}`, ids.owner)).body.data.erase.allowed).toBe(true);
    expect(body.data.erase).toMatchObject({ allowed: false, confirm_with: `Dee@${domain}`, accounts_left: [{ source: 'google_workspace', state: 'suspended' }] });
    expect(body.data.erase.accounts_left).toHaveLength(1);
    for (const [actor, action, target] of [[ids.owner, 'person.update', id], [id, 'group.create', 'g-1'], [ids.owner, 'person.update', ids.live]]) {
      await db.query(`SELECT helios_audit_write($1, 'account', $2, NULL, NULL, $3, 'people', 'person', $4, 'T', NULL, NULL, 'success')`, [org, actor, action, target]);
    }
    const log = (await send('get', `/${id}/logs`, ids.admin)).body.data;
    for (const entry of log) auditLog.parse(entry);
    expect(log.map((e: any) => e.action)).toEqual(expect.arrayContaining(['group.create', 'person.update']));
    expect(log.every((e: any) => e.target_id === id || e.actor_id === id)).toBe(true);
  });

  it('a hold needs a reason, stops an erase, and is recorded; taken off, the erase goes on', async () => {
    const id = await deleted('Hal');
    for (const reason of [undefined, '  ', 'x'.repeat(501)]) expect((await send('put', `/${id}/hold`, ids.owner, { reason })).status).toBe(400);
    const held = await send('put', `/${id}/hold`, ids.owner, { reason: ' An open claim ' });
    expect(held.body.data.hold).toMatchObject({ reason: 'An open claim', held_by_name: 'owner Test' });
    const refused = await send('post', `/${id}/erase`, ids.owner, { confirm: `hal@${domain}` });
    expect([refused.status, code(refused.body)]).toEqual([409, 'on_hold']);
    expect(await erased(id)).toBe(false);
    expect((await send('delete', `/${id}/hold`, ids.owner)).status).toBe(204);
    expect((await send('delete', `/${id}/hold`, ids.owner)).status).toBe(404);
    const actions = (await send('get', `/${id}/logs`, ids.owner)).body.data.map((e: any) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['person.hold', 'person.hold.release']));
    expect((await send('post', `/${id}/erase`, ids.owner, { confirm: `hal@${domain}` })).status).toBe(200);
  });

  it('nobody is erased while an offboarding of theirs is carried out, before and after it sent a deletion', async () => {
    const { beginRun } = await import('../../lib/unfinished-offboardings.js');
    const id = await deleted('Rob');
    const run = beginRun(id);
    for (const sent of [false, true]) {
      run.deletionSent = sent;
      const res = await send('post', `/${id}/erase`, ids.owner, { confirm: `rob@${domain}` });
      expect([res.status, code(res.body), await erased(id)]).toEqual([409, 'action_running', false]);
    }
    run.end();
    expect((await send('post', `/${id}/erase`, ids.owner, { confirm: `rob@${domain}` })).status).toBe(200);
  });

  it('an erase needs the address typed; without an address, the name', async () => {
    const [id, unnamed] = [await deleted('Eve'), await deleted('Una', null)];
    for (const confirm of [undefined, '', 'Eve Test', 'yes']) {
      const res = await send('post', `/${id}/erase`, ids.owner, { confirm });
      expect([res.status, code(res.body)]).toEqual([400, 'confirmation_needed']);
    }
    expect(await erased(id)).toBe(false);
    expect((await send('post', `/${unnamed}/erase`, ids.owner, { confirm: 'una test' })).status).toBe(200);
    expect(await erased(unnamed)).toBe(true);
  });

  it('an account that may still be there is said first, and nothing is erased until the request says to leave it', async () => {
    const id = await deleted('Lea');
    await link(id, 'google_workspace', 'active');
    await link(id, 'microsoft_365', 'suspended');
    const first = await send('post', `/${id}/erase`, ids.owner, { confirm: `Lea@${domain}` });
    expect([first.status, code(first.body)]).toEqual([409, 'linked_accounts_left']);
    expect(first.body.error.message).toMatch(/Google Workspace and Microsoft 365.*next sync adds/);
    expect(await erased(id)).toBe(false);
    expect((await send('post', `/${id}/erase`, ids.owner, { confirm: `Lea@${domain}`, linked_accounts: 'delete' })).status).toBe(400);
    expect((await send('post', `/${id}/erase`, ids.owner, { confirm: `Lea@${domain}`, linked_accounts: 'leave' })).status).toBe(200);
    expect(await erased(id)).toBe(true);
  });

  it('after an erase: gone from the list, notes dropped, the erase on record without who it was', async () => {
    const id = await deleted('Max');
    setNotices(org, id, 'delete', [{ code: 'snapshot_not_taken', message: `Max@${domain}` }] as any);
    const res = await send('post', `/${id}/erase`, ids.owner, { confirm: `Max@${domain}` });
    expect(res.body.data).toEqual({ id, erased_at: expect.any(String), files_left: 0 });
    expect((await send('get', `/${id}`, ids.owner)).status).toBe(404);
    expect(noticesFor(org, id)).toEqual([]);
    const entries = (await db.query(`SELECT action, outcome, target_name FROM helios_audit_entries WHERE target_id = $1 AND action LIKE 'person.erase%' ORDER BY chain_seq`, [id])).rows;
    expect(entries).toEqual([
      { action: 'person.erase.requested', outcome: 'success', target_name: 'Deleted user' }, { action: 'person.erase', outcome: 'success', target_name: 'Deleted user' },
    ]);
  });

  it('files go after the erase; one storage did not remove is kept on the list and tried again', async () => {
    const id = await deleted('Vic');
    const path = `media/${tag}/vic.webm`;
    await db.query(`INSERT INTO user_media (user_id, media_type, storage_path) VALUES ($1, 'voice_intro', $2)`, [id, path]);
    storage.refuse = true;
    const res = await send('post', `/${id}/erase`, ids.owner, { confirm: `Vic@${domain}` });
    expect([res.status, res.body.data.files_left]).toEqual([200, 1]);
    const listed = async () => (await db.query('SELECT attempts, last_error, next_attempt_at > now() AS later FROM helios_erased_files WHERE storage_path = $1', [path])).rows;
    expect(await listed()).toEqual([{ attempts: 1, last_error: expect.any(String), later: true }]);
    storage.refuse = false;
    storage.asked = [];
    await removeErasedFiles();
    expect(storage.asked).not.toContain(path); // not due yet
    await db.query('UPDATE helios_erased_files SET next_attempt_at = now() WHERE storage_path = $1', [path]);
    await removeErasedFiles();
    expect(storage.asked).toContain(path);
    expect(await listed()).toEqual([]);
  });
});
