/**
 * The list SQL 7c-7a changed, through the real routers against a real
 * database (CI "Seed Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1
 * and DB_* name that database.
 *
 *   GET /api/v1/organization/custom-fields/definitions             by display order and label, ties by id
 *   GET /api/v1/organization/custom-fields/definitions/category/x  the same, one category
 *   GET /api/v1/organization/custom-fields/signature-fields        the same, the signature fields
 *   GET /api/v1/organization/custom-fields/available-defaults      the same, the built-in catalogue
 *   GET /api/v1/training/content                                    newest first, ties by id
 *   GET /api/v1/training/content/:id/questions                      in quiz order, ties by id
 *   GET /api/v1/training/my-progress                                soonest due, then title, ties by id
 *   GET /api/v1/dashboard/activity                                  newest first, ties by id
 *
 * Only the session and the cache are stood in for; the guards, handlers,
 * services and SQL are real. Two organizations: a list must never show B's
 * rows to A.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const orgA = randomUUID();
const orgB = randomUUID();
const personA = randomUUID();
const personB = randomUUID();
const tag = orgA.slice(0, 8);

const session = (req: any, _res: any, next: any) => {
  const b = req.headers['x-org'] === 'B';
  req.user = {
    userId: b ? personB : personA,
    organizationId: b ? orgB : orgA,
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
// No cache: every read reaches the database.
jest.unstable_mockModule('../../services/cache.service.js', () => ({
  cacheService: {
    remember: async (_k: string, f: () => Promise<unknown>) => f(),
    del: async (): Promise<void> => undefined,
    keys: {
      dashboardStats: (o: string) => `s:${o}`, dashboardWidgets: (u: string) => `w:${u}`, recentActivity: (o: string) => `a:${o}`,
    },
  },
}));

const { db } = await import('../../database/connection.js');
const { default: fieldsRoutes } = await import('../../routes/custom-fields.routes.js');
const { default: trainingRoutes } = await import('../../routes/training.routes.js');
const { default: dashboardRoutes } = await import('../../routes/dashboard.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1', session);
  a.use('/api/v1/organization/custom-fields', fieldsRoutes);
  a.use('/api/v1/training', trainingRoutes);
  a.use('/api/v1/dashboard', dashboardRoutes);
  return a;
}
const get = (path: string, org: 'A' | 'B' = 'A') => request(app()).get(path).set('x-org', org);

/** Walk a list page by page; returns each page's rows. */
async function walk(path: string, limit: number, org: 'A' | 'B' = 'A'): Promise<any[][]> {
  const pages: any[][] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 200; i++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(`${path}${sep}limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`, org);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('next_cursor');
    expect(res.body.data.length).toBeLessThanOrEqual(limit);
    pages.push(res.body.data);
    cursor = res.body.next_cursor;
    if (!cursor) return pages;
  }
  throw new Error('too many pages');
}

const SAME_TIME = '2026-11-01T09:00:00Z';
const ids: Record<string, string[]> = { fields: [], signature: [], defaults: [], content: [], questions: [], progress: [], events: [] };
let firstField = '';
let olderContent = '';
let firstQuestion = '';
let dueProgress = '';
let olderEvent = '';
let quiz = '';

/** Three ids, written in descending order so the order they were written in is not the id order. */
const tiedIds = () => [randomUUID(), randomUUID(), randomUUID()].sort().reverse();

