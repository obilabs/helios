/**
 * The lists 7c-3b moved to `limit`/`cursor`, through the real routers and the
 * real people service, against a real database (CI "Seed Schema Contract"
 * job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Each of these now sends `LIMIT n+1 OFFSET m` with a tie-breaker, and the
 * directory list no longer counts: the directory, its search, new joiners,
 * people by skill, my groups and a person's direct reports. Only the session
 * is stood in for; the handlers and SQL are real, so a parameter or an ORDER
 * BY the database cannot read shows up here as a 500, not in a mocked table.
 *
 * Two organizations: the session's (A) and another (B), so no list shows B's
 * rows to A. Three people in A share one name, so paging must use the id to
 * neither repeat nor skip anyone.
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
const viewer = randomUUID();
const boss = randomUUID();
const twins = [randomUUID(), randomUUID(), randomUUID()];
const newcomer = randomUUID();
const outsider = randomUUID();

/** The session: x-org picks the organization; the viewer is an employee with every permission. */
const session = (req: any, _res: any, next: any) => {
  req.user = {
    userId: viewer,
    email: `viewer-${tag}@lists.example`,
    organizationId: req.headers['x-org'] === 'B' ? orgB : orgA,
    role: 'admin',
    permissions: ['admin:full'],
    isEmployee: true,
  };
  next();
};
jest.unstable_mockModule('../../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session, requireEmployee: (_q: any, _s: any, n: any) => n() }));

const { db } = await import('../../database/connection.js');
const { default: meRoutes } = await import('../../routes/me.routes.js');
const { default: peopleRoutes } = await import('../../routes/people.routes.js');
const { default: orgChartRoutes } = await import('../../routes/org-chart.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', orgChartRoutes);
  a.use('/api/v1/me', meRoutes);
  a.use('/api/v1/people', peopleRoutes);
  return a;
}
const get = (path: string, org: 'A' | 'B' = 'A') => request(app()).get(path).set('x-org', org);

