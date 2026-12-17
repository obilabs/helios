/**
 * The two Google-side lists whose SQL 7c-4a changed, through the real routers
 * against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 *   GET /api/v1/google-workspace/cached-users/:organizationId
 *   GET /api/v1/organization/relay/rules
 *
 * Both moved to `limit`/`cursor` with `LIMIT n+1 OFFSET m` and an id
 * tie-break. Only the session is stood in for; the guards, handlers and SQL
 * are real, so a parameter the database cannot read shows up here as a 500.
 * Two organizations: a list must never show B's rows to A.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const orgA = randomUUID();
const orgB = randomUUID();
const tag = orgA.slice(0, 8);

const session = (req: any, _res: any, next: any) => {
  req.user = {
    userId: randomUUID(),
    organizationId: req.headers['x-org'] === 'B' ? orgB : orgA,
    role: 'user',
    permissions: ['admin:full'],
  };
  next();
};
jest.unstable_mockModule('../../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));

const { db } = await import('../../database/connection.js');
const { default: gwRoutes } = await import('../../routes/google-workspace.routes.js');
const { default: relayRoutes } = await import('../../routes/relay.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/google-workspace', gwRoutes);
  a.use('/api/v1/organization/relay', session, relayRoutes);
  return a;
}
const get = (path: string, org: 'A' | 'B' = 'A') => request(app()).get(path).set('x-org', org);

run('Google-side lists (real database)', () => {
  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Google lists A ${tag}`], [orgB, `Google lists B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }
    // Three cached users in A, two with the same name (the id breaks the tie), one in B.
    const users: Array<[string, string, string]> = [
      [orgA, 'g-1', 'Pat Lee'],
      [orgA, 'g-2', 'Pat Lee'],
      [orgA, 'g-3', 'Avery Moss'],
      [orgB, 'g-4', 'Blake Other'],
    ];
    for (const [org, googleId, name] of users) {
      await db.query(
        `INSERT INTO gw_synced_users (organization_id, google_id, email, full_name)
         VALUES ($1, $2, $3, $4)`,
        [org, `${googleId}-${tag}`, `${googleId}-${tag}@lists.example`, name],
      );
    }
    // Three rules in A, two created at the same moment, one in B.
    const at = '2026-12-10T10:00:00Z';
    const rules: Array<[string, string, string, string]> = [
      [orgA, 'allow', 'admin.directory.users:GET', at],
      [orgA, 'allow', 'admin.directory.groups:GET', at],
      [orgA, 'deny', 'admin.directory.users:DELETE', '2026-12-09T10:00:00Z'],
      [orgB, 'allow', '*', at],
    ];
    for (const [org, effect, pattern, created] of rules) {
      await db.query(
        `INSERT INTO relay_rules (organization_id, effect, match_pattern, created_at) VALUES ($1, $2, $3, $4)`,
        [org, effect, pattern, created],
      );
    }
  });

  afterAll(async () => {
    for (const org of [orgA, orgB]) {
      await db.query('DELETE FROM gw_synced_users WHERE organization_id = $1', [org]);
      await db.query('DELETE FROM relay_rules WHERE organization_id = $1', [org]);
    }
    await db.close();
  });

  it('cached users page through by name, ties broken by id, inside the organization', async () => {
    const first = await get(`/api/v1/google-workspace/cached-users/${orgA}?limit=2`);
    expect(first.status).toBe(200);
    expect(first.body.data.map((u: any) => u.full_name)).toEqual(['Avery Moss', 'Pat Lee']);
    expect(typeof first.body.next_cursor).toBe('string');

    const second = await get(`/api/v1/google-workspace/cached-users/${orgA}?limit=2&cursor=${first.body.next_cursor}`);
    expect([second.status, second.body.data.map((u: any) => u.full_name), second.body.next_cursor]).toEqual([200, ['Pat Lee'], null]);

    const ids = [...first.body.data, ...second.body.data].map((u: any) => u.id);
    expect(new Set(ids).size).toBe(3);
    const pats = [first.body.data[1].id, second.body.data[0].id];
    expect(pats).toEqual([...pats].sort());

    const all = await get(`/api/v1/google-workspace/cached-users/${orgA}`);
    expect([all.status, all.body.data.length, all.body.next_cursor]).toEqual([200, 3, null]);
    expect(all.body.data.some((u: any) => u.full_name === 'Blake Other')).toBe(false);

    const b = await get(`/api/v1/google-workspace/cached-users/${orgB}`, 'B');
    expect([b.status, b.body.data.map((u: any) => u.full_name)]).toEqual([200, ['Blake Other']]);
  });

  it("another organization's cached users are refused by the path check", async () => {
    const res = await get(`/api/v1/google-workspace/cached-users/${orgB}`);
    expect([res.status, res.body.error.code]).toEqual([403, 'organization_mismatch']);
  });

  it('relay rules page through deny first, newest first, ties broken by id, inside the organization', async () => {
    const first = await get('/api/v1/organization/relay/rules?limit=1');
    expect(first.status).toBe(200);
    expect(first.body.data.map((r: any) => r.effect)).toEqual(['deny']);

    const rest = await get(`/api/v1/organization/relay/rules?limit=2&cursor=${first.body.next_cursor}`);
    expect([rest.status, rest.body.data.length, rest.body.next_cursor]).toEqual([200, 2, null]);
    const allowIds = rest.body.data.map((r: any) => r.id);
    expect(allowIds).toEqual([...allowIds].sort());
    expect(rest.body.data.every((r: any) => r.effect === 'allow')).toBe(true);

    const b = await get('/api/v1/organization/relay/rules', 'B');
    expect([b.status, b.body.data.map((r: any) => r.matchPattern)]).toEqual([200, ['*']]);
  });

  it('a relay rule is created, then deleted, and the delete names it', async () => {
    const made = await request(app()).post('/api/v1/organization/relay/rules').set('x-org', 'A')
      .send({ effect: 'allow', match_pattern: 'admin.directory.orgunits:GET' });
    expect(made.status).toBe(201);
    const gone = await request(app()).delete(`/api/v1/organization/relay/rules/${made.body.data.id}`).set('x-org', 'A');
    expect([gone.status, gone.body]).toEqual([200, { data: { deleted: true, id: made.body.data.id } }]);
  });
});
