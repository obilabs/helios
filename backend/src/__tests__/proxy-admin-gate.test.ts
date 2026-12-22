/**
 * The API proxies are for administrators.
 *
 * `/api/v1/google/*` and `/api/v1/microsoft/graph/*` act with the organization's
 * delegated authority, so who may call them is one rule
 * (utils/proxy-access.ts), applied by a gate on every proxy route
 * (middleware/proxy-admin-gate.ts):
 *
 *   - a signed-in person must be an administrator, whether relay rules are
 *     enforced or not;
 *   - an API key with the `admin` permission is treated as an administrator;
 *   - an API key without it is refused while enforcement is off, and while
 *     enforcement is on the relay rules and the key's own permissions decide.
 *
 * Three layers are tested here:
 *   1. the rule itself, as a table;
 *   2. real requests through both proxy routers, everything external mocked,
 *      asserting that a refused request is a 403 in core's error shape,
 *      reaches nothing upstream, and is written to the audit trail;
 *   3. coverage: every route either proxy registers carries the gate. A new
 *      proxy route without it fails here.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { auditWritesFor, isAuditWrite, type AuditWrite } from './helpers/audit-writes.js';

// ---- mocks (registered before the dynamic imports) ----

type QueryResult = { rows: any[] };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery },
}));

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// The session the "browser" holds for the current case, or null (signed out).
// isAdmin is derived from the role exactly as middleware/auth.ts derives it.
let sessionRole: string | null = null;
const { isAdminRole } = await import('../utils/roles.js');
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, res: any, next: any) => {
    if (!sessionRole) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    req.user = {
      userId: 'user-1',
      email: `${sessionRole}@corp.test`,
      role: sessionRole,
      organizationId: 'org-1',
      isAdmin: isAdminRole(sessionRole),
      permissions: isAdminRole(sessionRole) ? ['admin:full'] : ['ai:write'],
      isEmployee: true,
    };
    // What middleware/auth.ts records for a session.
    req.auditActor = { actorType: 'account', actorId: req.user.userId, actorEmail: req.user.email };
    next();
  },
}));

jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  decodeServiceAccountKey: jest.fn(() => ({
    client_email: 'sa@helios-test.iam.gserviceaccount.com',
    private_key: 'FAKE-PRIVATE-KEY',
  })),
}));

jest.unstable_mockModule('../services/telemetry.service.js', () => ({
  telemetryService: { trackApiCall: jest.fn() },
}));

const mockIsEnabled = jest.fn<(key: string) => Promise<boolean>>();
jest.unstable_mockModule('../services/feature-flags.service.js', () => ({
  featureFlagsService: { isEnabled: mockIsEnabled },
}));

jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: {
    listGoogleWorkspaceDomains: jest.fn(async () => ({ success: true, domains: [] })),
  },
}));

// The Microsoft proxy decrypts its stored client secret through this service.
// No case here reaches that point with credentials present.
jest.unstable_mockModule('../services/encryption.service.js', () => ({
  encryptionService: { decrypt: jest.fn(() => 'unused') },
}));

const mockSign = jest.fn<(payload: any, key: any, options?: any) => string>(() => 'signed-jwt');
jest.unstable_mockModule('jsonwebtoken', () => ({
  default: { sign: mockSign },
}));

const mockAxiosForward = jest.fn<(config: any) => Promise<any>>();
const mockAxiosPost = jest.fn<(url: string, body: any) => Promise<any>>();
jest.unstable_mockModule('axios', () => ({
  default: Object.assign((config: any): Promise<any> => mockAxiosForward(config), {
    post: mockAxiosPost,
  }),
}));

const { default: googleProxyRouter } = await import('../middleware/transparent-proxy.js');
const { default: microsoftProxyRouter, GRAPH_KEY_REFUSED } = await import(
  '../middleware/microsoft-transparent-proxy.js'
);
const { isProxyAdminGate } = await import('../middleware/proxy-admin-gate.js');
const { proxyCallerAllowed, PROXY_ADMIN_REQUIRED } = await import('../utils/proxy-access.js');
const { enforceRelayAuthorization } = await import('../services/relay/enforce.js');

// ---- helpers ----

type KeyPermissions = string[] | null;

/** Relay switched on for the org, with one rule: directory users may be read. */
function primeDb(): void {
  mockQuery.mockImplementation(async (text: string) => {
    if (isAuditWrite(text)) return { rows: [{ id: 'audit-1' }] };
    if (text.includes('FROM gw_credentials')) {
      return {
        rows: [{ service_account_key: 'encrypted', admin_email: 'admin@corp.test', domain: 'corp.test' }],
      };
    }
    if (text.includes('FROM relay_config')) {
      return { rows: [{ relay_enabled: true, writes_enabled: false }] };
    }
    if (text.includes('FROM relay_rules')) {
      return {
        rows: [
          {
            id: 'rule-users-read',
            effect: 'allow',
            match_pattern: 'admin.directory.users:GET',
            subject_allow_privileged: false,
            subject_org_units: null,
            expires_at: null,
          },
        ],
      };
    }
    return { rows: [] };
  });
}