/** Every row of a list, following next_cursor, `limit` at a time. */
async function all(path: string, limit: number, org: 'A' | 'B' = 'A'): Promise<any[]> {
  const rows: any[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(`${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, org);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['data', 'next_cursor']);
    expect(res.body.data.length).toBeLessThanOrEqual(limit);
    rows.push(...res.body.data);
    cursor = res.body.next_cursor;
    if (!cursor) return rows;
  }
  throw new Error('too many pages');
}

run('Me, people and org chart lists (real database)', () => {
  const email = (name: string) => `${name}-${tag}@lists.example`;

  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Lists A ${tag}`], [orgB, `Lists B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }
    const person = (id: string, org: string, first: string, last: string, opts: { reportsTo?: string; started?: string } = {}) =>
      db.query(
        `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email, reports_to_id, start_date)
         VALUES ($1, $2, 'staff', $3, $4, $5, $6, $7)`,
        [id, org, first, last, email(`${first}-${id.slice(0, 4)}`.toLowerCase()), opts.reportsTo ?? null, opts.started ?? '2020-01-01'],
      );
    await person(boss, orgA, 'Bea', 'Boss');
    await person(viewer, orgA, 'Vic', 'Viewer', { reportsTo: boss });
    // Three people with one name, all reporting to Bea: the id breaks the tie.
    for (const id of twins) await person(id, orgA, 'Ann', 'Same', { reportsTo: boss });
    await person(newcomer, orgA, 'Neo', 'New', { started: new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10) });
    // Same name and skill in the other organization: never shown to A.
    await person(outsider, orgB, 'Ann', 'Same');

    for (const [id, level] of [[twins[0], 'expert'], [twins[1], 'beginner'], [twins[2], 'expert'], [outsider, 'expert']] as const) {
      await db.query('INSERT INTO user_expertise_topics (user_id, topic, skill_level) VALUES ($1, $2, $3)', [id, `postgres-${tag}`, level]);
    }
    // A second matching topic: the person is still listed once, at their best level.
    await db.query('INSERT INTO user_expertise_topics (user_id, topic, skill_level) VALUES ($1, $2, $3)', [twins[1], `postgres-${tag}-tuning`, 'advanced']);

    // The viewer is in three groups of A, two with the same name; one group in B.
    const group = async (org: string, name: string) =>
      (await db.query('INSERT INTO groups (organization_id, name) VALUES ($1, $2) RETURNING id', [org, name])).rows[0].id as string;
    const groupsA = [await group(orgA, 'Alpha'), await group(orgA, 'Alpha'), await group(orgA, 'Beta')];
    for (const g of groupsA) await db.query('INSERT INTO group_members (group_id, person_id) VALUES ($1, $2)', [g, viewer]);
    const groupB = await group(orgB, 'Alpha');
    await db.query('INSERT INTO group_members (group_id, person_id) VALUES ($1, $2)', [groupB, outsider]);
  });

  afterAll(async () => {
    for (const org of [orgA, orgB]) {
      await db.query('DELETE FROM group_members WHERE group_id IN (SELECT id FROM groups WHERE organization_id = $1)', [org]);
      await db.query('DELETE FROM groups WHERE organization_id = $1', [org]);
      await db.query('DELETE FROM user_expertise_topics WHERE user_id IN (SELECT id FROM people WHERE organization_id = $1)', [org]);
    }
    // The organizations and people stay, as in the other database tests
    // (every name is unique per run).
    await db.close();
  });

  it('directory: every person once, page by page, by name then id; none of B', async () => {
    const rows = await all('/api/v1/people', 2);
    const ids = rows.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual([boss, viewer, ...twins, newcomer].sort());
    const annIds = rows.filter((r) => r.firstName === 'Ann').map((r) => r.id);
    expect(annIds).toEqual([...twins].sort());
    expect(ids).not.toContain(outsider);
    // Sorted another way, still complete.
    for (const sortBy of ['department', 'startDate']) {
      for (const sortOrder of ['asc', 'desc']) {
        const sorted = await all(`/api/v1/people?sortBy=${sortBy}&sortOrder=${sortOrder}`, 2);
        expect(sorted.map((r) => r.id).sort()).toEqual([boss, viewer, ...twins, newcomer].sort());
      }
    }
  });

  it('directory filters and the media filter run', async () => {
    expect((await all('/api/v1/people?search=same', 1)).map((r) => r.id).sort()).toEqual([...twins].sort());
    expect(await all('/api/v1/people?hasMedia=true', 5)).toEqual([]);
    expect((await all('/api/v1/people?newJoinersOnly=true', 5)).map((r) => r.id)).toEqual([newcomer]);
  });

  it('search: every match once across pages; none of B', async () => {
    const rows = await all('/api/v1/people/search?q=same', 1);
    expect(rows.map((r) => r.id)).toEqual([...twins].sort());
    expect((await all(`/api/v1/people/search?q=postgres-${tag}&fields=skills`, 2)).map((r) => r.id).sort()).toEqual([...twins].sort());
  });

  it('new joiners: the newcomer only', async () => {
    expect((await all('/api/v1/people/new', 1)).map((r) => r.id)).toEqual([newcomer]);
  });

  it('by skill: experts first, each person once at their best level; none of B', async () => {
    const rows = await all(`/api/v1/people/by-skill/postgres-${tag}`, 1);
    expect(rows.map((r) => r.id)).toEqual([...[twins[0], twins[2]].sort(), twins[1]]);
  });

  it('my groups: each once, by name then id; none of B', async () => {
    const rows = await all('/api/v1/me/groups', 1);
    expect(rows.map((r) => r.name)).toEqual(['Alpha', 'Alpha', 'Beta']);
    expect(new Set(rows.map((r) => r.id)).size).toBe(3);
    expect(rows[0].id < rows[1].id).toBe(true);
    expect(rows.every((r) => r.memberCount === 1)).toBe(true);
    // The same session in B is in no group there.
    expect(await all('/api/v1/me/groups', 5, 'B')).toEqual([]);
  });

  it('direct reports: each once, by name then id, with their own counts; none of B', async () => {
    const rows = await all(`/api/v1/organization/users/${boss}/direct-reports`, 2);
    expect(rows.map((r) => r.userId)).toEqual([...twins].sort().concat(viewer));
    expect(rows.every((r) => r.directReportsCount === 0)).toBe(true);
    expect(await all(`/api/v1/organization/users/${boss}/direct-reports`, 5, 'B')).toEqual([]);
  });

  it('the org chart reads the same organization only', async () => {
    const res = await get('/api/v1/organization/org-chart');
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(outsider);
    expect(res.body.data.stats.totalUsers).toBeGreaterThanOrEqual(6);
  });

  it('a bad limit or cursor is 400 before the database is asked', async () => {
    for (const path of ['/api/v1/people?limit=0', '/api/v1/people/search?q=same&limit=501', '/api/v1/me/groups?cursor=zz',
      `/api/v1/organization/users/${boss}/direct-reports?limit=abc`, '/api/v1/people/new?limit=-1', `/api/v1/people/by-skill/postgres?cursor=zz`]) {
      const res = await get(path);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_request');
    }
  });
});
