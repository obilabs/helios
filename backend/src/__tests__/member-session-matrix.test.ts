/**
 * Every route, called as a member, a reader and a technician.
 *
 * A member holds only what everyone holds (ai:write, lib/roles.ts). Every
 * route of every router mounted in index.ts is called with a member's
 * session and must answer 403, unless it is listed below with the reason a
 * member may use it (their own profile, preferences, tasks and so on). A 404
 * does not count as refused: feature flags are all on here, so a router
 * behind a flag reaches its guard. The routes are found in the route files,
 * not listed by hand, so a new route is covered the day it is added.
 *
 * A technician (lib/roles.ts) must be refused (403) every route asking a
 * permission it does not hold, and every route that needs admin:full. The
 * routes that change something and that a technician reaches are an
 * explicit list (TECHNICIAN_CHANGES): a new one fails here until someone
 * decides a technician may use it.
 *
 * A second session holds every Helios permission except admin:full. Every
 * route that needs admin:full must refuse it: a role made of permissions is
 * never an administrator.
 *
 * Services and the database are mocked; only the answer to the caller is
 * checked. The real routers, the real guard and the real session checks run.
 */
import { jest, describe, it, expect, beforeAll } from '@jest/globals';
import express, { Express, Router } from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { HELIOS_PERMISSIONS } from '@obilabs/core';
import { builtInRole } from '../lib/roles.js';

const ALL_BUT_ADMIN = (Object.values(HELIOS_PERMISSIONS) as string[]).filter((p) => p !== 'admin:full');

/** The permissions behind each test session, by the role named in its cookie. */
const SESSIONS: Record<string, string[]> = {
  member: ['ai:write'],
  nearadmin: ALL_BUT_ADMIN,
  reader: [...builtInRole('reader')!.permissions, 'ai:write'],
  technician: [...builtInRole('technician')!.permissions],
};

type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>(async (text, params) => {
  const sql = String(text);
  // The per-request account check (lib/session-gate.ts).
  if (sql.includes('AS account_status')) {
    const role = String(params?.[0] ?? '').replace(/-id$/, '');
    return { rows: [{
      account_status: 'active', person_deleted_at: null, must_change_password: false, is_contact: false,
      permissions: SESSIONS[role] ?? [], is_owner: false,
    }] };
  }
  return { rows: [], rowCount: 0 };
});
const dbMock = {
  query: mockQuery,
  inTransaction: async (fn: () => Promise<unknown>): Promise<unknown> => fn(),
  getClient: async (): Promise<unknown> => ({ query: mockQuery, release: (): void => undefined }),
  transaction: async (fn: (c: unknown) => Promise<unknown>): Promise<unknown> => fn({ query: mockQuery }),
};
jest.unstable_mockModule('../database/connection.js', () => ({ db: dbMock, default: dbMock }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const role = /session=(\w+)/.exec(headers.get('cookie') ?? '')?.[1];
        if (!role) return null;
        return {
          user: { id: `${role}-id`, email: `${role}@corp.test`, role: 'user', organizationId: 'org-1' },
          session: { token: `${role}-token` },
        };
      },
    },
  },
}));

/** Routers a session never reaches: they are signed in some other way. */
const NOT_SESSION_ROUTERS: Record<string, string> = {
  'auth.routes.ts': 'Sign-in and password setup: before a session, by token.',
  'mtp.routes.ts': 'An MTP pairing key, never a session (router.use(authenticateMtpPairing)).',
  'training-contract.routes.ts': 'An API key, never a session (requirePermission from api_key).',
  'tracking.routes.ts': 'Email open pixels and a health check: no session, no data returned.',
  'asset-proxy.routes.ts': 'Public signature images and a health check.',
};

/** Whole routers a member may use: everything in them is the caller's own. */
const MEMBER_ROUTERS: Record<string, string> = {
  'me.routes.ts': 'The caller\'s own profile, media, privacy and preferences.',
  'user.routes.ts': 'The caller\'s own account and password.',
  'user-preferences.routes.ts': 'The caller\'s own preferences.',
  'people.routes.ts': 'The staff directory every member sees (fields filtered by each person\'s privacy settings).',
  'help.routes.ts': 'Help articles.',
  'feature-flags.routes.ts': 'Reads which features are on, so the screens can show them (writes need admin:full).',
  'labels.routes.ts': 'Reads the organization\'s wording for things (writes need settings:write).',
  'modules.routes.ts': 'Reads which modules are on (writes need admin:full).',
  'tracking-analytics.routes.ts': 'The caller\'s own signature tracking figures (/tracking/my-stats).',
};