/**
 * The app as index.ts builds it for these routes: the API-key middleware runs
 * first and, for a valid key, attaches it to the request. `keyPermissions`
 * stands in for a key that middleware accepted.
 */
function buildApp(keyPermissions: KeyPermissions): Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (keyPermissions) {
      req.apiKey = {
        id: 'key-1',
        name: 'Test key',
        type: 'service',
        organizationId: 'org-1',
        permissions: keyPermissions,
      };
    }
    next();
  });
  app.use(googleProxyRouter);
  app.use(microsoftProxyRouter);
  return app;
}

function upstreamCalls(): number {
  return mockSign.mock.calls.length + mockAxiosPost.mock.calls.length + mockAxiosForward.mock.calls.length;
}

/** The outcome row that closes the request (lib/proxy-audit.ts), in the old shape. */
function auditOutcome(): Record<string, any> | null {
  const row = auditWritesFor(mockQuery.mock.calls, /^(google_api|microsoft_graph)\.\w+$/)[0];
  return row
    ? { status: row.outcome, statusCode: row.after?.status_code, error: row.context.error, relayDecision: row.after?.relay_decision }
    : null;
}

/** The rows written before the call is sent. */
function auditInserts(): AuditWrite[] {
  return auditWritesFor(mockQuery.mock.calls, /\.requested$/);
}

