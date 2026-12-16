/**
 * Route Authorization Coverage — a permission on every org-wide route.
 *
 * WHY THIS EXISTS
 * ---------------
 * route-auth-coverage.test.ts proves every route is AUTHENTICATED. That is not
 * enough: a router that only runs `authenticateToken` lets every signed-in user,
 * whatever their role, run the handler. Routes that change organization-wide
 * state (users, groups, lifecycle actions, bulk jobs, credentials, settings)
 * must also require a permission (roles hold permissions; admin:full holds
 * them all).
 *
 * WHAT THIS TESTS (source analysis, no build / DB / network)
 * ----------------------------------------------------------
 * For every router mounted in index.ts:
 *   1. every POST / PUT / PATCH / DELETE route carries `requirePermission(...)`
 *      (middleware/require-permission.ts, the one route guard), on the route
 *      or via `router.use(requirePermission(...))`, OR it is in
 *      NON_ADMIN_MUTATIONS / SELF_SERVICE_ROUTERS below with the reason it is
 *      legitimately open without one;
 *   2. every route in ADMIN_ONLY_READS (sensitive org-wide GETs) carries a
 *      permission;
 *   3. route definitions use the `router.METHOD('path', ...)` form at column 0,
 *      so nothing escapes the analysis;
 *   4. the allowlists contain no stale entries.
 *
 * Behavioural 403 checks for a sample of these routes live in
 * route-authorization.behaviour.test.ts.
 *
 * WHEN THIS FAILS
 * ---------------
 * You added a mutating route without `requirePermission`. Add it. If anyone
 * genuinely need the route (self-service, assignee workflow), add an entry to
 * NON_ADMIN_MUTATIONS explaining why, and make sure the handler itself limits
 * what the caller can touch. Do not loosen the matcher.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROUTES_DIR = join(HERE, '..', 'routes');
const INDEX_TS = join(HERE, '..', 'api-mount.ts');

const ADMIN_GUARD = /\brequirePermission\(/;
const ROUTER_LEVEL_ADMIN = /^router\.use\(\s*requirePermission\(/m;
const ROUTE_DEF = /^router\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]*)\2/;
const INDENTED_ROUTE_DEF = /^\s+router\.(get|post|put|patch|delete)\(/;

/**
 * Whole routers whose every route acts only on the caller (or is pre-session
 * / separately authenticated). Their handlers derive the target from the
 * session, never from a path/body id.
 */
const SELF_SERVICE_ROUTERS: Record<string, string> = {
  'auth.routes.ts': 'Login/logout/password setup — runs before or for the caller\'s own session.',
  'me.routes.ts': 'Caller\'s own profile, media, privacy and preferences (req.user.userId).',
  'user-preferences.routes.ts': 'Caller\'s own UI preferences.',
  'user.routes.ts': 'Caller\'s own account (change own password).',
  'mtp.routes.ts': 'Authenticated by the MTP pairing key (router.use(authenticateMtpPairing)), not a user session.',
};

/**
 * Individual mutating routes that are deliberately NOT admin-only. Key format:
 * "<file> <METHOD> <path>". Each needs a reason, and the handler must scope the
 * action itself.
 */
const NON_ADMIN_MUTATIONS: Record<string, string> = {
  'organization.routes.ts POST /setup':
    'First-run bootstrap: public, but requires the one-time setup token and is closed (409) once an organization exists.',
  'custom-fields.routes.ts PUT /user/:userId':
    'A user may update their own custom field values; anyone else needs people:write and the target rule (checked in the handler).',
  'dashboard.routes.ts PUT /widgets': 'Caller\'s own dashboard layout (keyed by req.user.userId).',
  'lifecycle.routes.ts POST /tasks/:id/complete': 'The task\'s assignee, or lifecycle:write (taskForCaller in the handler).',
  'lifecycle.routes.ts POST /tasks/:id/skip': 'The task\'s assignee, or lifecycle:write (taskForCaller in the handler).',
  'lifecycle.routes.ts POST /tasks/:id/start': 'The task\'s assignee, or lifecycle:write (taskForCaller in the handler).',
  'training.routes.ts POST /progress/:contentId/start': 'Caller\'s own training progress.',
  'training.routes.ts POST /progress/:contentId/update': 'Caller\'s own training progress.',
  'training.routes.ts POST /progress/:contentId/complete': 'Caller\'s own training progress.',
  'training.routes.ts POST /progress/:contentId/acknowledge': 'Caller\'s own training acknowledgement.',
  'training.routes.ts POST /progress/:contentId/submit-quiz': 'Caller\'s own quiz submission.',
};

