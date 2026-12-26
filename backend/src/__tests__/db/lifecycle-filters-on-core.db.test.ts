/**
 * Lifecycle status filters and by-id reads through the real router, against a
 * real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Only the session is stood in for; the guards, handlers, services and SQL
 * are real, so a filter the database cannot read shows up here (a single
 * task status once reached `= ANY($n)` as a plain string and answered 500).
 *
 * Two organizations: the session's (A) and another (B), each with a scheduled
 * action and its log, so a by-id read of B's action from A must find nothing.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const orgA = randomUUID();
const orgB = randomUUID();
const person = randomUUID();
const tag = orgA.slice(0, 8);

/** x-org picks the organization of the session; the person and permissions are fixed. */
jest.unstable_mockModule('../../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = {
      userId: person,
      organizationId: req.headers['x-org'] === 'B' ? orgB : orgA,
      role: 'user',
      permissions: ['admin:full'],
    };
    next();
  },
}));

const { db } = await import('../../database/connection.js');
const { default: lifecycleRoutes } = await import('../../routes/lifecycle.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/lifecycle', lifecycleRoutes);
  return a;
}
const L = '/api/v1/lifecycle';
const get = (path: string, org: 'A' | 'B' = 'A') => request(app()).get(`${L}${path}`).set('x-org', org);

run('Lifecycle filters and by-id reads (real database)', () => {
  const actionB = randomUUID();
  const actionA = randomUUID();

  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Filters A ${tag}`], [orgB, `Filters B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', 'Pat', 'Test', $3)`,
      [person, orgA, `pat-${tag}@filters.example`],
    );
    for (const [status, title] of [['pending', 'Pending task'], ['completed', 'Done task'], ['in_progress', 'Busy task']]) {
      await db.query(
        `INSERT INTO lifecycle_tasks (organization_id, title, assignee_type, assignee_id, status)
         VALUES ($1, $2, 'user', $3, $4)`,
        [orgA, `${title} ${tag}`, person, status],
      );
    }
    for (const status of ['pending', 'approved', 'completed']) {
      await db.query(
        `INSERT INTO user_requests (organization_id, request_type, email, first_name, last_name, status)
         VALUES ($1, 'onboard', $2, 'New', $3, $4)`,
        [orgA, `${status}-${tag}@filters.example`, status, status],
      );
    }
    for (const [id, org] of [[actionA, orgA], [actionB, orgB]]) {
      await db.query(
        `INSERT INTO scheduled_user_actions (id, organization_id, action_type, scheduled_for, target_email)
         VALUES ($1, $2, 'offboard', NOW() + interval '7 days', $3)`,
        [id, org, `target-${tag}@filters.example`],
      );
      await db.query(
        `INSERT INTO user_lifecycle_logs (organization_id, action_id, action_step, status)
         VALUES ($1, $2, 'suspend_account', 'success')`,
        [org, id],
      );
    }
  });

  afterAll(async () => {
    for (const org of [orgA, orgB]) {
      await db.query('DELETE FROM user_lifecycle_logs WHERE organization_id = $1', [org]);
      await db.query('DELETE FROM scheduled_user_actions WHERE organization_id = $1', [org]);
      await db.query('DELETE FROM lifecycle_tasks WHERE organization_id = $1', [org]);
      await db.query('DELETE FROM user_requests WHERE organization_id = $1', [org]);
    }
    // The organizations and the person stay, as in the other database tests
    // (core made roles for each organization; every name is unique per run).
    await db.close();
  });

  const titles = (body: any) => (Array.isArray(body.data) ? body.data : [JSON.stringify(body)]).map((t: any) => (typeof t === 'string' ? t : t.title.replace(` ${tag}`, ''))).sort();

  it('my tasks take one status, several, or none (pending and in progress)', async () => {
    const one = await get('/tasks/my?status=completed');
    expect([one.status, titles(one.body)]).toEqual([200, ['Done task']]);
    const two = await get('/tasks/my?status=pending,completed');
    expect([two.status, titles(two.body)]).toEqual([200, ['Done task', 'Pending task']]);
    const none = await get('/tasks/my');
    expect([none.status, titles(none.body)]).toEqual([200, ['Busy task', 'Pending task']]);
    const bad = await get('/tasks/my?status=finished');
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'invalid_status']);
  });

  it('the request list takes one status or several', async () => {
    const statuses = (body: any) => body.data.map((r: any) => r.status).sort();
    const one = await get('/requests?status=pending');
    expect([one.status, statuses(one.body)]).toEqual([200, ['pending']]);
    const active = await get('/requests?status=approved,in_progress');
    expect([active.status, statuses(active.body)]).toEqual([200, ['approved']]);
    const repeated = await get('/requests?status=completed&status=pending');
    expect([repeated.status, statuses(repeated.body)]).toEqual([200, ['completed', 'pending']]);
    const bad = await get('/requests?status=approved,bogus');
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'invalid_status']);
  });

  it('a scheduled action, its logs and its summary are read only within the session organization', async () => {
    expect((await get(`/scheduled-actions/${actionB}`)).status).toBe(404);
    expect((await get(`/actions/${actionB}/summary`)).status).toBe(404);
    const logs = await get(`/logs?action_id=${actionB}`);
    expect([logs.status, logs.body.data]).toEqual([200, []]);

    expect((await get(`/scheduled-actions/${actionB}`, 'B')).body.data.id).toBe(actionB);
    expect((await get(`/actions/${actionB}/summary`, 'B')).body.data.action_id).toBe(actionB);
    expect((await get(`/logs?action_id=${actionB}`, 'B')).body.data).toHaveLength(1);
    expect((await get(`/actions/${actionA}/summary`)).body.data.total_steps).toBe(1);
  });
});
