/**
 * The list SQL 7c-6 changed, through the real routers against a real
 * database (CI "Seed Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1
 * and DB_* name that database.
 *
 *   GET /api/v1/automation/conditions             paged in the query, by display name, ties by id
 *   GET /api/v1/automation/conditions/:id/usage   paged in the query, by name, ties by id
 *   GET /api/v1/automation/rules                  paged in the query, by priority then name, ties by id
 *   GET /api/v1/bulk/history                      paged in the query, newest first, ties by id
 *   GET /api/v1/bulk/templates                    paged in the query, newest first, ties by id
 *   GET /api/v1/group-scenarios                   built-ins, then custom ones by name, ties by id
 *
 * Only the session, the feature flag, the job queue and the Google services
 * are stood in for; the guards, handlers, services and SQL are real. Two
 * organizations: a list must never show B's rows to A.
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
jest.unstable_mockModule('../../middleware/auth.js', () => ({
  authenticateToken: session, requireAuth: session, optionalAuth: session,
  userFromSessionHeaders: async (): Promise<null> => null, currentSessionToken: async (): Promise<null> => null,
  isAdminRole: () => false, requireEmployee: session,
}));
jest.unstable_mockModule('../../services/feature-flags.service.js', () => ({ featureFlagsService: { isEnabled: async () => true } }));
jest.unstable_mockModule('../../services/queue.service.js', () => ({ queueService: { addBulkOperation: async (): Promise<void> => undefined } }));
jest.unstable_mockModule('../../services/google-workspace.service.js', () => ({ googleWorkspaceService: {} }));
jest.unstable_mockModule('../../services/google-workspace-batch.service.js', () => ({ googleWorkspaceBatchService: {} }));

const { db } = await import('../../database/connection.js');
const { default: automationRoutes } = await import('../../routes/automation.routes.js');
const { default: bulkRoutes } = await import('../../routes/bulk-operations.routes.js');
const { default: scenarioRoutes } = await import('../../routes/group-scenarios.routes.js');
const { BUILTIN_GROUP_SCENARIOS } = await import('../../config/group-scenarios.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1', session);
  a.use('/api/v1/automation', automationRoutes);
  a.use('/api/v1/bulk', bulkRoutes);
  a.use('/api/v1/group-scenarios', scenarioRoutes);
  return a;
}
const get = (path: string, org: 'A' | 'B' = 'A') => request(app()).get(path).set('x-org', org);

/** Walk a list page by page; returns each page's rows. */
async function walk(path: string, limit: number, org: 'A' | 'B' = 'A'): Promise<any[][]> {
  const pages: any[][] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 40; i++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(`${path}${sep}limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`, org);
    expect(res.status).toBe(200);
    // A list reply: at most `limit` rows and a next_cursor (null on the last page).
    expect(res.body).toHaveProperty('next_cursor');
    expect(res.body.data.length).toBeLessThanOrEqual(limit);
    pages.push(res.body.data);
    cursor = res.body.next_cursor;
    if (!cursor) return pages;
  }
  throw new Error('too many pages');
}

const SAME_TIME = '2026-11-01T09:00:00Z';
const ids: Record<string, string[]> = { conditions: [], rules: [], operations: [], templates: [], scenarios: [] };
let lastCondition = '';
let topRule = '';
let olderOperation = '';
let olderTemplate = '';
let usedCondition = '';

