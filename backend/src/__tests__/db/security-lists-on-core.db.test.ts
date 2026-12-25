/**
 * The security, module and Mail Search lists whose SQL 7c-7b changed, through
 * the real routers against a real database (CI "Seed Schema Contract" job).
 * Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 *   GET /api/v1/organization/security/oauth-apps                       (oauth-token-sync getConnectedApps)
 *   GET /api/v1/organization/security/oauth-apps/:client_id/users       (getAppUsers)
 *   GET /api/v1/organization/security/users/:email/oauth-tokens        (getUserTokens)
 *   GET /api/v1/organization/security-events                           (in the route)
 *   GET /api/v1/modules                                                (in the route)
 *   GET /api/v1/modules/google-workspace/users                         (in the route)
 *   GET /api/v1/email-security/searches                                (mail-search list)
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
const PERSON = `pat.${tag}@example.com`;

const session = (req: any, _res: any, next: any) => {
  req.user = {
    userId: randomUUID(),
    email: `admin.${tag}@example.com`,
    organizationId: req.headers['x-org'] === 'B' ? orgB : orgA,
    role: 'user',
    permissions: ['admin:full'],
  };
  next();
};
jest.unstable_mockModule('../../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));

const { db } = await import('../../database/connection.js');
const { default: securityRoutes } = await import('../../routes/security.routes.js');
const { default: eventRoutes } = await import('../../routes/security-events.routes.js');
const { default: moduleRoutes } = await import('../../routes/modules.routes.js');
const { default: mailRoutes } = await import('../../routes/email-security.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization/security-events', eventRoutes);
  a.use('/api/v1/organization/security', securityRoutes);
  a.use('/api/v1/email-security', mailRoutes);
  a.use('/api/v1/modules', moduleRoutes);
  return a;
}
const get = (path: string, org: 'A' | 'B' = 'A') => request(app()).get(path).set('x-org', org);

/** Walk a list page by page; returns each page's rows. */
async function walk(path: string, limit: number, org: 'A' | 'B' = 'A'): Promise<any[][]> {
  const pages: any[][] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(`${path}${sep}limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`, org);
    expect([res.status, Array.isArray(res.body.data)]).toEqual([200, true]);
    pages.push(res.body.data);
    cursor = res.body.next_cursor;
    if (!cursor) return pages;
  }
  throw new Error('too many pages');
}

/** Three rows in two pages of two, no row twice, the tied rows in id order. */
function pagedWithTieById(pages: any[][], tied: string[], id = (r: any) => r.id): void {
  expect(pages.map((p) => p.length)).toEqual([2, 1]);
  const ids = pages.flat().map(id);
  expect(new Set(ids).size).toBe(3);
  expect(ids.filter((x) => tied.includes(x))).toEqual([...tied].sort());
}

const SAME_TIME = '2026-11-01T09:00:00Z';
const ids: Record<string, string[]> = { tokens: [], events: [], gwUsers: [], searches: [], modules: [] };
// The list reply names an app by its client id, not its row id.
const tiedApps: { id: string; clientId: string }[] = [];
const tiedAppClientsInIdOrder = () => [...tiedApps].sort((a, b) => (a.id < b.id ? -1 : 1)).map((a) => a.clientId);