function expectStandardRefusal(res: request.Response): void {
  expect(res.status).toBe(403);
  expect(res.body).toEqual({
    error: { code: 'forbidden', message: 'Administrator access is required to use the API proxy.' },
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  sessionRole = null;
  mockAxiosPost.mockResolvedValue({ data: { access_token: 'fake-token', expires_in: 3600 } });
  mockAxiosForward.mockResolvedValue({ status: 200, data: { ok: true }, headers: {} });
  primeDb();
});

// ---------------------------------------------------------------------------
// 1. The rule
// ---------------------------------------------------------------------------

describe('the rule: who may use a proxy', () => {
  const cases: Array<[string, { role: string; viaApiKey: boolean }, boolean, boolean]> = [
    // label, caller, enforcement off, enforcement on
    ['session: admin', { role: 'admin', viaApiKey: false }, true, true],
    ['session: super_admin', { role: 'super_admin', viaApiKey: false }, true, true],
    ['session: manager', { role: 'manager', viaApiKey: false }, false, false],
    ['session: user', { role: 'user', viaApiKey: false }, false, false],
    ['key with the admin permission', { role: 'admin', viaApiKey: true }, true, true],
    ['key without the admin permission', { role: 'service', viaApiKey: true }, false, true],
  ];

  it.each(cases)('%s', (_label, caller, whenOff, whenOn) => {
    expect(proxyCallerAllowed(caller, false)).toBe(whenOff);
    expect(proxyCallerAllowed(caller, true)).toBe(whenOn);
  });

  it('refuses a caller with no role', () => {
    expect(proxyCallerAllowed({ role: undefined, viaApiKey: false }, true)).toBe(false);
    expect(proxyCallerAllowed({ role: null, viaApiKey: false }, false)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Real requests through the Google proxy
// ---------------------------------------------------------------------------

const USERS = '/api/v1/google/admin/directory/v1/users';
const GROUPS = '/api/v1/google/admin/directory/v1/groups';
const VACATION = '/api/v1/google/gmail/v1/users/someone.else@corp.test/settings/vacation';

type Outcome =
  | 'forwarded'
  /** Refused by the administrator gate. */
  | 'admin-required'
  /** Let through the gate, then refused by the relay rules. */
  | 'relay-denied';

interface AccessCase {
  label: string;
  session: string | null;
  key: KeyPermissions;
  off: Outcome;
  on: Outcome;
}

const ACCESS_CASES: AccessCase[] = [
  { label: 'session, admin', session: 'admin', key: null, off: 'forwarded', on: 'forwarded' },
  { label: 'session, super_admin', session: 'super_admin', key: null, off: 'forwarded', on: 'forwarded' },
  { label: 'session, manager', session: 'manager', key: null, off: 'admin-required', on: 'admin-required' },
  { label: 'session, user', session: 'user', key: null, off: 'admin-required', on: 'admin-required' },
  { label: 'key with admin:full', session: null, key: ['admin:full'], off: 'forwarded', on: 'forwarded' },
  {
    // The relay's own vocabulary: the key's permissions are its ceiling.
    label: 'key without admin, issued the matching relay pattern',
    session: null,
    key: ['admin.directory.users:GET'],
    off: 'admin-required',
    on: 'forwarded',
  },
  {
    // A name Settings > Advanced once issued. Not a relay pattern, so the
    // relay's ceiling refuses it even with an allow rule in place.
    label: 'key without admin, issued users:read', // vocabulary-allow: the retired name, quoted to refuse it
    session: null,
    key: ['users:read'], // vocabulary-allow: the retired name, quoted to refuse it
    off: 'admin-required',
    on: 'relay-denied',
  },
  { label: 'key with no permissions', session: null, key: [], off: 'admin-required', on: 'relay-denied' },
];

describe.each([
  ['off', false],
  ['on', true],
] as Array<[string, boolean]>)('Google proxy, relay enforcement %s', (state, enforcing) => {
  beforeEach(() => {
    mockIsEnabled.mockResolvedValue(enforcing);
  });

  it.each(ACCESS_CASES)('$label', async (c) => {
    sessionRole = c.session;
    const expected = enforcing ? c.on : c.off;
    const res = await request(buildApp(c.key)).get(USERS);

    if (expected === 'forwarded') {
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(mockAxiosForward).toHaveBeenCalledTimes(1);
      return;
    }

    expect(upstreamCalls()).toBe(0);
    expect(auditInserts()).toHaveLength(1);
    const outcome = auditOutcome();
    expect(outcome).toMatchObject({ status: 'failure', statusCode: 403 });

    if (expected === 'admin-required') {
      expectStandardRefusal(res);
      expect(outcome!.error).toBe(`access-denied: ${PROXY_ADMIN_REQUIRED}`);
    } else {
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({ code: 'relay_denied', details: { reason: 'ceiling-exceeded' } });
      expect(outcome!.error).toBe('relay-denied: ceiling-exceeded');
    }
  });

  it(`a user is refused directory and mailbox-settings reads (${state})`, async () => {
    sessionRole = 'user';
    for (const path of [USERS, GROUPS, VACATION]) {
      expectStandardRefusal(await request(buildApp(null)).get(path));
    }
    expect(upstreamCalls()).toBe(0);
  });

  it(`a user is refused every method, batches and impersonation (${state})`, async () => {
    sessionRole = 'user';
    const app = buildApp(null);
    expectStandardRefusal(await request(app).post(USERS).send({ primaryEmail: 'x@corp.test' }));
    expectStandardRefusal(await request(app).put(`${USERS}/x@corp.test`).send({}));
    expectStandardRefusal(await request(app).patch(`${USERS}/x@corp.test`).send({ suspended: true }));
    expectStandardRefusal(await request(app).delete(`${USERS}/x@corp.test`));
    expectStandardRefusal(await request(app).post('/api/v1/google/batch/admin/directory_v1').send({}));
    expectStandardRefusal(
      await request(app).get(VACATION).set('X-Impersonate-User', 'someone.else@corp.test'),
    );
    expect(upstreamCalls()).toBe(0);
  });

  it(`records who was refused, what they asked for and who they asked to act as (${state})`, async () => {
    sessionRole = 'manager';
    await request(buildApp(null)).get(VACATION).set('X-Impersonate-User', 'someone.else@corp.test');
    const [insert] = auditInserts();
    // The session's account (its test ids are not uuids, so only the email
    // reaches the row), the Google path and the person asked for.
    expect(insert.actorType).toBe('account');
    expect(insert.actorEmail).toBe('manager@corp.test');
    expect(insert.action).toBe('google_api.get.requested');
    expect(insert.targetId).toBe('gmail/v1/users/someone.else@corp.test/settings/vacation');
    expect(insert.after!.impersonated_subject).toBe('someone.else@corp.test');
  });

  it(`a signed-out caller is asked to sign in, not refused as a non-administrator (${state})`, async () => {
    const res = await request(buildApp(null)).get(USERS);
    expect(res.status).toBe(401);
    expect(upstreamCalls()).toBe(0);
  });
});

describe('Google proxy: the refusal does not depend on the audit write', () => {
  it('still refuses when the audit trail cannot be written', async () => {
    mockIsEnabled.mockResolvedValue(false);
    sessionRole = 'user';
    mockQuery.mockRejectedValue(new Error('database unavailable'));
    expectStandardRefusal(await request(buildApp(null)).get(USERS));
    expect(upstreamCalls()).toBe(0);
  });

  it('answers 500, forwarding nothing, when the enforcement state cannot be read', async () => {
    mockIsEnabled.mockRejectedValue(new Error('flags unavailable'));
    const res = await request(buildApp(['users:read'])).get(USERS); // vocabulary-allow: the retired name, quoted to refuse it
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
    expect(upstreamCalls()).toBe(0);
  });
});

describe('relay seam: nothing passes through on the switch alone', () => {
  const base = {
    organizationId: 'org-1',
    path: 'admin/directory/v1/users',
    method: 'GET',
  };

  it('enforcement off: an administrator passes through', async () => {
    mockIsEnabled.mockResolvedValue(false);
    const verdict = await enforceRelayAuthorization({ ...base, caller: { isAdmin: true, patterns: [] } });
    expect(verdict).toEqual({ mode: 'passthrough' });
  });

  it('enforcement off: anyone else is refused, even holding a matching pattern', async () => {
    mockIsEnabled.mockResolvedValue(false);
    const verdict = await enforceRelayAuthorization({
      ...base,
      caller: { isAdmin: false, patterns: ['admin.directory.users:GET', '*'] },
    });
    expect(verdict).toMatchObject({
      mode: 'deny',
      reason: PROXY_ADMIN_REQUIRED,
      audit: { enforced: false, allowed: false, reason: PROXY_ADMIN_REQUIRED },
    });
  });
});

// ---------------------------------------------------------------------------
// 2b. Real requests through the Microsoft Graph proxy (no relay rules there)
// ---------------------------------------------------------------------------

describe.each([
  ['off', false],
  ['on', true],
] as Array<[string, boolean]>)('Microsoft Graph proxy, relay enforcement %s', (_state, enforcing) => {
  const GRAPH_USERS = '/api/v1/microsoft/graph/v1.0/users';

  beforeEach(() => {
    mockIsEnabled.mockResolvedValue(enforcing);
  });

  // Microsoft 365 is not connected in these cases, so a caller who gets past
  // the gate is told so (400) and nothing is sent to Microsoft.
  // The Graph proxy takes a signed-in session only: every API key is
  // refused before the administrator gate, whatever it holds.
  const cases: Array<[string, string | null, KeyPermissions, 'past-gate' | 'refused' | 'key-refused']> = [
    ['session, admin', 'admin', null, 'past-gate'],
    ['session, manager', 'manager', null, 'refused'],
    ['session, user', 'user', null, 'refused'],
    ['key with admin:full', null, ['admin:full'], 'key-refused'],
    ['key with a bare "admin", which is not a scope', null, ['admin'], 'key-refused'],
    ['key without admin', null, ['admin.directory.users:GET'], 'key-refused'],
    ['key issued users:read', null, ['users:read'], 'key-refused'], // vocabulary-allow: the retired name, quoted to refuse it
  ];

  it.each(cases)('%s', async (_label, session, key, expected) => {
    sessionRole = session;
    const res = await request(buildApp(key)).get(GRAPH_USERS);
    if (expected === 'past-gate') {
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/Microsoft 365 not configured/);
      return;
    }
    if (expected === 'key-refused') {
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: { code: 'forbidden', message: GRAPH_KEY_REFUSED } });
      expect(auditOutcome()).toMatchObject({ status: 'failure', statusCode: 403, error: `access-denied: ${GRAPH_KEY_REFUSED}` });
      expect(upstreamCalls()).toBe(0);
      return;
    }
    expectStandardRefusal(res);
    expect(auditOutcome()).toMatchObject({
      status: 'failure',
      statusCode: 403,
      error: `access-denied: ${PROXY_ADMIN_REQUIRED}`,
    });
    const [insert] = auditInserts();
    expect(insert.action).toBe('microsoft_graph.get.requested');
    expect(upstreamCalls()).toBe(0);
  });

  it('a user is refused every method', async () => {
    sessionRole = 'user';
    const app = buildApp(null);
    expectStandardRefusal(await request(app).post(GRAPH_USERS).send({}));
    expectStandardRefusal(await request(app).patch(`${GRAPH_USERS}/x`).send({}));
    expectStandardRefusal(await request(app).delete(`${GRAPH_USERS}/x`));
  });
});

// ---------------------------------------------------------------------------
// 3. Coverage: every proxy route carries the gate
// ---------------------------------------------------------------------------

describe('every route a proxy registers carries the administrator gate', () => {
  const routers: Array<[string, any]> = [
    ['middleware/transparent-proxy.ts', googleProxyRouter],
    ['middleware/microsoft-transparent-proxy.ts', microsoftProxyRouter],
  ];

  it.each(routers)('%s', (_file, router) => {
    const layers: any[] = router.stack;
    // Guards against a silent pass if the router is ever empty.
    expect(layers.length).toBeGreaterThan(0);

    for (const layer of layers) {
      // A proxy router registers routes only. Router-level middleware
      // (router.use) could answer a request before any gate, so it is refused
      // here rather than analysed.
      expect(layer.route).toBeDefined();

      const handlers: unknown[] = layer.route.stack.map((s: any) => s.handle);
      const gateAt = handlers.findIndex((h) => isProxyAdminGate(h));
      const description = `${Object.keys(layer.route.methods).join(',')} ${layer.route.path}`;

      // The gate is present...
      expect({ route: description, gated: gateAt !== -1 }).toEqual({ route: description, gated: true });
      // ...after authentication (it needs req.user) and before the handler
      // that talks to the provider, which is last.
      expect(gateAt).toBeGreaterThan(0);
      expect(gateAt).toBeLessThan(handlers.length - 1);
    }
  });
});