/** Org-wide sensitive reads that must be admin-only. */
const ADMIN_ONLY_READS: string[] = [
  'organization.routes.ts GET /users/export',
  'organization.routes.ts GET /users/:userId/email-settings',
  'organization.routes.ts GET /users/:userId/snapshots',
  'organization.routes.ts GET /users/:userId/google-license',
  'organization.routes.ts GET /delegations',
  'audit-logs.routes.ts GET /',
  'audit-logs.routes.ts GET /export',
  'google-sign-in-settings.routes.ts GET /',
  'dashboard.routes.ts GET /stats',
  'dashboard.routes.ts GET /activity',
  'dashboard.routes.ts GET /alerts',
  'email-security.routes.ts GET /status',
  'email-security.routes.ts GET /searches',
  'email-security.routes.ts GET /searches/:id',
  'login-activity.routes.ts GET /',
  'login-activity.routes.ts GET /map',
  'login-activity.routes.ts GET /stats',
  'bulk-operations.routes.ts GET /history',
  'bulk-operations.routes.ts GET /status/:id',
  'api-keys.routes.ts GET /',
  'external-sharing.routes.ts GET /summary',
  'microsoft.routes.ts GET /migration/plan',
  'relay.routes.ts GET /config',
  'initial-passwords.routes.ts GET /:email',
  // Names the Cloud project, service account and delegated admin (2026-12-01).
  'google-workspace.routes.ts GET /module-status/:organizationId',
  'email-settings.routes.ts GET /',
  'email-settings.routes.ts GET /attempts',
  'email-settings.routes.ts GET /queue',
  // Org-wide reads a regular user could call before 2026-12-02 (non-admin sweep).
  'security.routes.ts GET /2fa-status',
  'security.routes.ts GET /unified-2fa',
  'security.routes.ts GET /unified-2fa/:email',
  'security.routes.ts GET /2fa-status/:email',
  'security.routes.ts GET /oauth-apps',
  'security.routes.ts GET /oauth-apps/:clientId/users',
  'security-events.routes.ts GET /',
  'google-workspace.routes.ts GET /users',
  'google-workspace.routes.ts GET /delegation-info',
  'google-workspace.routes.ts GET /organization-stats/:organizationId',
  'google-workspace.routes.ts GET /cached-users/:organizationId',
  'google-workspace.routes.ts GET /org-units/:organizationId',
  'google-workspace.routes.ts GET /groups/:organizationId',
  'google-workspace.routes.ts GET /groups/:groupId/members',
  'google-workspace.routes.ts GET /resources/buildings/:organizationId',
  'google-workspace.routes.ts GET /resources/calendars/:organizationId',
  'google-workspace.routes.ts GET /calendar/acl/:organizationId/:calendarId',
  'organization.routes.ts GET /users/:userId/activity',
  'organization.routes.ts GET /users/:userId',
  'organization.routes.ts GET /users/:userId/groups',
  'organization.routes.ts GET /admins',
  'organization.routes.ts GET /stats',
  'organization.routes.ts GET /users/stats',
  'organization.routes.ts GET /users/count',
  'organization.routes.ts GET /sync-settings',
  'organization.routes.ts GET /license-limits',
  'organization.routes.ts GET /users/validate-delegate',
  'modules.routes.ts GET /google-workspace/users',
  'licenses.routes.ts GET /',
  'licenses.routes.ts GET /:id',
  'licenses.routes.ts GET /:productId/:skuId/users',
  'automation.routes.ts GET /conditions',
  'automation.routes.ts GET /conditions/:id',
  'automation.routes.ts GET /conditions/:id/usage',
  'automation.routes.ts GET /rules',
  'automation.routes.ts GET /rules/:id',
  'automation.routes.ts GET /facts',
  'lifecycle.routes.ts GET /scheduled-actions',
  'lifecycle.routes.ts GET /scheduled-actions/pending-approval',
  'lifecycle.routes.ts GET /scheduled-actions/:id',
  'lifecycle.routes.ts GET /logs',
  'lifecycle.routes.ts GET /logs/errors',
  'lifecycle.routes.ts GET /actions/:id/summary',
  'lifecycle.routes.ts GET /dashboard/metrics',
  'lifecycle.routes.ts GET /dashboard/active-onboardings',
  'lifecycle.routes.ts GET /dashboard/attention',
  'access-groups.routes.ts GET /',
  'access-groups.routes.ts GET /:id',
  'access-groups.routes.ts GET /:id/rules',
  'access-groups.routes.ts GET /:id/sync/status',
];