run('security, module and Mail Search lists (real database)', () => {
  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Security lists A ${tag}`], [orgB, `Security lists B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }
    // Connected apps: two in A with the same user count, one with more; one in B.
    // Inserted so the database's own order is not the id order.
    for (const [org, client, users] of [[orgA, 'tied-1', 3], [orgA, 'tied-2', 3], [orgA, 'top', 9], [orgB, 'other', 3]] as const) {
      const r = await db.query(
        `INSERT INTO connected_apps (organization_id, client_id, display_name, person_count, risk_level)
         VALUES ($1, $2, $3, $4, 'low') RETURNING id`,
        [org, `${client}-${tag}`, `App ${client}`, users],
      );
      if (org === orgA && client.startsWith('tied')) tiedApps.push({ id: r.rows[0].id, clientId: `${client}-${tag}` });
    }
    // Tokens: the person holds three apps in A, two with the same name; an app's users: three people.
    for (const [client, name] of [['c1', 'Same name'], ['c2', 'Same name'], ['c3', 'Zed']]) {
      const r = await db.query(
        `INSERT INTO user_oauth_tokens (organization_id, user_email, client_id, display_name, scopes)
         VALUES ($1, $2, $3, $4, ARRAY['s']) RETURNING id`,
        [orgA, PERSON, `${client}-${tag}`, name],
      );
      if (name === 'Same name') ids.tokens.push(r.rows[0].id);
    }
    for (const who of ['amy', 'bob', 'cat']) {
      await db.query(
        `INSERT INTO user_oauth_tokens (organization_id, user_email, client_id, display_name) VALUES ($1, $2, $3, 'Shared')`,
        [orgA, `${who}.${tag}@example.com`, `shared-${tag}`],
      );
    }
    await db.query(
      `INSERT INTO user_oauth_tokens (organization_id, user_email, client_id, display_name) VALUES ($1, $2, $3, 'Shared')`,
      [orgB, `zed.${tag}@example.com`, `shared-${tag}`],
    );
    // Security events: two at the same moment, one older; one in B.
    for (const [org, at] of [[orgA, SAME_TIME], [orgA, SAME_TIME], [orgA, '2026-10-01T09:00:00Z'], [orgB, SAME_TIME]]) {
      const r = await db.query(
        `INSERT INTO security_events (organization_id, event_type, severity, title, created_at)
         VALUES ($1, 'login', 'warning', $2, $3) RETURNING id`,
        [org, `Event ${tag}`, at],
      );
      if (org === orgA && at === SAME_TIME) ids.events.push(r.rows[0].id);
    }
    // Synced Google users: two with the same name, one other (the person whose
    // security view is read below); one in B.
    for (const [org, name] of [[orgA, 'Pat Lee'], [orgA, 'Pat Lee'], [orgA, 'Zoe Moss'], [orgB, 'Pat Lee']]) {
      const gid = randomUUID();
      const r = await db.query(
        `INSERT INTO gw_synced_users (organization_id, google_id, email, full_name) VALUES ($1, $2, $3, $4) RETURNING id`,
        [org, gid, org === orgA && name === 'Zoe Moss' ? PERSON : `${gid.slice(0, 8)}.${tag}@example.com`, name],
      );
      if (org === orgA && name === 'Pat Lee') ids.gwUsers.push(r.rows[0].id);
    }
    // Mail searches: two at the same moment, one older; one in B.
    for (const [org, at] of [[orgA, SAME_TIME], [orgA, SAME_TIME], [orgA, '2026-10-01T09:00:00Z'], [orgB, SAME_TIME]]) {
      const r = await db.query(
        `INSERT INTO mail_search_jobs (organization_id, search_by, search_value, gmail_query, status, created_at)
         VALUES ($1, 'sender', 'x@example.com', 'from:x@example.com', 'completed', $2) RETURNING id`,
        [org, at],
      );
      if (org === orgA && at === SAME_TIME) ids.searches.push(r.rows[0].id);
    }
    // Modules are the same for every organization, and a name is unique, so
    // two cannot tie: two added here, the later name first in the alphabet.
    for (const n of [2, 1]) {
      const r = await db.query(
        `INSERT INTO modules (name, slug, version, is_available) VALUES ($1, $2, '1.0.0', true) RETURNING id`,
        [`AAA paged module ${tag} ${n}`, `paged-${n}-${tag}`],
      );
      ids.modules.push(r.rows[0].id);
    }
  });

  afterAll(async () => {
    await db.query('DELETE FROM modules WHERE id = ANY($1::uuid[])', [ids.modules]);
    // The two organizations stay, as in the sibling tests: other tables point at them.
    for (const org of [orgA, orgB]) {
      for (const table of ['mail_search_jobs', 'gw_synced_users', 'security_events', 'user_oauth_tokens', 'connected_apps']) {
        await db.query(`DELETE FROM ${table} WHERE organization_id = $1`, [org]);
      }
    }
    await db.close();
  });

  it('connected apps: most users first, ties by id; filters still apply; inside the organization', async () => {
    const pages = await walk('/api/v1/organization/security/oauth-apps', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 1]);
    const order = pages.flat().map((r: any) => r.client_id);
    expect(order[0]).toBe(`top-${tag}`);
    expect(order.slice(1)).toEqual(tiedAppClientsInIdOrder());
    const asc = await walk('/api/v1/organization/security/oauth-apps?sort_by=person_count&sort_order=asc', 1);
    expect(asc.flat().map((r: any) => r.client_id)).toEqual([...tiedAppClientsInIdOrder(), `top-${tag}`]);
    const search = await get('/api/v1/organization/security/oauth-apps?search=top');
    expect(search.body.data.map((r: any) => r.client_id)).toEqual([`top-${tag}`]);
    const b = await get('/api/v1/organization/security/oauth-apps', 'B');
    expect([b.body.data.map((r: any) => r.client_id), b.body.next_cursor]).toEqual([[`other-${tag}`], null]);
  });

  it("an app's users: by email, in pages; inside the organization", async () => {
    const pages = await walk(`/api/v1/organization/security/oauth-apps/shared-${tag}/users`, 2);
    expect(pages.map((p) => p.map((r: any) => r.email))).toEqual([
      [`amy.${tag}@example.com`, `bob.${tag}@example.com`], [`cat.${tag}@example.com`],
    ]);
    const b = await get(`/api/v1/organization/security/oauth-apps/shared-${tag}/users`, 'B');
    expect(b.body.data.map((r: any) => r.email)).toEqual([`zed.${tag}@example.com`]);
  });

  it("a person's tokens: by app name, ties by id; the security view still lists all of them", async () => {
    pagedWithTieById(await walk(`/api/v1/organization/security/users/${PERSON}/oauth-tokens`, 2), ids.tokens);
    const security = await get(`/api/v1/organization/security/users/${PERSON}/security`);
    expect(security.status).toBe(200);
    expect(security.body.data.connected_apps).toHaveLength(3);
    const b = await get(`/api/v1/organization/security/users/${PERSON}/oauth-tokens`, 'B');
    expect(b.body).toEqual({ data: [], next_cursor: null });
  });

  it("connected apps: a grant added or removed keeps the app's person_count, and the reply's person_count, in step", async () => {
    const client = `counted-${tag}`;
    await db.query(
      `INSERT INTO connected_apps (organization_id, client_id, display_name, risk_level) VALUES ($1, $2, 'Counted', 'low')`,
      [orgB, client],
    );
    for (const who of ['ann', 'ben']) {
      await db.query(
        `INSERT INTO user_oauth_tokens (organization_id, user_email, client_id, display_name, scopes)
         VALUES ($1, $2, $3, 'Counted', ARRAY['s'])`,
        [orgB, `${who}.${tag}@example.com`, client],
      );
    }
    const count = async () =>
      (await db.query('SELECT person_count FROM connected_apps WHERE organization_id = $1 AND client_id = $2', [orgB, client])).rows[0].person_count;
    const replied = async () => {
      const res = await get('/api/v1/organization/security/oauth-apps?search=Counted', 'B');
      return res.body.data.map((r: { client_id: string; person_count: number }) => [r.client_id, r.person_count]);
    };
    expect(await count()).toBe(2);
    expect(await replied()).toEqual([[client, 2]]);
    await db.query('DELETE FROM user_oauth_tokens WHERE organization_id = $1 AND user_email = $2', [orgB, `ann.${tag}@example.com`]);
    expect(await count()).toBe(1);
    expect(await replied()).toEqual([[client, 1]]);
  });

  it('security events: newest first, ties by id; filters still apply; inside the organization', async () => {
    const pages = await walk('/api/v1/organization/security-events', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 1]);
    const order = pages.flat().map((r: any) => r.id);
    expect(order.slice(0, 2)).toEqual([...ids.events].sort().reverse());
    const unacknowledged = await walk('/api/v1/organization/security-events?acknowledged=false&severity=warning', 500);
    expect(unacknowledged.flat()).toHaveLength(3);
    const b = await get('/api/v1/organization/security-events', 'B');
    expect(b.body.data).toHaveLength(1);
  });

  it('modules: by name, in pages, no module twice', async () => {
    const pages = await walk('/api/v1/modules', 2);
    expect(pages.slice(0, -1).every((p) => p.length === 2)).toBe(true);
    const all = pages.flat().map((r: any) => r.id);
    expect(new Set(all).size).toBe(all.length);
    // Added as 2 then 1; listed by name, so 1 then 2.
    expect(all.filter((x) => ids.modules.includes(x))).toEqual([...ids.modules].reverse());
  });

  it('synced Google users: by name, ties by id; inside the organization', async () => {
    pagedWithTieById(await walk('/api/v1/modules/google-workspace/users', 2), ids.gwUsers);
    const search = await get('/api/v1/modules/google-workspace/users?search=zoe');
    expect(search.body.data.map((r: any) => r.full_name ?? r.fullName ?? r.name)).toHaveLength(1);
    const b = await get('/api/v1/modules/google-workspace/users', 'B');
    expect(b.body.data).toHaveLength(1);
  });

  it('Mail Search: newest first, ties by id; inside the organization', async () => {
    const pages = await walk('/api/v1/email-security/searches', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 1]);
    expect(pages[0].map((r: any) => r.id)).toEqual([...ids.searches].sort().reverse());
    const b = await get('/api/v1/email-security/searches', 'B');
    expect(b.body.data).toHaveLength(1);
  });
});