run('automation, bulk and group scenario lists (real database)', () => {
  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Automation A ${tag}`], [orgB, `Automation B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }

    // Named conditions: three with the same display name, one later in the alphabet; one in B.
    for (const [org, name, display] of [
      [orgA, 'tied_a', 'Tied'], [orgA, 'tied_b', 'Tied'], [orgA, 'tied_c', 'Tied'], [orgA, 'zulu', 'Zulu'], [orgB, 'other', 'Other'],
    ]) {
      const r = await db.query(
        `INSERT INTO named_conditions (organization_id, name, display_name, conditions) VALUES ($1, $2, $3, '{"all":[]}') RETURNING id`,
        [org, `${name}_${tag}`, display]);
      if (org === orgA && display === 'Tied') ids.conditions.push(r.rows[0].id);
      if (display === 'Zulu') lastCondition = r.rows[0].id;
    }
    usedCondition = ids.conditions[0];

    // Rules: one of priority 9; three of priority 1 with the same name, all referring to a condition; one in B.
    for (const [org, name, priority] of [
      [orgA, 'Top', 9], [orgA, 'Tied', 1], [orgA, 'Tied', 1], [orgA, 'Tied', 1], [orgB, 'Other', 1],
    ] as const) {
      const r = await db.query(
        `INSERT INTO automation_rules (organization_id, name, rule_type, conditions, priority, references_conditions)
         VALUES ($1, $2, 'dynamic_group', '{"all":[]}', $3, $4) RETURNING id`,
        [org, name, priority, org === orgA && name === 'Tied' ? [usedCondition] : []]);
      if (org === orgA && name === 'Tied') ids.rules.push(r.rows[0].id);
      if (name === 'Top') topRule = r.rows[0].id;
    }

    // Bulk operations and templates: three made at the same moment, one older; one in B.
    for (const [org, createdAt] of [[orgA, SAME_TIME], [orgA, SAME_TIME], [orgA, SAME_TIME], [orgA, '2026-10-01T09:00:00Z'], [orgB, SAME_TIME]]) {
      const op = await db.query(
        `INSERT INTO bulk_operations (organization_id, operation_type, status, total_items, created_at)
         VALUES ($1, 'user_update', 'completed', 1, $2) RETURNING id`, [org, createdAt]);
      const tpl = await db.query(
        `INSERT INTO bulk_operation_templates (organization_id, name, operation_type, template_data, created_at)
         VALUES ($1, $2, 'user_update', '[]', $3) RETURNING id`, [org, `Template ${tag} ${randomUUID().slice(0, 8)}`, createdAt]);
      if (org === orgA && createdAt === SAME_TIME) {
        ids.operations.push(op.rows[0].id);
        ids.templates.push(tpl.rows[0].id);
      }
      if (org === orgA && createdAt !== SAME_TIME) {
        olderOperation = op.rows[0].id;
        olderTemplate = tpl.rows[0].id;
      }
    }

    // Custom group scenarios: three with the same name, written in descending id order so
    // the order they were written in is not the id order; one in B.
    const scenarioIds = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
    for (const [org, key, id] of [[orgA, 'tied-one', scenarioIds[0]], [orgA, 'tied-two', scenarioIds[1]], [orgA, 'tied-three', scenarioIds[2]],
      [orgB, 'other-one', randomUUID()]]) {
      await db.query(
        `INSERT INTO group_scenarios (id, organization_id, scenario_key, name) VALUES ($1, $2, $3, 'Same name')`, [id, org, `${key}-${tag}`]);
      if (org === orgA) ids.scenarios.push(id);
    }
  });

  afterAll(async () => {
    for (const org of [orgA, orgB]) {
      for (const table of ['automation_rules', 'named_conditions', 'bulk_operations', 'bulk_operation_templates', 'group_scenarios']) {
        await db.query(`DELETE FROM ${table} WHERE organization_id = $1`, [org]);
      }
    }
    await db.close();
  });

  it('named conditions: by display name, ties by id, in pages; inside the organization', async () => {
    const pages = await walk('/api/v1/automation/conditions', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2]);
    expect(pages.flat().map((c: any) => c.id)).toEqual([...[...ids.conditions].sort(), lastCondition]);
    expect((await get('/api/v1/automation/conditions', 'B')).body.data.map((c: any) => c.displayName)).toEqual(['Other']);
  });

  it('a condition\'s rules: by name, ties by id, in pages', async () => {
    const pages = await walk(`/api/v1/automation/conditions/${usedCondition}/usage`, 2);
    expect(pages.map((p) => p.length)).toEqual([2, 1]);
    expect(pages.flat().map((r: any) => r.id)).toEqual([...ids.rules].sort());
    expect((await get(`/api/v1/automation/conditions/${usedCondition}/usage`, 'B')).body).toEqual({ data: [], next_cursor: null });
  });

  it('rules: highest priority first, then name, ties by id, in pages; filters apply; inside the organization', async () => {
    const pages = await walk('/api/v1/automation/rules', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2]);
    expect(pages.flat().map((r: any) => r.id)).toEqual([topRule, ...[...ids.rules].sort()]);
    const enabled = await walk('/api/v1/automation/rules?ruleType=dynamic_group&isEnabled=true', 3);
    expect(enabled.flat()).toHaveLength(4);
    expect((await get('/api/v1/automation/rules?isEnabled=false')).body).toEqual({ data: [], next_cursor: null });
    expect((await get('/api/v1/automation/rules', 'B')).body.data.map((r: any) => r.name)).toEqual(['Other']);
  });

  it('bulk history: newest first, ties by id, in pages; inside the organization', async () => {
    const pages = await walk('/api/v1/bulk/history', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2]);
    expect(pages.flat().map((o: any) => o.id)).toEqual([...[...ids.operations].sort(), olderOperation]);
    expect((await get('/api/v1/bulk/history', 'B')).body.data).toHaveLength(1);
  });

  it('bulk templates: newest first, ties by id, in pages; inside the organization', async () => {
    const pages = await walk('/api/v1/bulk/templates', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2]);
    expect(pages.flat().map((t: any) => t.id)).toEqual([...[...ids.templates].sort(), olderTemplate]);
    expect((await get('/api/v1/bulk/templates', 'B')).body.data).toHaveLength(1);
  });

  it('group scenarios: the built-ins, then custom ones by name with ties by id, in pages; inside the organization', async () => {
    const pages = await walk('/api/v1/group-scenarios', 2);
    const rows = pages.flat();
    const builtins = BUILTIN_GROUP_SCENARIOS.length;
    expect(rows).toHaveLength(builtins + 3);
    expect(rows.slice(0, builtins).map((s: any) => s.source)).toEqual(Array(builtins).fill('builtin'));
    const byId = new Map<string, string>();
    for (const id of ids.scenarios) {
      const r = await db.query('SELECT scenario_key FROM group_scenarios WHERE id = $1', [id]);
      byId.set(id, r.rows[0].scenario_key);
    }
    expect(rows.slice(builtins).map((s: any) => s.key)).toEqual([...ids.scenarios].sort().map((id) => byId.get(id)));
    const b = await walk('/api/v1/group-scenarios', 100, 'B');
    expect(b.flat().filter((s: any) => s.source === 'custom').map((s: any) => s.key)).toEqual([`other-one-${tag}`]);
  });
});
