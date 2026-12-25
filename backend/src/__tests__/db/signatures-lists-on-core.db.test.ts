/**
 * The signature lists whose SQL 7c-5a changed, through the real routers
 * against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 *   GET /api/v1/signatures/templates                       (in the route)
 *   GET /api/v1/signatures/assignments                     (in the route)
 *   GET /api/v1/signatures/v2/assignments                  (signature-assignment.service getAssignments)
 *   GET /api/v1/signatures/v2/assignments/effective/all    (getAllEffectiveSignatures)
 *   GET /api/v1/signatures/sync/users                      (signature-sync.service getUserSyncStatuses)
 *   GET /api/v1/signatures/campaigns                       (signature-campaign.service getCampaigns)
 *   GET /api/v1/signatures/campaigns/:id/assignments       (getCampaignAssignments)
 *
 * Each moved to `limit`/`cursor` with `LIMIT n+1 OFFSET m` and an id
 * tie-break. Only the session is stood in for; the guards, handlers, services
 * and SQL are real, so a parameter the database cannot read shows up here as a
 * 500. Two organizations: a list must never show B's rows to A.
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
const { default: signaturesRoutes } = await import('../../routes/signatures.routes.js');
const { default: assignmentRoutes } = await import('../../routes/signature-assignments.routes.js');
const { default: syncRoutes } = await import('../../routes/signature-sync.routes.js');
const { default: campaignRoutes } = await import('../../routes/signature-campaigns.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1', session);
  a.use('/api/v1/signatures/v2/assignments', assignmentRoutes);
  a.use('/api/v1/signatures/sync', syncRoutes);
  a.use('/api/v1/signatures/campaigns', campaignRoutes);
  a.use('/api/v1/signatures', signaturesRoutes);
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

/** Three rows in two pages of two, no row twice, the two tied rows in id order. */
function pagedWithTieById(pages: any[][], tied: string[], id = (r: any) => r.id): void {
  expect(pages.map((p) => p.length)).toEqual([2, 1]);
  const ids = pages.flat().map(id);
  expect(new Set(ids).size).toBe(3);
  const tiedInOrder = ids.filter((x) => tied.includes(x));
  expect(tiedInOrder).toEqual([...tied].sort());
}

const SAME_TIME = '2026-11-01T09:00:00Z';
const ids: Record<string, string[]> = { templates: [], legacy: [], rules: [], people: [], campaigns: [], campaignAssignments: [] };
let campaignA = '';
let templateB = '';

