/**
 * Deleted people are shown on their own page and nowhere else. Someone who is
 * in everything a person can be in (a group, a department, the org chart, a
 * signature, a snapshot of their account) is deleted, and then every GET
 * route of the real app is asked: no answer may name them. A route added
 * later is asked too. The logs stay logs. Against a real database (CI "Seed
 * Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that
 * database.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(240_000);
process.env['SIGN_IN_LIMIT_ENABLED'] = 'false';

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `else-${tag}.example`;
const marker = `Zq${tag}`;

jest.unstable_mockModule('../../database/init.js', () => ({ dbInitializer: { isPlatformSetupComplete: async () => true } }));
const auth = {
  handler: async () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
  api: {
    getSession: async ({ headers }: { headers: Headers }) => {
      const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
      return id ? { user: { id, email: `owner@${domain}`, organizationId: org }, session: { token: `t-${id}` } } : null;
    },
  },
};
jest.unstable_mockModule('../../lib/auth.js', () => ({ reloadAuth: jest.fn(), auth, googleSignInActive: () => false, signInRefused: () => new Error('refused') }));

const { db } = await import('../../database/connection.js');

/** Where someone who was deleted is meant to be found. */
const THEIR_PLACE = /^\/api\/v1\/organization\/(deleted-people|audit-logs|security-events)\b/;

function routesOf(stack: any[], at = ''): string[] {
  return stack.flatMap((layer) => {
    if (layer.route) return layer.route.methods.get ? [layer.route.path].flat().map((path: string) => at + path) : [];
    if (layer.name !== 'router') return [];
    const mount = layer.regexp.fast_slash ? '' : layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=.*$/, '').replace(/\\(.)/g, '$1');
    return routesOf(layer.handle.stack, at + mount);
  });
}