interface RouteDef {
  file: string;
  method: string;
  path: string;
  line: number;
  adminGuarded: boolean;
}

const indexSource = readFileSync(INDEX_TS, 'utf8');

function isMounted(file: string): boolean {
  const needle = `routes/${file.replace(/\.ts$/, '')}.js`;
  return indexSource.split('\n').some((line) => {
    const t = line.trim();
    return !t.startsWith('//') && !t.startsWith('*') && line.includes(needle);
  });
}

function parseRoutes(file: string): { routes: RouteDef[]; indented: number[] } {
  const source = readFileSync(join(ROUTES_DIR, file), 'utf8');
  const lines = source.split('\n');
  const routerLevel = ROUTER_LEVEL_ADMIN.test(source);
  const routes: RouteDef[] = [];
  const indented: number[] = [];
  lines.forEach((line, i) => {
    if (INDENTED_ROUTE_DEF.test(line)) indented.push(i + 1);
    const m = line.match(ROUTE_DEF);
    if (!m) return;
    // The middleware chain is everything before the handler function starts.
    const head = lines
      .slice(i, i + 12)
      .join('\n')
      .split(/async\s*\(|\(\s*req\b|asyncHandler\(/)[0];
    routes.push({
      file,
      method: m[1].toUpperCase(),
      path: m[3],
      line: i + 1,
      adminGuarded: routerLevel || ADMIN_GUARD.test(head),
    });
  });
  return { routes, indented };
}

const mountedFiles = readdirSync(ROUTES_DIR)
  .filter((f) => f.endsWith('.routes.ts'))
  .filter(isMounted);

const parsed = new Map(mountedFiles.map((f) => [f, parseRoutes(f)]));
const allRoutes = [...parsed.values()].flatMap((p) => p.routes);
const key = (r: RouteDef) => `${r.file} ${r.method} ${r.path}`;

describe('Route authorization coverage (a permission on org-wide routes)', () => {
  it('found mounted routers and routes to analyse', () => {
    expect(mountedFiles.length).toBeGreaterThan(40);
    expect(allRoutes.length).toBeGreaterThan(300);
  });

  it('route definitions are all at column 0 (nothing escapes the analysis)', () => {
    const offenders = [...parsed.entries()]
      .filter(([, p]) => p.indented.length > 0)
      .map(([f, p]) => `${f}: lines ${p.indented.join(', ')}`);
    expect(offenders).toEqual([]);
  });

  describe('every mutating route requires a permission or is an allowlisted exception', () => {
    for (const file of mountedFiles) {
      it(file, () => {
        if (SELF_SERVICE_ROUTERS[file]) return;
        const gaps = parsed
          .get(file)!
          .routes.filter((r) => r.method !== 'GET' && !r.adminGuarded && !NON_ADMIN_MUTATIONS[key(r)])
          .map((r) => `    line ${r.line}: ${r.method} ${r.path}`);
        if (gaps.length > 0) {
          throw new Error(
            `${file} has ${gaps.length} mutating route(s) without a permission:\n${gaps.join('\n')}\n\n` +
              '  Add requirePermission(...) (middleware/require-permission.ts), or — if anyone legitimately needs it — ' +
              'add "<file> <METHOD> <path>" to NON_ADMIN_MUTATIONS with the reason.',
          );
        }
      });
    }
  });

  it('sensitive org-wide reads require a permission', () => {
    const byKey = new Map(allRoutes.map((r) => [key(r), r]));
    const problems = ADMIN_ONLY_READS.flatMap((k) => {
      const r = byKey.get(k);
      if (!r) return [`${k}: route not found (renamed? update ADMIN_ONLY_READS)`];
      return r.adminGuarded ? [] : [`${k}: no requirePermission`];
    });
    expect(problems).toEqual([]);
  });

  it('allowlists have no stale entries', () => {
    const byKey = new Map(allRoutes.map((r) => [key(r), r]));
    const stale: string[] = [];
    for (const k of Object.keys(NON_ADMIN_MUTATIONS)) {
      const r = byKey.get(k);
      if (!r) stale.push(`${k}: route no longer exists`);
      else if (r.adminGuarded) stale.push(`${k}: now has a permission — remove it from NON_ADMIN_MUTATIONS`);
    }
    for (const file of Object.keys(SELF_SERVICE_ROUTERS)) {
      if (!mountedFiles.includes(file)) stale.push(`${file}: not a mounted router`);
    }
    expect(stale).toEqual([]);
  });
});