/** Single routes a member may use, with the reason. Key: "<file> <METHOD> <path>". */
const MEMBER_ROUTES: Record<string, string> = {
  'ai.routes.ts POST /chat': 'The assistant is for everyone (ai:write); its data tools are offered and run only for the caller\'s own reads (DATA_TOOL_PERMISSIONS).',
  'ai.routes.ts GET /status': 'The assistant is for everyone (ai:write).',
  'mcp.routes.ts GET /info': 'The assistant\'s tools; resources are read through the API as the caller (ai:write).',
  'mcp.routes.ts GET /tools': 'The assistant\'s tools; resources are read through the API as the caller (ai:write).',
  'mcp.routes.ts GET /resources': 'The assistant\'s tools; resources are read through the API as the caller (ai:write).',
  'mcp.routes.ts GET /resources/:uri(*)': 'The assistant\'s tools; resources are read through the API as the caller (ai:write).',
  'custom-fields.routes.ts GET /definitions': 'Field definitions, so the profile page can show the fields.',
  'custom-fields.routes.ts GET /definitions/category/:category': 'Field definitions, so the profile page can show the fields.',
  'custom-fields.routes.ts GET /user/:userId': 'Own values; anyone else\'s needs people:read (checked in the handler).',
  'custom-fields.routes.ts PUT /user/:userId': 'Own values; anyone else\'s needs people:write and the target rule (handler).',
  'dashboard.routes.ts GET /widgets': 'The caller\'s own dashboard layout.',
  'dashboard.routes.ts PUT /widgets': 'The caller\'s own dashboard layout.',
  'lifecycle.routes.ts GET /tasks/my': 'Tasks assigned to the caller.',
  'lifecycle.routes.ts GET /tasks/:id': 'The task\'s assignee, or lifecycle:read (taskForCaller).',
  'lifecycle.routes.ts POST /tasks/:id/complete': 'The task\'s assignee, or lifecycle:write (taskForCaller).',
  'lifecycle.routes.ts POST /tasks/:id/skip': 'The task\'s assignee, or lifecycle:write (taskForCaller).',
  'lifecycle.routes.ts POST /tasks/:id/start': 'The task\'s assignee, or lifecycle:write (taskForCaller).',
  'lifecycle.routes.ts GET /dashboard/manager': 'Onboardings of the caller\'s own reports.',
  'lifecycle.routes.ts GET /dashboard/team-onboardings': 'Onboardings of the caller\'s own reports.',
  'org-chart.routes.ts GET /org-chart': 'The organization chart every member sees.',
  'org-chart.routes.ts GET /users/:userId/direct-reports': 'Part of the organization chart every member sees.',
  'organization.routes.ts GET /setup/status': 'Whether first-run setup is done (no data).',
  'organization.routes.ts POST /setup': 'First-run setup: needs the one-time setup token, closed once an organization exists.',
  'organization.routes.ts GET /current': 'The caller\'s own organization name and domain.',
  'security.routes.ts GET /users/:email/oauth-tokens': 'Own; anyone else\'s needs security:read (handler).',
  'security.routes.ts GET /users/:email/security': 'Own; anyone else\'s needs security:read (handler).',
  'training.routes.ts GET /content': 'Training assigned to staff.',
  'training.routes.ts GET /content/:id': 'Training assigned to staff.',
  'training.routes.ts GET /my-progress': 'The caller\'s own progress.',
  'training.routes.ts POST /progress/:contentId/start': 'The caller\'s own progress.',
  'training.routes.ts POST /progress/:contentId/update': 'The caller\'s own progress.',
  'training.routes.ts POST /progress/:contentId/complete': 'The caller\'s own progress.',
  'training.routes.ts POST /progress/:contentId/acknowledge': 'The caller\'s own acknowledgement.',
  'training.routes.ts POST /progress/:contentId/submit-quiz': 'The caller\'s own quiz.',
  'training.routes.ts GET /users/:userId/summary': 'Own; anyone else\'s needs training:read (handler).',
};

/**
 * The routes that change something and that a technician reaches, with what
 * they change. Profile edits, group membership and lifecycle requests and
 * tasks; each per-person route also applies the target rule
 * (lib/account-guard.ts), so never on an administrator or owner.
 */
