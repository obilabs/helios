/**
 * The audit log on core, against a real database (CI "Seed Schema Contract"
 * job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Every row is core's audit_logs, written through helios_audit_write() (the
 * one writer): the log refuses UPDATE and DELETE; a vendor key is a provider;
 * a session and a key on one request are refused; a review adds to the
 * entry's append-only history, never the entry, and nobody reviews an entry
 * about themselves; an erased person reads "Deleted user" and rows that
 * mention them are redacted; and verify_audit_logs_chain() passes after a
 * mixed run of writes (sessions, keys, providers, the system, the group
 * functions and core's erase).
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
  const ids = { owner: '', member: '', leaver: '', auditor: '', gone: '' };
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
    ids.auditor = await person('auditor');
    ids.gone = await person('gone');
    const { grantRole } = await import('../../lib/accounts.js');
    await grantRole(ids.auditor, 'admin', ids.owner);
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
    api.post('/api/v1/google/admin/directory/v1/users', requirePermission('people:read', { from: 'api_key' }),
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
      .post('/api/v1/google/admin/directory/v1/users')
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
      action: 'api_key.revoke', actorId: ids.member, organizationId: org, outcome: 'success', flagged: true,
      targetType: 'api_key', targetId: keys.service.id,
    }))!;
    const before = (await rows('id = $2', [id]))[0];
    const open = await request(routes).get(`/r/reviews?ids=${id}`).set(as(ids.owner));
    expect(open.body.data).toEqual([expect.objectContaining({ audit_log_id: id, flagged: true, reviewed_at: null })]);

    const refused = await request(routes).patch(`/r/${id}/review`).set(as(ids.member)).send({ reviewed: true });
    expect(refused.status).toBe(403);

    const done = await request(routes).patch(`/r/${id}/review`).set(as(ids.owner)).send({ reviewed: true, note: 'expected' });
    expect(done.status).toBe(204);
    const review = (await db.query('SELECT * FROM helios_audit_review_state WHERE audit_log_id = $1', [id])).rows[0];
    expect(review).toMatchObject({ flagged: true, reviewed_by: ids.owner, note: 'expected', recorded_by: ids.owner });
    expect(review.reviewed_at).not.toBeNull();

    const after = (await rows('id = $2', [id]))[0];
    expect(after).toEqual(before);

    const listed = await request(routes).get('/r?review=reviewed').set(as(ids.owner));
    expect(listed.body.data.map((e: any) => e.id)).toContain(id);
    const missing = await request(routes).patch(`/r/${randomUUID()}/review`).set(as(ids.owner)).send({ flagged: true });
    expect(missing.status).toBe(404);
  });

  it('a request with a session and an API key is refused, and no row names the key', async () => {
    const provider = async () => (await rows(`actor_id = $2`, [keys.vendor.id])).length;
    const before = await provider();
    const res = await request(api)
      .post('/api/v1/directory-exports')
      .set('X-API-Key', keys.vendor.key)
      .set('Cookie', `helios.session_token=${ids.owner}`)
      .set('X-Actor-Email', 'tess@acme.example')
      .set('X-Actor-Name', 'Tess Tech')
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.error?.code).toBe('two_credentials');
    await new Promise((r) => setTimeout(r, 300));
    expect(await provider()).toBe(before);
  });

  it('nobody reviews an entry about themselves; a review is history, recorded in the log', async () => {
    // By the member, about the owner.
    const id = (await securityAudit.log({
      action: 'person.update', actorId: ids.member, organizationId: org, outcome: 'success', flagged: true,
      targetType: 'person', targetId: ids.owner,
    }))!;
    const own = await request(routes).patch(`/r/${id}/review`).set(as(ids.owner)).send({ reviewed: true });
    expect(own.status).toBe(403);
    const mine = (await securityAudit.log({
      action: 'settings.update', actorId: ids.auditor, organizationId: org, outcome: 'success', flagged: true,
    }))!;
    expect((await request(routes).patch(`/r/${mine}/review`).set(as(ids.auditor)).send({ flagged: false })).status).toBe(403);

    expect((await request(routes).patch(`/r/${id}/review`).set(as(ids.auditor)).send({ reviewed: true, note: 'ok' })).status).toBe(204);
    // The owner cannot clear it either; the auditor can, and the earlier review stays.
    expect((await request(routes).patch(`/r/${id}/review`).set(as(ids.owner)).send({ reviewed: false })).status).toBe(403);
    expect((await request(routes).patch(`/r/${id}/review`).set(as(ids.auditor)).send({ reviewed: false })).status).toBe(204);

    const history = (await db.query(
      'SELECT flagged, reviewed_by, recorded_by FROM helios_audit_reviews WHERE audit_log_id = $1 ORDER BY seq', [id],
    )).rows;
    expect(history).toEqual([
      { flagged: true, reviewed_by: null, recorded_by: null },
      { flagged: true, reviewed_by: ids.auditor, recorded_by: ids.auditor },
      { flagged: true, reviewed_by: null, recorded_by: ids.auditor },
    ]);
    await expect(db.query('UPDATE helios_audit_reviews SET note = $2 WHERE audit_log_id = $1', [id, 'x'])).rejects.toThrow(/append-only/);
    await expect(db.query('DELETE FROM helios_audit_reviews WHERE audit_log_id = $1', [id])).rejects.toThrow(/append-only/);

    const logged = await rows(`action = 'audit_review.update' AND target_id = $2`, [id]);
    expect(logged.map((r: any) => [r.actor_id, r.changes_before.reviewed, r.changes_after.reviewed])).toEqual([
      [ids.auditor, false, true], [ids.auditor, true, false],
    ]);
  });

  it('a review that cannot be recorded in the log changes nothing', async () => {
    const id = (await securityAudit.log({
      action: 'person.update', actorId: ids.member, organizationId: org, outcome: 'success', flagged: true,
    }))!;
    const spy = jest.spyOn(securityAudit, 'logRequired').mockRejectedValueOnce(new Error('audit down'));
    try {
      const res = await request(routes).patch(`/r/${id}/review`).set(as(ids.auditor)).send({ reviewed: true });
      expect(res.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    const history = (await db.query('SELECT reviewed_by FROM helios_audit_reviews WHERE audit_log_id = $1', [id])).rows;
    expect(history).toEqual([{ reviewed_by: null }]);
  });

  it('rows that mention an erased person are redacted when read; stored rows are unchanged', async () => {
    const address = email('gone');
    const about = (await securityAudit.log({
      action: 'person.update', actorId: ids.owner, organizationId: org, outcome: 'success',
      targetType: 'person', targetId: ids.gone, targetIdentifier: address,
      changesBefore: { title: 'a' }, changesAfter: { title: 'b', note: `mailed ${address}` }, requestId: 'req-gone',
    }))!;
    const proxied = (await securityAudit.log({
      action: 'google_api.get.requested', actorId: ids.owner, organizationId: org, outcome: 'success',
      targetType: 'google_api', targetId: `admin/directory/v1/users/${address}`,
      changesAfter: { path: `admin/directory/v1/users/${address}` },
    }))!;
    const reported = (await securityAudit.log({
      action: 'directory_exports.create', actorType: 'provider', actorId: keys.vendor.id, actorEmail: address.toUpperCase(),
      actorIp: '203.0.113.9', organizationId: org, outcome: 'success', context: { reported_name: 'Gone Test' },
    }))!;
    const unrelated = (await securityAudit.log({
      action: 'person.update', actorId: ids.owner, organizationId: org, outcome: 'success',
      targetType: 'person', targetId: ids.member, targetIdentifier: email('member'), changesAfter: { title: 'c' },
    }))!;
    const stored = (await rows('id = ANY($2::uuid[])', [[about, proxied, reported]]));

    await db.query('SELECT helios_suspend_account($1, $2, $3, NULL)', [ids.gone, 'deactivated', 'Left']);
    await db.query('SELECT helios_delete_person($1, $2, $3)', [ids.gone, ids.owner, 'left']);
    await db.query('SELECT helios_erase_person($1, $2)', [ids.gone, ids.owner]);

    const list = await request(routes).get('/r?limit=500').set(as(ids.owner));
    expect(list.status).toBe(200);
    const text = JSON.stringify(list.body).toLowerCase();
    expect(text).not.toContain(address.toLowerCase());
    const byId = (id: string) => list.body.data.find((e: any) => e.id === id);
    expect(byId(about)).toMatchObject({
      target_name: 'Deleted user', changes_before: { _redacted: 'erased person' },
    });
    expect(byId(about).changes_after).toEqual({ _redacted: 'erased person', _audit: { request_id: 'req-gone' } });
    expect(byId(proxied)).toMatchObject({ target_id: '[redacted]', target_name: '[redacted]' });
    expect(byId(reported)).toMatchObject({ actor_email: null, actor_ip: null, actor_name: `Acme IT ${tag}` });
    expect(byId(unrelated)).toMatchObject({ target_name: email('member'), changes_after: { title: 'c' } });

    const csv = await request(routes).get('/r/export').set(as(ids.owner));
    expect(csv.status).toBe(200);
    expect(csv.text.toLowerCase()).not.toContain(address.toLowerCase());

    // The rows themselves, and so the chain, are as written.
    expect(await rows('id = ANY($2::uuid[])', [[about, proxied, reported]])).toEqual(stored);
  });

  it('an erased actor reads "Deleted user", and the list serves core audit items', async () => {
    const id = (await securityAudit.log({
      action: 'person.update', actorId: ids.leaver, organizationId: org, outcome: 'success',
      targetType: 'person', targetId: ids.member, targetIdentifier: email('member'),
      changesBefore: { title: 'a' }, changesAfter: { title: 'b' },
    }))!;
    const before = await request(routes).get(`/r?actor_id=${ids.leaver}`).set(as(ids.owner));
    expect(before.body.data[0]).toMatchObject({ id, actor_name: 'leaver Test', actor_email: email('leaver') });

    await db.query('SELECT helios_suspend_account($1, $2, $3, NULL)', [ids.leaver, 'deactivated', 'Left']);
    await db.query('SELECT helios_delete_person($1, $2, $3)', [ids.leaver, ids.owner, 'left']);
    await db.query('SELECT helios_erase_person($1, $2)', [ids.leaver, ids.owner]);

    const res = await request(routes).get(`/r?actor_id=${ids.leaver}`).set(as(ids.owner));
    expect(res.status).toBe(200);
    const entry = res.body.data.find((e: any) => e.id === id);
    expect(entry).toMatchObject({ actor_type: 'account', actor_name: 'Deleted user', actor_email: null, changed_fields: ['title'] });
    expect(() => auditLog.parse(entry)).not.toThrow();
    for (const e of res.body.data) auditLog.parse(e);
    // The export reads the same names.
    const csv = await request(routes).get(`/r/export?actor_id=${ids.leaver}`).set(as(ids.owner));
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
