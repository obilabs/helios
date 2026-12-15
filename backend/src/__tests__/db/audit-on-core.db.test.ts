/**
 * The audit log on core, against a real database (CI "Seed Schema Contract"
 * job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Every row is core's audit_logs, written through helios_audit_write() (the
 * one writer): the log refuses UPDATE and DELETE; a vendor key is a provider;
 * a review writes helios_audit_reviews and never the entry; an erased person
 * reads "Deleted user"; and verify_audit_logs_chain() passes after a mixed run
 * of writes (sessions, keys, providers, the system, the group functions and
 * core's erase).
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router, Request, Response } from 'express';
import request from 'supertest';
import { auditLog } from '@obilabs/core';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `audit-${tag}.example`;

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
const { securityAudit } = await import('../../services/security-audit.service.js');

run('Audit log on core (real database)', () => {
  const ids = { owner: '', member: '', leaver: '' };
  const keys = { vendor: { id: '', key: '' }, service: { id: '', key: '' } };
  const email = (name: string) => `${name}@${domain}`;
  let routes: Express;
  let api: Express;

  async function person(name: string, account = true): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, email(name)],
    );
    if (account) {
      const { createAccount } = await import('../../lib/accounts.js');
      await createAccount({ personId: id, organizationId: org, email: email(name), status: 'active' });
    }
    return id;
  }

  async function apiKey(type: 'vendor' | 'service'): Promise<{ id: string; key: string }> {
    const { generateApiKey } = await import('../../utils/apiKey.js');
    const k = generateApiKey();
    const r = await db.query(
      `INSERT INTO api_keys (organization_id, name, key_type, key_prefix, key_hash, scopes)
       VALUES ($1, $2, $3, $4, $5, '{people:read}') RETURNING id`,
      [org, type === 'vendor' ? `Acme IT ${tag}` : `Backup ${tag}`, type, k.prefix, k.hash],
    );
    return { id: r.rows[0].id, key: k.key };
  }

  const rows = async (where: string, params: unknown[]) =>
    (await db.query(`SELECT * FROM audit_logs WHERE organization_id = $1 AND ${where} ORDER BY chain_seq`, [org, ...params])).rows;
  const as = (who: string) => ({ Cookie: `session=${who}` });

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Audit test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.member = await person('member');
    ids.leaver = await person('leaver');
    keys.vendor = await apiKey('vendor');
    keys.service = await apiKey('service');

    const { default: router } = (await import('../../routes/audit-logs.routes.js')) as { default: Router };
    routes = express();
    routes.use(express.json());
    routes.use('/r', router);

    // A key-authenticated API: the app-wide audit middleware, API key auth,
    // a route a key may call, and a proxy-shaped route (lib/proxy-audit.ts).
    const { auditMiddleware } = await import('../../middleware/audit.middleware.js');
    const { authenticateApiKey } = await import('../../middleware/api-key-auth.js');
    const { requirePermission } = await import('../../middleware/require-permission.js');
    const { openProxyAudit } = await import('../../lib/proxy-audit.js');
    api = express();
    api.use(express.json());
    api.use('/api/v1', auditMiddleware);
    api.use(authenticateApiKey);
    api.post('/api/v1/directory-exports', requirePermission('people:read', { from: 'api_key' }),
      (_req: Request, res: Response) => { res.status(201).json({ success: true }); });
    api.post('/api/google/admin/directory/v1/users', requirePermission('people:read', { from: 'api_key' }),
      async (req: Request, res: Response) => {
        (req as any).user = { organizationId: org };
        const audit = await openProxyAudit(req, { api: 'google_api', path: 'admin/directory/v1/users' });
        await audit.done({ status: 'failure', statusCode: 400, error: 'Google Workspace not configured', duration: 1 });
        res.status(400).json({ success: false });
      });
  });

  afterAll(async () => {
    await db.close();
  });

  it('the log refuses UPDATE and DELETE', async () => {
    const id = await securityAudit.log({
      action: 'settings.update', actorId: ids.owner, organizationId: org, outcome: 'success',
    });
    expect(id).toBeTruthy();
    await expect(db.query(`UPDATE audit_logs SET outcome = 'failure' WHERE id = $1`, [id])).rejects.toThrow(/append-only/);
    await expect(db.query('DELETE FROM audit_logs WHERE id = $1', [id])).rejects.toThrow(/append-only/);
    expect((await rows('id = $2', [id]))[0].outcome).toBe('success');
  });

  it('a vendor-key action is a provider row: the key and the person the vendor reported', async () => {
    const res = await request(api)
      .post('/api/v1/directory-exports')
      .set('X-API-Key', keys.vendor.key)
      .set('X-Actor-Name', 'Tess Tech')
      .set('X-Actor-Email', 'tess@acme.example')
      .send({});
    expect(res.status).toBe(201);
    // The middleware writes on 'finish'; give it a moment.
    let row: any;
    for (let i = 0; i < 50 && !row; i++) {
      row = (await rows(`action = 'directory_exports.create'`, []))[0];
      if (!row) await new Promise((r) => setTimeout(r, 100));
    }
    expect(row).toMatchObject({
      actor_type: 'provider', actor_id: keys.vendor.id, actor_email: 'tess@acme.example', outcome: 'success',
    });
    expect(row.changes_after._audit).toMatchObject({ key_type: 'vendor', reported_name: 'Tess Tech' });
    const named = (await db.query('SELECT actor_name, provider_name FROM helios_audit_entries WHERE id = $1', [row.id])).rows[0];
    expect(named).toEqual({ actor_name: 'tess@acme.example', provider_name: `Acme IT ${tag}` });
  });

  it('a proxy call by a vendor key is two provider rows with one request id', async () => {
    const res = await request(api)
      .post('/api/google/admin/directory/v1/users')
      .set('X-API-Key', keys.vendor.key)
      .set('X-Actor-Name', 'Tess Tech')
      .set('X-Actor-Email', 'tess@acme.example')
      .send({ primaryEmail: 'x@example.com', password: 'Secret-123' });
    expect(res.status).toBe(400);
    const pair = await rows(`action IN ('google_api.post.requested', 'google_api.post')`, []);
    expect(pair.map((r: any) => r.action)).toEqual(['google_api.post.requested', 'google_api.post']);
    expect(pair.every((r: any) => r.actor_type === 'provider' && r.actor_id === keys.vendor.id)).toBe(true);
    expect(pair[0].changes_after._audit.request_id).toBe(pair[1].changes_after._audit.request_id);
    expect(pair[1].outcome).toBe('failure');
    expect(JSON.stringify(pair[0].changes_after)).not.toContain('Secret-123');
  });

  it('a service key is an api_key row with no email', async () => {
    const res = await request(api).post('/api/v1/directory-exports').set('X-API-Key', keys.service.key).send({});
    expect(res.status).toBe(201);
    let row: any;
    for (let i = 0; i < 50 && !row; i++) {
      row = (await rows(`action = 'directory_exports.create' AND actor_type = 'api_key'`, []))[0];
      if (!row) await new Promise((r) => setTimeout(r, 100));
    }
    expect(row).toMatchObject({ actor_id: keys.service.id, actor_email: null });
  });

  it('a review writes helios_audit_reviews and never the entry', async () => {
    const id = (await securityAudit.log({
      action: 'api_key.revoke', actorId: ids.owner, organizationId: org, outcome: 'success', flagged: true,
      targetType: 'api_key', targetId: keys.service.id,
    }))!;
    const before = (await rows('id = $2', [id]))[0];
    const open = await request(routes).get(`/r/reviews?ids=${id}`).set(as(ids.owner));
    expect(open.body.data).toEqual([expect.objectContaining({ audit_log_id: id, flagged: true, reviewed_at: null })]);

    const refused = await request(routes).patch(`/r/${id}/review`).set(as(ids.member)).send({ reviewed: true });
    expect(refused.status).toBe(403);

    const done = await request(routes).patch(`/r/${id}/review`).set(as(ids.owner)).send({ reviewed: true, note: 'expected' });
    expect(done.status).toBe(200);
    const review = (await db.query('SELECT * FROM helios_audit_reviews WHERE audit_log_id = $1', [id])).rows[0];
    expect(review).toMatchObject({ flagged: true, reviewed_by: ids.owner, note: 'expected' });
    expect(review.reviewed_at).not.toBeNull();

    const after = (await rows('id = $2', [id]))[0];
    expect(after).toEqual(before);

    const listed = await request(routes).get('/r?review=reviewed').set(as(ids.owner));
    expect(listed.body.data.map((e: any) => e.id)).toContain(id);
    const missing = await request(routes).patch(`/r/${randomUUID()}/review`).set(as(ids.owner)).send({ flagged: true });
    expect(missing.status).toBe(404);
  });

  it('an erased actor reads "Deleted user", and the list serves core audit items', async () => {
    const id = (await securityAudit.log({
      action: 'person.update', actorId: ids.leaver, organizationId: org, outcome: 'success',
      targetType: 'person', targetId: ids.member, targetIdentifier: email('member'),
      changesBefore: { title: 'a' }, changesAfter: { title: 'b' },
    }))!;
    const before = await request(routes).get(`/r?actorId=${ids.leaver}`).set(as(ids.owner));
    expect(before.body.data[0]).toMatchObject({ id, actor_name: 'leaver Test', actor_email: email('leaver') });

    await db.query('SELECT helios_suspend_account($1, $2, $3, NULL)', [ids.leaver, 'deactivated', 'Left']);
    await db.query('SELECT helios_delete_person($1, $2, $3)', [ids.leaver, ids.owner, 'left']);
    await db.query('SELECT helios_erase_person($1, $2)', [ids.leaver, ids.owner]);

    const res = await request(routes).get(`/r?actorId=${ids.leaver}`).set(as(ids.owner));
    expect(res.status).toBe(200);
    const entry = res.body.data.find((e: any) => e.id === id);
    expect(entry).toMatchObject({ actor_type: 'account', actor_name: 'Deleted user', actor_email: null, changed_fields: ['title'] });
    expect(() => auditLog.parse(entry)).not.toThrow();
    for (const e of res.body.data) auditLog.parse(e);
    // The export reads the same names.
    const csv = await request(routes).get(`/r/export?actorId=${ids.leaver}`).set(as(ids.owner));
    expect(csv.text).toContain('Deleted user');
    expect(csv.text).not.toContain(email('leaver'));
  });

  it('the chain verifies after a mixed run of writes', async () => {
    const { addGroupMember, removeGroupMember } = await import('../../lib/group-members.js');
    const g = (await db.query(
      `INSERT INTO groups (organization_id, name, membership_type) VALUES ($1, $2, 'assigned') RETURNING id`,
      [org, `Chain ${tag}`],
    )).rows[0].id;
    await addGroupMember({ groupId: g, personId: ids.member, actorId: ids.owner, context: { requestId: 'req-chain' } });
    await removeGroupMember({ groupId: g, personId: ids.member, actorId: null, context: { actorType: 'system', reason: 'test' } });
    await securityAudit.log({ action: 'sync.google.start', actorType: 'system', organizationId: org, outcome: 'success' });
    await securityAudit.logAuth({ action: 'auth.sign_in.failure', outcome: 'failure', email: `nobody@${domain}`, organizationId: org });

    const group = await rows('target_id = $2', [g]);
    expect(group.map((r: any) => [r.action, r.actor_type])).toEqual([
      ['group_member.add', 'account'], ['group_member.remove', 'system'],
    ]);
    expect(group[0].changes_after._audit.request_id).toBe('req-chain');
    const unknown = (await rows(`action = 'auth.sign_in.failure'`, []))[0];
    expect(unknown).toMatchObject({ actor_type: 'account', actor_id: null, actor_email: `nobody@${domain}` });

    const res = await request(routes).get('/r/integrity').set(as(ids.owner));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ ok: true, first_break_id: null });
    expect(res.body.data.checked_rows).toBeGreaterThan(10);
  });
});