const TECHNICIAN_CHANGES: Record<string, string> = {
  'access-groups.routes.ts POST /': 'Creates a group (groups:write).',
  'access-groups.routes.ts PUT /:id': 'Changes a group\'s details (groups:write).',
  'access-groups.routes.ts POST /:id/members': 'Adds a member; the target rule applies to the member.',
  'access-groups.routes.ts POST /:id/rules': 'A dynamic group\'s rules (groups:write).',
  'access-groups.routes.ts PUT /:id/rules/:ruleId': 'A dynamic group\'s rules (groups:write).',
  'access-groups.routes.ts POST /:id/evaluate': 'Previews a dynamic group\'s rules (groups:write).',
  'access-groups.routes.ts POST /:id/apply-rules': 'Applies a dynamic group\'s rules (groups:write).',
  'access-groups.routes.ts PUT /:id/membership-type': 'Static or dynamic membership (groups:write).',
  'ai.routes.ts POST /chat': 'The assistant; data tools only for the caller\'s own reads.',
  'external-sharing.routes.ts POST /export': 'A download of a report the caller may read (security:read); changes nothing.',
  'google-workspace.routes.ts POST /groups': 'Creates a Google Workspace group (groups:write).',
  'google-workspace.routes.ts PATCH /groups/:groupId': 'Changes a Google Workspace group\'s details (groups:write).',
  'google-workspace.routes.ts POST /groups/:groupId/members': 'Adds a member; the target rule applies to the member.',
  'google-workspace.routes.ts DELETE /groups/:groupId/members/:memberEmail': 'Removes a member; the target rule applies to the member.',
  'group-scenarios.routes.ts POST /': 'Group scenarios (groups:write).',
  'group-scenarios.routes.ts PATCH /:key': 'Group scenarios (groups:write).',
  'group-scenarios.routes.ts DELETE /:key': 'Group scenarios (groups:write).',
  'group-scenarios.routes.ts POST /:key/groups': 'Group scenarios (groups:write).',
  'lifecycle.routes.ts POST /requests': 'Raises an onboarding or offboarding request; an administrator approves it.',
  'microsoft.routes.ts POST /groups': 'Creates a Microsoft 365 group (groups:write).',
  'microsoft.routes.ts PATCH /groups/:id': 'Changes a Microsoft 365 group\'s details (groups:write).',
  'microsoft.routes.ts POST /groups/:id/members': 'Adds a member; the target rule applies to the member.',
  'microsoft.routes.ts DELETE /groups/:id/members/:userId': 'Removes a member; the target rule applies to the member.',
  'org-chart.routes.ts PUT /users/:userId/manager': 'A person\'s manager; the target rule applies (guardTarget).',
  'organization.routes.ts PUT /users/:userId': 'Profile fields; the target rule applies, and active status, unblocking, linked accounts and purpose need more (handler).',
  'organization.routes.ts POST /users/:userId/reassign-reports': 'Moves reports to a new manager; the target rule applies to each report.',
  'organization.routes.ts POST /field-drift/:id/resolve': 'Keeps Helios\'s or Google\'s value of a profile field; the target rule applies to the person.',
  'signature-assignments.routes.ts POST /preview': 'Renders a preview (signatures:read); changes nothing.',
  'signatures.routes.ts POST /templates/preview': 'Renders a preview (signatures:read); changes nothing.',
  'workspaces.routes.ts POST /': 'Creates a workspace group (groups:write).',
  'workspaces.routes.ts POST /:id/members': 'Adds a member; the target rule applies to the member.',
};

const here = path.dirname(fileURLToPath(import.meta.url));
const routesDir = path.join(here, '..', 'routes');
const indexSource = fs.readFileSync(path.join(here, '..', 'index.ts'), 'utf8');

const mounted = fs.readdirSync(routesDir)
  .filter((f) => f.endsWith('.routes.ts'))
  .filter((f) => indexSource.split('\n').some((l) => {
    const t = l.trim();
    return !t.startsWith('//') && !t.startsWith('*') && l.includes(`routes/${f.replace(/\.ts$/, '')}.js`);
  }));

interface RouteCase { file: string; method: string; path: string; guard: string }

function routesOf(file: string): RouteCase[] {
  const text = fs.readFileSync(path.join(routesDir, file), 'utf8');
  const re = /^router\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]*)\2((?:(?!^router\.)[\s\S])*?)(?:async\s*)?\(\s*_?req\b/gm;
  return [...text.matchAll(re)].map((m) => ({ file, method: m[1], path: m[3], guard: m[4] }));
}

const key = (c: RouteCase) => `${c.file} ${c.method.toUpperCase()} ${c.path}`;
const fill = (p: string) => p
  .replace(/\(\*\)/g, '')
  .replace(/:(\w+)/g, (_m, name: string) =>
    /email/i.test(name) ? 'person%40corp.test' : /slug/i.test(name) ? 'google-workspace' : '3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b');

