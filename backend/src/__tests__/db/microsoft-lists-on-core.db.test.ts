/**
 * The lists whose SQL 7c-4b changed, through the real routers against a real
 * database (CI "Seed Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1
 * and DB_* name that database.
 *
 *   GET /api/v1/microsoft/users
 *   GET /api/v1/microsoft/groups
 *   GET /api/v1/microsoft/licenses
 *   GET /api/v1/microsoft/users/:id/licenses
 *   GET /api/v1/organization/workspaces
 *
 * Each moved to `limit`/`cursor` with `LIMIT n+1 OFFSET m` and an id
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
const { asLicenseSync } = await import('../../lib/platform-licenses.js');
const { default: msRoutes } = await import('../../routes/microsoft.routes.js');
const { default: workspaceRoutes } = await import('../../routes/workspaces.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/microsoft', msRoutes);
  a.use('/api/v1/organization/workspaces', workspaceRoutes);
  return a;
}
const get = (path: string, org: 'A' | 'B' = 'A') => request(app()).get(path).set('x-org', org);

/** Walk a list page by page; returns each page's rows. */
async function walk(path: string, limit: number, org: 'A' | 'B' = 'A'): Promise<any[][]> {
  const pages: any[][] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 10; i++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(`${path}${sep}limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`, org);
    expect(res.status).toBe(200);
    pages.push(res.body.data);
    cursor = res.body.next_cursor;
    if (!cursor) return pages;
  }
  throw new Error('too many pages');
}

/** Rows with the same name come back in id order. */
const tiesById = (rows: any[], name: string, field = 'name'): void => {
  const ids = rows.filter((r) => r[field] === name).map((r) => r.id);
  expect(ids.length).toBe(2);
  expect(ids).toEqual([...ids].sort());
};

let userA = '';

run('Microsoft-side lists and workspaces (real database)', () => {
  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Microsoft lists A ${tag}`], [orgB, `Microsoft lists B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }
    // Three of each in A, two with the same name (the id breaks the tie), one in B.
    const names: Array<[string, string]> = [[orgA, 'Pat Lee'], [orgA, 'Pat Lee'], [orgA, 'Avery Moss'], [orgB, 'Blake Other']];
    let n = 0;
    for (const [org, name] of names) {
      n++;
      const u = await db.query(
        `INSERT INTO ms_synced_users (organization_id, ms_id, display_name, assigned_licenses)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [org, `msu-${n}-${tag}`, name, JSON.stringify([{ sku_id: `sku-1-${tag}` }, { sku_id: `sku-2-${tag}` }, { sku_id: `sku-3-${tag}` }])],
      );
      if (n === 1) userA = u.rows[0].id;
      await db.query(
        `INSERT INTO ms_synced_groups (organization_id, ms_id, display_name) VALUES ($1, $2, $3)`,
        [org, `msg-${n}-${tag}`, name],
      );
      // platform_licenses is filled by sync only: write as the Microsoft sync.
      await asLicenseSync('microsoft_365', () => db.query(
        `INSERT INTO platform_licenses (organization_id, source, external_id, name, last_synced_at)
         VALUES ($1, 'microsoft_365', $2, $3, now())`,
        [org, `sku-${n}-${tag}`, name],
      ));
      await db.query(
        `INSERT INTO workspaces (organization_id, name, platform) VALUES ($1, $2, 'manual')`,
        [org, name],
      );
    }
    // An inactive workspace is not listed.
    await db.query(`INSERT INTO workspaces (organization_id, name, platform, is_active) VALUES ($1, 'Archived', 'manual', false)`, [orgA]);
  });

  afterAll(async () => {
    for (const org of [orgA, orgB]) {
      for (const table of ['ms_synced_users', 'ms_synced_groups', 'workspaces']) {
        await db.query(`DELETE FROM ${table} WHERE organization_id = $1`, [org]);
      }
      await asLicenseSync('microsoft_365', () => db.query('DELETE FROM platform_licenses WHERE organization_id = $1', [org]));
    }
    await db.close();
  });

  it.each<[string, string, string]>([
    ['users', '/api/v1/microsoft/users', 'display_name'],
    ['groups', '/api/v1/microsoft/groups', 'display_name'],
    ['licences', '/api/v1/microsoft/licenses', 'name'],
    ['workspaces', '/api/v1/organization/workspaces', 'name'],
  ])('%s page through by name, ties broken by id, inside the organization', async (_what, path, field) => {
    const pages = await walk(path, 2);
    expect(pages.map((p) => p.map((r: any) => r[field]))).toEqual([['Avery Moss', 'Pat Lee'], ['Pat Lee']]);
    const rows = pages.flat();
    expect(new Set(rows.map((r: any) => r.id)).size).toBe(3);
    tiesById(rows, 'Pat Lee', field);

    const all = await get(path);
    expect([all.status, all.body.data.length, all.body.next_cursor]).toEqual([200, 3, null]);

    const b = await get(path, 'B');
    expect([b.status, b.body.data.map((r: any) => r[field])]).toEqual([200, ['Blake Other']]);
  });

  it("a user's licences page through, and only this organization's licences are named", async () => {
    // The user holds sku-1..3; sku-4 belongs to B, so A sees three, by name then id.
    const pages = await walk(`/api/v1/microsoft/users/${userA}/licenses`, 2);
    expect(pages.map((p) => p.map((r: any) => r.name))).toEqual([['Avery Moss', 'Pat Lee'], ['Pat Lee']]);
    expect(pages.flat().map((r: any) => r.external_id).sort()).toEqual([`sku-1-${tag}`, `sku-2-${tag}`, `sku-3-${tag}`]);

    const other = await get(`/api/v1/microsoft/users/${userA}/licenses`, 'B');
    expect([other.status, other.body.error.code]).toEqual([404, 'not_found']);
  });
});
