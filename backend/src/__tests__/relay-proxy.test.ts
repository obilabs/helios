/**
 * Integration tests for the transparent proxy WITH relay enforcement wired in
 * (middleware/transparent-proxy.ts + services/relay/enforce.ts), everything
 * external mocked: database, feature flags, Google credentials, axios, JWT.
 *
 * What matters here:
 *   - flag OFF  => byte-identical legacy behavior: request forwards, JWT is
 *     minted with the legacy BROAD scopes (the safety guarantee)
 *   - flag ON   => a deny returns 403 and NOTHING reaches Google (no token
 *     exchange, no forward), and the denial is audited
 *   - flag ON + allow => forwards with ONLY the minimal scopes minted
 *   - batches route through deny-on-unparseable batch authorization
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';
import { auditWritesFor, isAuditWrite } from './helpers/audit-writes.js';

// ---- mocks (must be registered before the dynamic import) ----

type QueryResult = { rows: any[] };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
// The target rule is tested on its own (helpers/target-rule.ts).
// No account here is one Helios has linked.
jest.unstable_mockModule('../lib/account-guard.js', () => ({ ...targetRuleAllowsAll, linkedAccounts: async () => new Map<string, string[]>() }));
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery },
}));

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = {
      userId: 'user-1',
      email: 'admin@corp.test',
      role: 'admin', permissions: ['admin:full'],
      organizationId: 'org-1',
      isAdmin: true,
      isEmployee: true,
    };
    next();
  },
}));

jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  decodeServiceAccountKey: jest.fn<(stored: unknown) => { client_email: string; private_key: string }>(
    () => ({
      client_email: 'sa@helios-test.iam.gserviceaccount.com',
      private_key: 'FAKE-PRIVATE-KEY',
    }),
  ),
}));

const mockTrackApiCall = jest.fn();
jest.unstable_mockModule('../services/telemetry.service.js', () => ({
  telemetryService: { trackApiCall: mockTrackApiCall },
}));

const mockIsEnabled = jest.fn<(key: string) => Promise<boolean>>();
jest.unstable_mockModule('../services/feature-flags.service.js', () => ({
  featureFlagsService: { isEnabled: mockIsEnabled },
}));

// transparent-proxy imports this for the multi-domain impersonation guard. These
// tests use admin context (no X-Impersonate-User), so it is never called — a
// minimal stub keeps the module graph resolvable.
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { listGoogleWorkspaceDomains: jest.fn() },
}));

const mockSign = jest.fn<(payload: any, key: any, options?: any) => string>(() => 'signed-jwt');
jest.unstable_mockModule('jsonwebtoken', () => ({
  default: { sign: mockSign },
}));

// axios is used both as axios(config) [the forward] and axios.post [the token
// exchange]; the mock must be callable and carry .post.
const mockAxiosForward = jest.fn<(config: any) => Promise<any>>();
const mockAxiosPost = jest.fn<(url: string, body: any) => Promise<any>>();
jest.unstable_mockModule('axios', () => ({
  default: Object.assign(
    (config: any): Promise<any> => mockAxiosForward(config),
    { post: mockAxiosPost },
  ),
}));

const { default: transparentProxyRouter } = await import('../middleware/transparent-proxy.js');
const { REQUIRED_SCOPES } = await import('../config/google-scopes.js');

// ---- fixtures ----

// Flag OFF mints the MINIMAL scopes for the path (per-call minting, Phase 02
// scope contract). It used to mint the full REQUIRED_SCOPES list, which made
// any addition to that list a blanket 401 for every connected tenant.
// Reads mint the same contract scope as writes: DWD matches strings exactly,
// so a readonly variant would be refused by a tenant that authorised the full one.
const FLAG_OFF_USERS_READ = 'https://www.googleapis.com/auth/admin.directory.user';
const FLAG_OFF_USERS_WRITE = 'https://www.googleapis.com/auth/admin.directory.user';

const READONLY_USER_SCOPE = 'https://www.googleapis.com/auth/admin.directory.user.readonly';

interface RuleRow {
  id: string;
  effect: 'allow' | 'deny';
  match_pattern: string;
}

function toDbRow(r: RuleRow): Record<string, unknown> {
  return {
    subject_allow_privileged: false,
    subject_org_units: null,
    expires_at: null,
    ...r,
  };
}

function primeDb(opts: {
  config?: { relay_enabled: boolean; writes_enabled: boolean } | null;
  rules?: RuleRow[];
}): void {
  mockQuery.mockImplementation(async (text: string) => {
    if (isAuditWrite(text)) return { rows: [{ id: 'audit-1' }] };
    if (text.includes('FROM gw_credentials')) {
      return { rows: [{ service_account_key: 'encrypted', admin_email: 'admin@corp.test' }] };
    }
    if (text.includes('FROM relay_config')) return { rows: opts.config ? [opts.config] : [] };
    if (text.includes('FROM relay_rules')) {
      return { rows: (opts.rules ?? []).map(toDbRow) };
    }
    return { rows: [] };
  });
}

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  // Deliver multipart/mixed batch bodies as raw strings so the batch
  // authorization path can parse them (mirrors what a raw-body capture
  // middleware would provide in production).
  app.use(express.text({ type: 'multipart/mixed' }));
  app.use(transparentProxyRouter);
  return app;
}

/** The scope string minted into the Google JWT on the last sign call. */
function lastMintedScope(): string {
  expect(mockSign).toHaveBeenCalled();
  const payload = mockSign.mock.calls[mockSign.mock.calls.length - 1][0] as any;
  return payload.scope;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAxiosPost.mockResolvedValue({ data: { access_token: 'fake-token', expires_in: 3600 } });
  mockAxiosForward.mockResolvedValue({ status: 200, data: { ok: true }, headers: {} });
  primeDb({ config: null, rules: [] });
});