run('signature lists (real database)', () => {
  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Signature lists A ${tag}`], [orgB, `Signature lists B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }
    // Templates: A has three listed (two made at the same moment) and one archived; B has one.
    for (const [org, name, status, createdAt] of [
      [orgA, `Tied one ${tag}`, 'active', SAME_TIME], [orgA, `Tied two ${tag}`, 'active', SAME_TIME],
      [orgA, `Older ${tag}`, 'active', '2026-10-01T09:00:00Z'], [orgA, `Archived ${tag}`, 'archived', '2026-12-01T09:00:00Z'],
      [orgB, `Other ${tag}`, 'active', SAME_TIME],
    ]) {
      const t = await db.query(
        `INSERT INTO signature_templates (organization_id, name, html_content, status, is_active, created_at)
         VALUES ($1, $2, '<p>{{first_name}}</p>', $3, $4, $5) RETURNING id`,
        [org, name, status, status === 'active', createdAt],
      );
      if (org === orgA && status === 'active') ids.templates.push(t.rows[0].id);
      if (org === orgB) templateB = t.rows[0].id;
    }
    const templateA = ids.templates[0];

    // First template assignments and assignment rules: three in A at one priority and moment, one in B.
    // (One organization-wide rule per template; the other two rules name units.)
    const kinds: Array<[string, string, string | null]> = [
      [orgA, 'organization', null], [orgA, 'ou', '/unit-a'], [orgA, 'ou', '/unit-b'], [orgB, 'organization', null],
    ];
    for (const [org, kind, unit] of kinds) {
      const template = org === orgA ? templateA : templateB;
      const legacy = await db.query(
        `INSERT INTO template_assignments (organization_id, template_id, target_type, priority, created_at)
         VALUES ($1, $2, 'organization', 5, $3) RETURNING id`,
        [org, template, SAME_TIME],
      );
      const rule = await db.query(
        `INSERT INTO signature_assignments (organization_id, template_id, assignment_type, target_value, priority, created_at)
         VALUES ($1, $2, $3, $4, 100, $5) RETURNING id`,
        [org, template, kind, unit, SAME_TIME],
      );
      if (org === orgA) {
        ids.legacy.push(legacy.rows[0].id);
        ids.rules.push(rule.rows[0].id);
      }
    }

    // People: two with the same name in A, one other, one in B.
    for (const [org, first, last] of [[orgA, 'Pat', 'Lee'], [orgA, 'Pat', 'Lee'], [orgA, 'Avery', 'Moss'], [orgB, 'Blake', 'Other']]) {
      const id = randomUUID();
      await db.query(
        `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
         VALUES ($1, $2, 'staff', $3, $4, $5)`,
        [id, org, first, last, `${first}.${id.slice(0, 8)}@${tag}.example.com`.toLowerCase()],
      );
      if (org === orgA) ids.people.push(id);
    }

    // Campaigns: three in A starting at the same moment (made at the same moment), one in B.
    for (const org of [orgA, orgA, orgA, orgB]) {
      const c = await db.query(
        `INSERT INTO signature_campaigns (organization_id, name, template_id, start_date, end_date, created_at)
         VALUES ($1, $2, $3, $4, '2027-01-01T00:00:00Z', $4) RETURNING id`,
        [org, `Campaign ${tag}`, org === orgA ? templateA : templateB, SAME_TIME],
      );
      if (org === orgA) ids.campaigns.push(c.rows[0].id);
    }
    campaignA = ids.campaigns[0];
    for (let i = 0; i < 3; i++) {
      const ca = await db.query(
        `INSERT INTO campaign_assignments (campaign_id, assignment_type, target_value, created_at)
         VALUES ($1, 'ou', $2, $3) RETURNING id`,
        [campaignA, `/unit-${i}`, SAME_TIME],
      );
      ids.campaignAssignments.push(ca.rows[0].id);
    }
  });

  afterAll(async () => {
    for (const org of [orgA, orgB]) {
      await db.query('DELETE FROM campaign_assignments WHERE campaign_id IN (SELECT id FROM signature_campaigns WHERE organization_id = $1)', [org]);
      for (const table of ['signature_campaigns', 'signature_assignments', 'template_assignments', 'people', 'signature_templates']) {
        await db.query(`DELETE FROM ${table} WHERE organization_id = $1`, [org]);
      }
    }
    await db.close();
  });

  it('templates: default first, newest, ties by id; archived left out; inside the organization', async () => {
    const pages = await walk('/api/v1/signatures/templates', 2);
    pagedWithTieById(pages, ids.templates.slice(0, 2));
    expect(pages.flat().map((r: any) => r.name)).not.toContain(`Archived ${tag}`);
    expect(pages[1][0].name).toBe(`Older ${tag}`);

    const archived = await get('/api/v1/signatures/templates?status=archived');
    expect(archived.body.data.map((r: any) => r.name)).toEqual([`Archived ${tag}`]);
    const b = await get('/api/v1/signatures/templates', 'B');
    expect([b.status, b.body.data.map((r: any) => r.name), b.body.next_cursor]).toEqual([200, [`Other ${tag}`], null]);
  });

  it('first template assignments: by priority, newest, ties by id; inside the organization', async () => {
    const pages = await walk('/api/v1/signatures/assignments', 2);
    pagedWithTieById(pages, ids.legacy);
    expect(pages.flat()[0]).toMatchObject({ target_display: 'Everyone' });
    const b = await get('/api/v1/signatures/assignments', 'B');
    expect(b.body.data).toHaveLength(1);
  });

  it('assignment rules: by priority, newest, ties by id, with and without details; inside the organization', async () => {
    pagedWithTieById(await walk('/api/v1/signatures/v2/assignments', 2), ids.rules);
    const detailed = await walk(`/api/v1/signatures/v2/assignments?include_details=true&template_id=${ids.templates[0]}`, 2);
    pagedWithTieById(detailed, ids.rules);
    expect(detailed.flat().map((r: any) => r.target_name).sort()).toEqual(['/unit-a', '/unit-b', 'All Users']);
    const b = await get('/api/v1/signatures/v2/assignments', 'B');
    expect(b.body.data).toHaveLength(1);
  });

  it('every effective signature: one per person, by person id; inside the organization', async () => {
    const pages = await walk('/api/v1/signatures/v2/assignments/effective/all', 2);
    const people = pages.flat().map((r: any) => r.person_id);
    expect(people).toEqual([...ids.people].sort());
    const b = await get('/api/v1/signatures/v2/assignments/effective/all', 'B');
    expect(b.body.data).toHaveLength(1);
    expect(ids.people).not.toContain(b.body.data[0].person_id);
  });

  it('people and their sync status: by last name, first name, ties by id; filters still apply', async () => {
    const pages = await walk('/api/v1/signatures/sync/users', 2);
    expect(pages.map((p) => p.map((r: any) => r.last_name))).toEqual([['Lee', 'Lee'], ['Moss']]);
    expect(pages[0].map((r: any) => r.id)).toEqual(ids.people.slice(0, 2).sort());
    expect(pages.flat().every((r: any) => r.sync_status === 'pending')).toBe(true);
    const search = await get('/api/v1/signatures/sync/users?search=avery');
    expect(search.body.data.map((r: any) => r.first_name)).toEqual(['Avery']);
    const failed = await get('/api/v1/signatures/sync/users?status=failed');
    expect(failed.body).toEqual({ data: [], next_cursor: null });
    const b = await get('/api/v1/signatures/sync/users', 'B');
    expect(b.body.data.map((r: any) => r.last_name)).toEqual(['Other']);
  });

  it('campaigns: newest start, ties by id, with details; inside the organization', async () => {
    pagedWithTieById(await walk('/api/v1/signatures/campaigns', 2), ids.campaigns);
    const detailed = await walk('/api/v1/signatures/campaigns?include_details=true', 2);
    pagedWithTieById(detailed, ids.campaigns);
    const withAssignments = detailed.flat().find((r: any) => r.id === campaignA);
    expect(withAssignments).toMatchObject({ assignment_count: 3 });
    const b = await get('/api/v1/signatures/campaigns', 'B');
    expect(b.body.data).toHaveLength(1);
  });

  it("a campaign's assignments: oldest first, ties by id", async () => {
    pagedWithTieById(await walk(`/api/v1/signatures/campaigns/${campaignA}/assignments`, 2), ids.campaignAssignments);
    const other = await get(`/api/v1/signatures/campaigns/${campaignA}/assignments`, 'B');
    expect([other.status, other.body.error.code]).toEqual([404, 'not_found']);
  });
});
