/**
 * The login-activity and initial-password lists through the real routers,
 * against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * 7c-3a moved both lists to `limit`/`cursor` with `LIMIT n+1 OFFSET m` in the
 * SQL, which changes the query each sends. Only the session is stood in for;
 * the guards, handlers and SQL are real, so a parameter the database cannot
 * read shows up here as a 500 rather than in a mocked table.
 *
 * Two organizations: the session's (A) and another (B), so a list must never
 * show B's rows to A.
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
const { default: loginRoutes } = await import('../../routes/login-activity.routes.js');
const { default: initialRoutes } = await import('../../routes/initial-passwords.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/login-activity', loginRoutes);
  a.use('/api/v1/initial-passwords', initialRoutes);
  return a;
}
const get = (path: string, org: 'A' | 'B' = 'A') => request(app()).get(path).set('x-org', org);

run('Login-activity and initial-password lists (real database)', () => {
  const pat = `pat-${tag}@lists.example`;
  const sam = `sam-${tag}@lists.example`;

  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Lists A ${tag}`], [orgB, `Lists B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }
    // The session's person has an account: clearing records who cleared.
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', 'Admin', 'Test', $3)`,
      [person, orgA, `admin-${tag}@lists.example`],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: person, organizationId: orgA, email: `admin-${tag}@lists.example`, status: 'active' });
    // Three logins in A, two at the same moment (the id breaks the tie), one in B.
    const rows: Array<[string, string, string, string | null]> = [
      [orgA, pat, '2026-12-05T10:00:00Z', 'CA'],
      [orgA, pat, '2026-12-05T10:00:00Z', 'CA'],
      [orgA, sam, '2026-12-04T10:00:00Z', 'US'],
      [orgB, pat, '2026-12-06T10:00:00Z', 'CA'],
    ];
    for (const [org, email, at, country] of rows) {
      await db.query(
        `INSERT INTO login_activity (organization_id, user_email, login_timestamp, ip_address, country_code, source)
         VALUES ($1, $2, $3, '203.0.113.7', $4, 'internal')`,
        [org, email, at, country],
      );
    }
    for (const [org, email, cleared] of [[orgA, pat, false], [orgA, sam, true], [orgB, pat, false]] as const) {
      await db.query(
        `INSERT INTO user_initial_passwords (organization_id, user_email, encrypted_password, cleared_at)
         VALUES ($1, $2, 'not-a-real-ciphertext', ${cleared ? 'NOW()' : 'NULL'})`,
        [org, email],
      );
    }
  });

  afterAll(async () => {
    for (const org of [orgA, orgB]) {
      await db.query('DELETE FROM login_activity WHERE organization_id = $1', [org]);
      await db.query('DELETE FROM user_initial_passwords WHERE organization_id = $1', [org]);
    }
    // The organizations, the person and the account stay, as in the other
    // database tests (every name is unique per run).
    await db.close();
  });

  it('logins page through with limit and cursor, newest first, and stay in the organization', async () => {
    const first = await get('/api/v1/login-activity?limit=2');
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(2);
    expect(first.body.data.every((r: any) => r.user_email === pat)).toBe(true);
    expect(typeof first.body.next_cursor).toBe('string');

    const second = await get(`/api/v1/login-activity?limit=2&cursor=${first.body.next_cursor}`);
    expect([second.status, second.body.data.map((r: any) => r.user_email), second.body.next_cursor]).toEqual([200, [sam], null]);

    const ids = [...first.body.data, ...second.body.data].map((r: any) => r.id);
    expect(new Set(ids).size).toBe(3);

    const b = await get('/api/v1/login-activity', 'B');
    expect([b.status, b.body.data.length]).toEqual([200, 1]);
  });

  it('logins keep the person and country filters', async () => {
    const one = await get(`/api/v1/login-activity?email=${encodeURIComponent(sam.toUpperCase())}`);
    expect([one.status, one.body.data.map((r: any) => r.user_email)]).toEqual([200, [sam]]);
    const ca = await get('/api/v1/login-activity?country=CA&suspicious=false');
    expect([ca.status, ca.body.data.length]).toEqual([200, 2]);
    const bad = await get('/api/v1/login-activity?limit=0');
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'invalid_request']);
  });

  it('login map and stats read the same rows', async () => {
    const map = await get('/api/v1/login-activity/map?days=36500');
    expect(map.status).toBe(200);
    expect(map.body.data.countries.map((c: any) => [c.code, c.login_count]).sort()).toEqual([['CA', 2], ['US', 1]]);
    const stats = await get('/api/v1/login-activity/stats');
    expect(stats.status).toBe(200);
    expect(stats.body.data).toEqual(expect.objectContaining({ total_logins_7d: expect.any(Number), suspicious_logins_7d: 0 }));
  });

  it('initial passwords page through, hide cleared ones unless asked, and never send the stored secret', async () => {
    const open = await get('/api/v1/initial-passwords');
    expect([open.status, open.body.data.map((r: any) => r.email), open.body.next_cursor]).toEqual([200, [pat], null]);

    const all1 = await get('/api/v1/initial-passwords?include_cleared=true&limit=1');
    expect([all1.status, all1.body.data.length, typeof all1.body.next_cursor]).toEqual([200, 1, 'string']);
    const all2 = await get(`/api/v1/initial-passwords?include_cleared=true&limit=1&cursor=${all1.body.next_cursor}`);
    expect([all2.status, all2.body.data.length, all2.body.next_cursor]).toEqual([200, 1, null]);
    expect([all1.body.data[0].email, all2.body.data[0].email].sort()).toEqual([pat, sam]);

    for (const body of [open.body, all1.body, all2.body]) expect(JSON.stringify(body)).not.toContain('ciphertext');
  });

  it('clearing all touches only the session organization', async () => {
    const cleared = await request(app()).delete('/api/v1/initial-passwords').set('x-org', 'A');
    expect(cleared.body).toEqual({ data: { cleared: true, count: 1 } });
    expect((await get('/api/v1/initial-passwords', 'B')).body.data.map((r: any) => r.email)).toEqual([pat]);
  });
});