describe('feature flag OFF — behavior identical to the legacy proxy', () => {
  beforeEach(() => {
    mockIsEnabled.mockResolvedValue(false);
  });

  it('forwards a GET to Google and mints only the scope that path needs', async () => {
    const res = await request(buildApp()).get('/api/v1/google/admin/directory/v1/users').expect(200);
    expect(res.body).toEqual({ ok: true });
    expect(mockAxiosPost).toHaveBeenCalledTimes(1); // token exchange happened
    expect(mockAxiosForward).toHaveBeenCalledTimes(1); // forward happened
    expect(mockAxiosForward.mock.calls[0][0].url).toBe(
      'https://admin.googleapis.com/admin/directory/v1/users',
    );
    expect(lastMintedScope()).toBe(FLAG_OFF_USERS_READ);
    expect(lastMintedScope()).not.toBe(REQUIRED_SCOPES.join(' '));
  });

  it('even a DELETE with zero configured rules passes through (no enforcement)', async () => {
    // Google is asked whose account it is before it is deleted.
    mockAxiosForward.mockResolvedValueOnce({ status: 200, data: { id: '101', primaryEmail: 'x@e.com' }, headers: {} });
    await request(buildApp())
      .delete('/api/v1/google/admin/directory/v1/users/x%40e.com')
      .expect(200);
    expect(mockAxiosForward).toHaveBeenCalledTimes(2);
    expect(mockAxiosForward.mock.calls[1][0]).toMatchObject({ method: 'DELETE', url: 'https://admin.googleapis.com/admin/directory/v1/users/101' });
    expect(lastMintedScope()).toBe(FLAG_OFF_USERS_WRITE);
  });
});