run('custom field, training and activity lists (real database)', () => {
  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Settings A ${tag}`], [orgB, `Settings B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }
    for (const [id, org, name] of [[personA, orgA, 'alex'], [personB, orgB, 'blake']]) {
      await db.query(
        `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
         VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
        [id, org, name, `${name}-${tag}@example.com`],
      );
    }

    // Field definitions: one first (order 0); three tied on order and label, used in
    // signatures; one in B.
    const fieldIds = tiedIds();
    for (const [id, org, key, order, signature] of [
      [randomUUID(), orgA, 'first', 0, false],
      [fieldIds[0], orgA, 'tied_one', 5, true], [fieldIds[1], orgA, 'tied_two', 5, true], [fieldIds[2], orgA, 'tied_three', 5, true],
      [randomUUID(), orgB, 'other', 0, true],
    ] as const) {
      await db.query(
        `INSERT INTO custom_field_definitions (id, organization_id, field_key, field_label, field_type, field_category, display_order, is_used_in_signatures)
         VALUES ($1, $2, $3, $4, 'text', 'professional', $5, $6)`,
        [id, org, `${key}_${tag}`, order === 0 ? 'First' : 'Tied', order, signature]);
      if (org === orgA && order === 5) ids.fields.push(id);
      if (org === orgA && order === 0) firstField = id;
    }
    ids.signature = [...ids.fields];

    // The built-in catalogue is shared: three rows tied on order and label, after
    // whatever the schema seeds.
    const defaultIds = tiedIds();
    for (const id of defaultIds) {
      await db.query(
        `INSERT INTO default_custom_fields (id, field_key, field_label, field_type, display_order)
         VALUES ($1, $2, $3, 'text', 100000)`,
        [id, `default_${tag}_${id.slice(0, 4)}`, `Tied ${tag}`]);
      ids.defaults.push(id);
    }

    // Training content: three made at the same moment, one older; one in B.
    const contentIds = tiedIds();
    for (const [id, org, createdAt] of [
      [contentIds[0], orgA, SAME_TIME], [contentIds[1], orgA, SAME_TIME], [contentIds[2], orgA, SAME_TIME],
      [randomUUID(), orgA, '2026-10-01T09:00:00Z'], [randomUUID(), orgB, SAME_TIME],
    ]) {
      await db.query(
        `INSERT INTO training_content (id, organization_id, title, content_type, created_at) VALUES ($1, $2, $3, 'quiz', $4)`,
        [id, org, `Course ${tag}`, createdAt]);
      if (org === orgA && createdAt === SAME_TIME) ids.content.push(id);
      if (org === orgA && createdAt !== SAME_TIME) olderContent = id;
    }
    quiz = ids.content[0];

    // Questions of one quiz: one first, three in the same place.
    firstQuestion = randomUUID();
    const questionIds = tiedIds();
    for (const [id, order] of [[firstQuestion, 1], [questionIds[0], 2], [questionIds[1], 2], [questionIds[2], 2]] as const) {
      await db.query(
        `INSERT INTO training_quiz_questions (id, content_id, question_text, question_type, sequence_order) VALUES ($1, $2, 'Q?', 'text', $3)`,
        [id, quiz, order]);
      if (order === 2) ids.questions.push(id);
    }

    // A's own assignments: one due soonest; three with no due date on courses of the
    // same title. B has one of its own.
    const progressIds = tiedIds();
    dueProgress = randomUUID();
    for (const [id, content, due] of [
      [dueProgress, olderContent, '2026-12-01'],
      [progressIds[0], ids.content[0], null], [progressIds[1], ids.content[1], null], [progressIds[2], ids.content[2], null],
    ]) {
      await db.query(
        `INSERT INTO user_training_progress (id, organization_id, user_id, content_id, due_date) VALUES ($1, $2, $3, $4, $5)`,
        [id, orgA, personA, content, due]);
      if (!due) ids.progress.push(id);
    }
    const bContent = await db.query('SELECT id FROM training_content WHERE organization_id = $1', [orgB]);
    await db.query(
      `INSERT INTO user_training_progress (organization_id, user_id, content_id) VALUES ($1, $2, $3)`,
      [orgB, personB, bContent.rows[0].id]);

    // Activity: three events at the same moment, one older; one in B.
    const eventIds = tiedIds();
    for (const [id, org, at] of [
      [eventIds[0], orgA, SAME_TIME], [eventIds[1], orgA, SAME_TIME], [eventIds[2], orgA, SAME_TIME],
      [randomUUID(), orgA, '2026-10-01T09:00:00Z'], [randomUUID(), orgB, SAME_TIME],
    ]) {
      await db.query(
        `INSERT INTO security_events (id, organization_id, event_type, severity, title, created_at) VALUES ($1, $2, 'user.login', 'info', 'Signed in', $3)`,
        [id, org, at]);
      if (org === orgA && at === SAME_TIME) ids.events.push(id);
      if (org === orgA && at !== SAME_TIME) olderEvent = id;
    }
  });

  afterAll(async () => {
    await db.query('DELETE FROM default_custom_fields WHERE id = ANY($1::uuid[])', [ids.defaults]);
    await db.close();
  });

  it('field definitions: by order and label, ties by id, in pages; inside the organization', async () => {
    const pages = await walk('/api/v1/organization/custom-fields/definitions', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2]);
    expect(pages.flat().map((f: any) => f.id)).toEqual([firstField, ...[...ids.fields].sort()]);
    expect((await get('/api/v1/organization/custom-fields/definitions', 'B')).body.data.map((f: any) => f.field_key)).toEqual([`other_${tag}`]);
  });

  it('a category and the signature fields: the same order, in pages', async () => {
    const category = await walk('/api/v1/organization/custom-fields/definitions/category/professional', 3);
    expect(category.map((p) => p.length)).toEqual([3, 1]);
    expect(category.flat().map((f: any) => f.id)).toEqual([firstField, ...[...ids.fields].sort()]);
    const signature = await walk('/api/v1/organization/custom-fields/signature-fields', 2);
    expect(signature.flat().map((f: any) => f.id)).toEqual([...ids.signature].sort());
    expect((await get('/api/v1/organization/custom-fields/definitions/category/general')).body).toEqual({ data: [], next_cursor: null });
  });

  it('the built-in field catalogue: walked in pages, the same rows as one page, ties by id', async () => {
    const all = (await get('/api/v1/organization/custom-fields/available-defaults?limit=500')).body.data;
    const pages = await walk('/api/v1/organization/custom-fields/available-defaults', 2);
    expect(pages.flat()).toEqual(all);
    const keys = all.map((f: any) => f.field_key).filter((k: string) => k.startsWith(`default_${tag}`));
    const byId = new Map(ids.defaults.map((id) => [`default_${tag}_${id.slice(0, 4)}`, id]));
    expect(keys.map((k: string) => byId.get(k))).toEqual([...ids.defaults].sort());
  });

  it('training content: newest first, ties by id, in pages; filters apply; inside the organization', async () => {
    const pages = await walk('/api/v1/training/content', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2]);
    expect(pages.flat().map((c: any) => c.id)).toEqual([...[...ids.content].sort(), olderContent]);
    expect((await get('/api/v1/training/content?content_type=video')).body).toEqual({ data: [], next_cursor: null });
    expect((await get('/api/v1/training/content', 'B')).body.data).toHaveLength(1);
  });

  it('quiz questions: in quiz order, ties by id, in pages', async () => {
    const pages = await walk(`/api/v1/training/content/${quiz}/questions`, 3);
    expect(pages.map((p) => p.length)).toEqual([3, 1]);
    expect(pages.flat().map((q: any) => q.id)).toEqual([firstQuestion, ...[...ids.questions].sort()]);
    // A quiz read whole still carries its questions in the same order.
    const one = await get(`/api/v1/training/content/${quiz}`);
    expect(one.body.data.questions.map((q: any) => q.id)).toEqual([firstQuestion, ...[...ids.questions].sort()]);
  });

  it('my training: soonest due first, then title, ties by id, in pages; only my own', async () => {
    const pages = await walk('/api/v1/training/my-progress', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2]);
    expect(pages.flat().map((p: any) => p.id)).toEqual([dueProgress, ...[...ids.progress].sort()]);
    expect((await get('/api/v1/training/my-progress', 'B')).body.data).toHaveLength(1);
  });

  it('dashboard activity: newest first, ties by id, in pages; inside the organization', async () => {
    const pages = await walk('/api/v1/dashboard/activity', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2]);
    expect(pages.flat().map((e: any) => e.id)).toEqual([...[...ids.events].sort(), olderEvent]);
    expect((await get('/api/v1/dashboard/activity', 'B')).body.data).toHaveLength(1);
  });
});