const all = mounted.filter((f) => !NOT_SESSION_ROUTERS[f]).flatMap(routesOf);
const checked = all.filter((c) => !MEMBER_ROUTERS[c.file] && !MEMBER_ROUTES[key(c)]);
const adminOnly = all.filter((c) => /requirePermission\(\s*'admin:full'/.test(c.guard));

/** The permission names a route's requirePermission(...) asks for. */
const permissionsAsked = (c: RouteCase): string[] => {
  const m = /requirePermission\(\s*(\[[^\]]*\]|'[^']+')/.exec(c.guard);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
};
const READER = new Set(SESSIONS['reader']);
const beyondReader = all.filter((c) => permissionsAsked(c).some((p) => !READER.has(p)));

async function appFor(file: string): Promise<Express> {
  const { default: router } = (await import(`../routes/${file.replace(/\.ts$/, '.js')}`)) as { default: Router };
  const app = express();
  app.use(express.json());
  app.use('/r', router);
  return app;
}
const apps = new Map<string, Promise<Express>>();
const app = (file: string) => {
  if (!apps.has(file)) apps.set(file, appFor(file));
  return apps.get(file)!;
};
const call = (a: Express, c: RouteCase, session: string) =>
  (request(a) as any)[c.method](`/r${fill(c.path)}`).set('Cookie', `session=${session}`).send({});

const { featureFlagsService } = await import('../services/feature-flags.service.js');
jest.spyOn(featureFlagsService, 'isEnabled').mockResolvedValue(true);

const TECHNICIAN = new Set(SESSIONS['technician']);
const isChange = (c: RouteCase) => c.method !== 'get';
const technicianRefused = all.filter((c) => {
  const asked = permissionsAsked(c);
  return asked.length > 0 && asked.some((p) => !TECHNICIAN.has(p));
});
const technicianChanges = all.filter((c) => {
  const asked = permissionsAsked(c);
  return isChange(c) && asked.length > 0 && asked.every((p) => TECHNICIAN.has(p));
});

// Load every router once before the first case, so no single case pays for the imports.
beforeAll(async () => {
  for (const file of new Set(all.map((c) => c.file))) await app(file);
}, 300_000);

describe('a member session', () => {
  it('finds the routers and routes', () => {
    expect(mounted.length).toBeGreaterThan(40);
    expect(checked.length).toBeGreaterThan(300);
    expect(adminOnly.length).toBeGreaterThan(30);
  });

  it('the allow-lists name only routes and routers that exist', () => {
    const keys = new Set(all.map(key));
    expect(Object.keys(MEMBER_ROUTES).filter((k) => !keys.has(k))).toEqual([]);
    expect(Object.keys({ ...MEMBER_ROUTERS, ...NOT_SESSION_ROUTERS }).filter((f) => !mounted.includes(f))).toEqual([]);
  });

  for (const c of checked) {
    it(`${key(c)}: refused (403)`, async () => {
      const res = await call(await app(c.file), c, 'member');
      expect(res.status).toBe(403);
    });
  }
});

describe('a session holding every permission but admin:full', () => {
  for (const c of adminOnly) {
    it(`${key(c)}: refused (403)`, async () => {
      const res = await call(await app(c.file), c, 'nearadmin');
      expect(res.status).toBe(403);
    });
  }
});

describe('a reader session (the reads, nothing else)', () => {
  it('finds the signature deploy among the routes it must refuse', () => {
    expect(beyondReader.map(key)).toContain('signature-sync.routes.ts POST /deploy');
  });

  for (const c of beyondReader) {
    it(`${key(c)}: refused without ${permissionsAsked(c).filter((p) => !READER.has(p)).join(', ')} (403)`, async () => {
      const res = await call(await app(c.file), c, 'reader');
      expect(res.status).toBe(403);
    });
  }

  it('cannot deploy signatures without signatures:write (403)', async () => {
    const deploy = beyondReader.find((c) => key(c) === 'signature-sync.routes.ts POST /deploy')!;
    const res = await call(await app(deploy.file), deploy, 'reader');
    expect(res.status).toBe(403);
  });
});

describe('a technician session', () => {
  it('holds no admin:full, accounts:write, passwords:write or offboarding', () => {
    for (const p of ['admin:full', 'accounts:write', 'passwords:write', 'people:offboard', 'roles:write', 'settings:write']) {
      expect([p, TECHNICIAN.has(p)]).toEqual([p, false]);
    }
  });

  it('changes only through the routes listed in TECHNICIAN_CHANGES', () => {
    const reached = technicianChanges.map(key).sort();
    expect(reached.filter((k) => !TECHNICIAN_CHANGES[k])).toEqual([]);
    expect(Object.keys(TECHNICIAN_CHANGES).filter((k) => !reached.includes(k))).toEqual([]);
  });

  it('is refused every route that needs admin:full', () => {
    expect(adminOnly.every((c) => technicianRefused.includes(c))).toBe(true);
  });

  for (const c of technicianRefused) {
    it(`${key(c)}: refused without ${permissionsAsked(c).filter((p) => !TECHNICIAN.has(p)).join(', ')} (403)`, async () => {
      const res = await call(await app(c.file), c, 'technician');
      expect(res.status).toBe(403);
    });
  }
});