describe('feature flag ON — deny paths never reach Google', () => {
  beforeEach(() => {
    mockIsEnabled.mockResolvedValue(true);
  });

  it('default-deny: no rules => 403, no token exchange, no forward', async () => {
    primeDb({ config: { relay_enabled: true, writes_enabled: false }, rules: [] });
    const res = await request(buildApp()).get('/api/v1/google/admin/directory/v1/users').expect(403);
    expect(res.body.error.code).toBe('relay_denied');
    expect(res.body.error.details.reason).toBe('default-deny');
    expect(mockAxiosPost).not.toHaveBeenCalled();
    expect(mockAxiosForward).not.toHaveBeenCalled();
    expect(mockSign).not.toHaveBeenCalled();
  });

  it('org never opted in (no relay_config row) => 403 relay-disabled', async () => {
    primeDb({ config: null, rules: [] });
    const res = await request(buildApp()).get('/api/v1/google/admin/directory/v1/users').expect(403);
    expect(res.body.error.details.reason).toBe('relay-disabled');
    expect(mockAxiosForward).not.toHaveBeenCalled();
  });

  it('delete under a wildcard allow => 403 delete-requires-explicit-rule', async () => {
    primeDb({
      config: { relay_enabled: true, writes_enabled: true },
      rules: [{ id: 'a1', effect: 'allow', match_pattern: 'admin.directory.users:*' }],
    });
    const res = await request(buildApp())
      .delete('/api/v1/google/admin/directory/v1/users/x%40e.com')
      .expect(403);
    expect(res.body.error.details.reason).toBe('delete-requires-explicit-rule');
    expect(mockAxiosForward).not.toHaveBeenCalled();
  });

  it('records the denial to the audit trail', async () => {
    primeDb({ config: { relay_enabled: true, writes_enabled: false }, rules: [] });
    await request(buildApp()).get('/api/v1/google/admin/directory/v1/users').expect(403);
    const [outcomeRow] = auditWritesFor(mockQuery.mock.calls, 'google_api.get');
    expect(outcomeRow).toBeDefined();
    const metadata: Record<string, any> = { ...(outcomeRow!.after ?? {}), error: outcomeRow!.context.error };
    expect(metadata.error).toBe('relay-denied: default-deny');
    expect(metadata.relay_decision).toMatchObject({
      enforced: true,
      allowed: false,
      reason: 'default-deny',
    });
  });

  it('a batch smuggling a DELETE among reads is denied and never forwarded', async () => {
    primeDb({
      config: { relay_enabled: true, writes_enabled: true },
      rules: [{ id: 'a1', effect: 'allow', match_pattern: 'admin.directory.users:*' }],
    });
    const B = 'proxy_batch_boundary';
    const body =
      `--${B}\r\nContent-Type: application/http\r\n\r\nGET /admin/directory/v1/users/a@e.com HTTP/1.1\r\n` +
      `--${B}\r\nContent-Type: application/http\r\n\r\nDELETE /admin/directory/v1/users/b@e.com HTTP/1.1\r\n` +
      `--${B}--`;
    const res = await request(buildApp())
      .post('/api/v1/google/batch/admin/directory_v1')
      .set('Content-Type', `multipart/mixed; boundary=${B}`)
      .send(body)
      .expect(403);
    expect(res.body.error.details.reason).toBe('sub-denied');
    expect(mockAxiosForward).not.toHaveBeenCalled();
  });

  it('an unparseable batch is denied, not passed through', async () => {
    primeDb({
      config: { relay_enabled: true, writes_enabled: true },
      rules: [{ id: 'a1', effect: 'allow', match_pattern: '*' }],
    });
    const res = await request(buildApp())
      .post('/api/v1/google/batch/admin/directory_v1')
      .set('Content-Type', 'multipart/mixed; boundary=whatever')
      .send('garbage that is not multipart')
      .expect(403);
    expect(res.body.error.details.reason).toBe('batch-unparseable');
    expect(mockAxiosForward).not.toHaveBeenCalled();
  });
});

describe('feature flag ON — a valid allow forwards with minimal scopes', () => {
  beforeEach(() => {
    mockIsEnabled.mockResolvedValue(true);
  });

  it('an allowed read forwards and mints ONLY the readonly scope', async () => {
    primeDb({
      config: { relay_enabled: true, writes_enabled: false },
      rules: [{ id: 'a1', effect: 'allow', match_pattern: 'admin.directory.users:GET' }],
    });
    const res = await request(buildApp()).get('/api/v1/google/admin/directory/v1/users').expect(200);
    expect(res.body).toEqual({ ok: true });
    expect(mockAxiosForward).toHaveBeenCalledTimes(1);
    expect(lastMintedScope()).toBe(READONLY_USER_SCOPE);
    expect(lastMintedScope()).not.toContain(
      'https://www.googleapis.com/auth/admin.directory.group',
    );
  });

  it('records the allow decision to the audit trail', async () => {
    primeDb({
      config: { relay_enabled: true, writes_enabled: false },
      rules: [{ id: 'a1', effect: 'allow', match_pattern: 'admin.directory.users:GET' }],
    });
    await request(buildApp()).get('/api/v1/google/admin/directory/v1/users').expect(200);
    const [outcomeRow] = auditWritesFor(mockQuery.mock.calls, 'google_api.get');
    expect(outcomeRow).toBeDefined();
    const metadata: Record<string, any> = { ...(outcomeRow!.after ?? {}), error: outcomeRow!.context.error };
    expect(metadata.relay_decision).toMatchObject({
      enforced: true,
      allowed: true,
      reason: 'allow',
      matchedRuleId: 'a1',
    });
  });
});