run('deleted people elsewhere (real database)', () => {
  let app: Express;
  const ids: Record<string, string> = {};
  const get = (path: string, who = ids.owner!) => request(app).get(path).set({ Cookie: `session=${who}` });

  async function person(name: string, extra: Record<string, unknown> = {}): Promise<string> {
    const id = randomUUID();
    const all: Record<string, unknown> = { id, organization_id: org, person_type: 'staff', first_name: name, last_name: 'Test', email: `${name}@${domain}`, ...extra };
    await db.query(`INSERT INTO people (${Object.keys(all).join(', ')}) VALUES (${Object.keys(all).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(all));
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId: org, email: `${name}@${domain}`, status: 'active' });
    return id;
  }

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Elsewhere test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    await db.query(`INSERT INTO organization_modules (organization_id, module_id, is_enabled) SELECT $1, id, true FROM modules`, [org]);
    const one = async (key: string, sql: string, params: unknown[] = [org]) => { ids[key] = (await db.query(`${sql} RETURNING id`, params)).rows[0].id; };
    await one('department', `INSERT INTO departments (organization_id, name) VALUES ($1, 'Platform')`);
    await one('location', `INSERT INTO locations (organization_id, name, type) VALUES ($1, 'Office', 'site')`);
    await one('cost_center', `INSERT INTO cost_centers (organization_id, name, code) VALUES ($1, 'Costs', 'C1')`);
    await one('job_title', `INSERT INTO job_titles (organization_id, name) VALUES ($1, 'Engineer')`);
    await one('group', `INSERT INTO groups (organization_id, name) VALUES ($1, 'Everybody')`);
    await one('template', `INSERT INTO signature_templates (organization_id, name, html_content) VALUES ($1, 'T', 'x')`);
    await one('campaign', `INSERT INTO signature_campaigns (organization_id, name, template_id, start_date, end_date) VALUES ($1, 'C', $2, now() - interval '1 day', now() + interval '1 day')`, [org, ids.template]);
    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.reader = await person('reader');
    await setBuiltInRole(ids.reader, 'reader', ids.owner);
    ids.boss = await person('boss', { department_id: ids.department });
    ids.gone = await person(marker, {
      department_id: ids.department, location_id: ids.location, cost_center_id: ids.cost_center, job_title_id: ids.job_title, reports_to_id: ids.boss, start_date: new Date(),
    });
    await setBuiltInRole(ids.gone, 'admin', ids.owner);
    for (const who of [ids.gone, ids.boss]) await db.query(`INSERT INTO group_members (group_id, person_id) VALUES ($1, $2)`, [ids.group, who]);
    await db.query(`INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, 'microsoft_365', $3, $4)`, [org, ids.gone, randomUUID(), `${marker}@${domain}`]);
    await db.query(`INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, 'google_workspace', $3, $4)`, [org, ids.gone, `7${Date.now()}`, `${marker}@${domain}`]);
    await db.query(`INSERT INTO signature_assignments (organization_id, template_id, assignment_type, target_id) VALUES ($1, $2, 'user', $3)`, [org, ids.template, ids.gone]);
    await db.query(`INSERT INTO template_assignments (organization_id, template_id, target_type, target_user_id) VALUES ($1, $2, 'user', $3)`, [org, ids.template, ids.gone]);
    await db.query(`INSERT INTO campaign_assignments (campaign_id, assignment_type, target_id) VALUES ($1, 'user', $2)`, [ids.campaign, ids.gone]);
    await db.query(`INSERT INTO user_signature_status (user_id, organization_id, current_template_id) VALUES ($1, $2, $3)`, [ids.gone, org, ids.template]);
    await db.query(`INSERT INTO signature_tracking_pixels (campaign_id, user_id, pixel_token) VALUES ($1, $2, $3)`, [ids.campaign, ids.gone, tag]);
    await db.query(`INSERT INTO signature_tracking_events (pixel_id, campaign_id, user_id, tracking_type) SELECT id, campaign_id, user_id, 'user' FROM signature_tracking_pixels WHERE pixel_token = $1`, [tag]);
    await db.query(`INSERT INTO user_expertise_topics (user_id, topic) VALUES ($1, 'Lathes')`, [ids.gone]);

    const { mountApi } = await import('../../api-mount.js');
    app = express();
    app.use(express.json());
    app.use(cookieParser());
    mountApi(app);
  });
  afterAll(async () => { await db.close?.(); });

  /** Deleted, whichever test comes first. */
  async function leave(): Promise<void> {
    await db.query(`SELECT helios_delete_person(id, $2, 'left') FROM people WHERE id = $1 AND deleted_at IS NULL`, [ids.gone, ids.owner]);
    const { cacheService } = await import('../../services/cache.service.js');
    await cacheService.invalidateDirectory(org);
  }

  /** The addresses whose answer names the person. */
  async function naming(): Promise<string[]> {
    const paths = [...new Set(routesOf((app as any)._router.stack))].filter((p) => p.startsWith('/api/') && !THEIR_PLACE.test(p) && !/\*|docs|events|stream/.test(p));
    expect(paths.length).toBeGreaterThan(150);
    const things = ['department', 'location', 'cost_center', 'job_title', 'group', 'template', 'campaign', 'boss'];
    const asked = paths.flatMap((path) => (path.includes(':') ? things.map((t) => path.replace(/:\w+(\([^)]*\))?\??/g, ids[t]!)) : [path, `${path}?search=${marker}`, `${path}?status=deleted&include_deleted=true`]));
    const found: string[] = [];
    for (let i = 0; i < asked.length; i += 10) {
      await Promise.all(asked.slice(i, i + 10).map(async (path) => {
        const res = await get(path);
        const text = (res.text ?? '').split(`search=${marker}`).join('');
        if (res.status < 400 && (text.includes(marker) || text.includes(ids.gone!))) found.push(path.replace(marker, 'NAME').replace(/[0-9a-f-]{36}/g, (id) => Object.keys(ids).find((k) => ids[k] === id) ?? id));
      }));
    }
    return found.sort();
  }

  it('someone who is there is named in many answers; once deleted, in none', async () => {
    const before = await naming();
    expect(before.length).toBeGreaterThan(15);
    await leave();
    expect(await naming()).toEqual([]);
  });

  it('a group counts its members without them; what they still have is not removed, and the answer says why', async () => {
    await leave();
    const group = await get(`/api/v1/organization/groups/${ids.group}`);
    expect([group.status, group.body.data.member_count]).toEqual([200, 1]);
    const res = await request(app).delete(`/api/v1/organization/locations/${ids.location}`).set({ Cookie: `session=${ids.owner}` });
    expect([res.status, res.body.error.message]).toEqual([expect.any(Number), expect.stringMatching(/deleted people still have it/)]);
    expect((await db.query('SELECT count(*)::int AS n FROM locations WHERE id = $1', [ids.location])).rows[0].n).toBe(1);
  });

  it('their own address answers owners and administrators only', async () => {
    await leave();
    for (const path of [`/api/v1/organization/users/${ids.gone}`, `/api/v1/organization/users/${ids.gone}/details`]) {
      expect([path, (await get(path)).status, (await get(path, ids.reader)).status]).toEqual([path, 200, 404]);
    }
  });
});