describe('feature flag ON — the org unit and domain presets pass their requests', () => {
  const ORGUNIT_READ = 'https://www.googleapis.com/auth/admin.directory.orgunit.readonly';
  const DOMAIN_READ = 'https://www.googleapis.com/auth/admin.directory.domain.readonly';

  beforeEach(() => {
    mockIsEnabled.mockResolvedValue(true);
    // The two rules Settings > API Relay Access adds from its presets.
    primeDb({
      config: { relay_enabled: true, writes_enabled: false },
      rules: [
        { id: 'ou', effect: 'allow', match_pattern: 'admin.directory.orgunits:GET' },
        { id: 'dom', effect: 'allow', match_pattern: 'admin.directory.domains:GET' },
      ],
    });
  });

  it('GET /api/v1/google/admin/directory/v1/customer/my_customer/orgunits is forwarded', async () => {
    const res = await request(buildApp())
      .get('/api/v1/google/admin/directory/v1/customer/my_customer/orgunits')
      .expect(200);
    expect(res.body).toEqual({ ok: true });
    expect(mockAxiosForward).toHaveBeenCalledTimes(1);
    expect(mockAxiosForward.mock.calls[0][0].url).toBe(
      'https://admin.googleapis.com/admin/directory/v1/customer/my_customer/orgunits',
    );
    expect(lastMintedScope()).toBe(ORGUNIT_READ);
  });

  it('GET /api/v1/google/admin/directory/v1/customer/my_customer/domains is forwarded', async () => {
    const res = await request(buildApp())
      .get('/api/v1/google/admin/directory/v1/customer/my_customer/domains')
      .expect(200);
    expect(res.body).toEqual({ ok: true });
    expect(mockAxiosForward.mock.calls[0][0].url).toBe(
      'https://admin.googleapis.com/admin/directory/v1/customer/my_customer/domains',
    );
    expect(lastMintedScope()).toBe(DOMAIN_READ);
  });

  it('records the resource and the matched rule on the audit row', async () => {
    await request(buildApp())
      .get('/api/v1/google/admin/directory/v1/customer/my_customer/orgunits')
      .expect(200);
    const [outcomeRow] = auditWritesFor(mockQuery.mock.calls, 'google_api.get');
    expect(outcomeRow).toBeDefined();
    const metadata: Record<string, any> = { ...(outcomeRow!.after ?? {}), error: outcomeRow!.context.error };
    expect(metadata.relay_decision).toMatchObject({
      allowed: true,
      resource: 'admin.directory.orgunits',
      matchedRuleId: 'ou',
    });
  });

  it('an unknown path under customer/<id>/ is still refused and never forwarded', async () => {
    const res = await request(buildApp())
      .get('/api/v1/google/admin/directory/v1/customer/my_customer/flooberize')
      .expect(403);
    expect(res.body.error.details.reason).toBe('default-deny');
    expect(mockAxiosForward).not.toHaveBeenCalled();
    expect(mockSign).not.toHaveBeenCalled();
  });

  it('users and groups are not opened by the org unit and domain rules', async () => {
    for (const path of ['users', 'groups', 'customer/my_customer/schemas', 'customer/my_customer/roles']) {
      const res = await request(buildApp()).get(`/api/v1/google/admin/directory/v1/${path}`).expect(403);
      expect(res.body.error.details.reason).toBe('default-deny');
    }
    expect(mockAxiosForward).not.toHaveBeenCalled();
  });
});
