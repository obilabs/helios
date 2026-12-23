/**
 * The Microsoft Graph transparent proxy's own refusals answer core's error
 * shape (7c-4b): Microsoft 365 not configured, a system group, a refused path
 * shape, and a failure with no answer from Microsoft. Statuses are those the
 * proxy always sent. Microsoft's own answers (success or error) still pass
 * through as Microsoft sent them.
 *
 * Everything outside the proxy is mocked, including the two outbound
 * Microsoft calls; nothing reaches the network.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';
import { isAuditWrite } from './helpers/audit-writes.js';

type QueryResult = { rows: any[] };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
const checkProxyTargets = jest.fn<(...a: any[]) => Promise<any>>();
const logError = jest.fn();

jest.unstable_mockModule('../lib/account-guard.js', () => ({ ...targetRuleAllowsAll, checkProxyTargets }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: logError, debug: jest.fn() },
}));

let signedIn = true;
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, res: any, next: any) => {
    if (!signedIn) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
    req.user = {
      userId: 'user-1', email: 'admin@corp.test', role: 'admin', permissions: ['admin:full'],
      organizationId: 'org-1', isAdmin: true, isEmployee: true,
    };
    next();
  },
}));
jest.unstable_mockModule('../services/encryption.service.js', () => ({
  encryptionService: { decrypt: jest.fn(async () => 'decrypted-fixture') },
}));
const mockForward = jest.fn<(config: any) => Promise<any>>();
const mockPost = jest.fn<(url: string, body: any) => Promise<any>>();
jest.unstable_mockModule('axios', () => ({
  default: Object.assign((config: any): Promise<any> => mockForward(config), { post: mockPost }),
}));

const { default: microsoftProxyRouter } = await import('../middleware/microsoft-transparent-proxy.js');

/** The proxy caches a token per tenant; a fresh tenant makes it ask again. */
let tenants = 0;
const freshTenant = (): string => `t-${++tenants}`;

function primeDb(opts: { credentials?: boolean; systemGroup?: boolean; tenant?: string } = {}): void {
  mockQuery.mockImplementation(async (text: string) => {
    if (isAuditWrite(text)) return { rows: [{ id: 'audit-1' }] };
    if (text.includes('FROM ms_credentials')) {
      return { rows: opts.credentials === false ? [] : [{ microsoft_tenant_id: opts.tenant ?? 't-0', client_id: 'c-1', client_secret_encrypted: 'enc' }] };
    }
    if (text.includes('FROM groups') && text.includes('is_system')) return { rows: opts.systemGroup ? [{ '?column?': 1 }] : [] };
    return { rows: [] };
  });
}

let withKey = false;
function app(): Express {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    if (withKey) req.apiKey = { id: 'key-1', name: 'Test key', type: 'service', organizationId: 'org-1', permissions: ['admin:full'] } as any;
    next();
  });
  a.use(microsoftProxyRouter);
  return a;
}

// Fixed per run; the text of a failure no caller should ever see.
const MICROSOFT_TEXT = 'connect ECONNREFUSED login endpoint ' + String(Date.now());

beforeEach(() => {
  jest.clearAllMocks();
  signedIn = true;
  withKey = false;
  checkProxyTargets.mockResolvedValue({ ok: true });
  mockPost.mockResolvedValue({ data: { access_token: 'fake-token', expires_in: 3600 } });
  mockForward.mockResolvedValue({ status: 200, data: { value: [] }, headers: {} });
  primeDb();
});

interface Case { name: string; status: number; code?: string; call: () => request.Test }
const GRAPH = '/api/v1/microsoft/graph/v1.0';

const CASES: Case[] = [
  { name: 'no session', status: 401, code: 'unauthorized', call: () => { signedIn = false; return request(app()).get(`${GRAPH}/users`); } },
  { name: 'an API key', status: 403, code: 'forbidden', call: () => { withKey = true; return request(app()).get(`${GRAPH}/users`); } },
  { name: 'Microsoft 365 not configured', status: 400, code: 'not_configured', call: () => {
    primeDb({ credentials: false }); return request(app()).get(`${GRAPH}/users`);
  } },
  { name: 'system group change', status: 409, code: 'system_group', call: () => {
    primeDb({ systemGroup: true });
    return request(app()).post(`${GRAPH}/groups/fwd-1/members/$ref`).send({ '@odata.id': 'https://graph.microsoft.com/v1.0/directoryObjects/u-1' });
  } },
  { name: '$batch', status: 400, code: 'refused_shape', call: () => request(app()).post(`${GRAPH}/$batch`).send({ requests: [] }) },
  { name: 'members bound on create', status: 400, code: 'refused_shape', call: () =>
    request(app()).post(`${GRAPH}/groups`).send({ displayName: 'x', 'members@odata.bind': [] }) },
  { name: 'target rule', status: 403, code: 'owner_only', call: () => {
    checkProxyTargets.mockResolvedValue({ ok: false, status: 403, code: 'owner_only', error: 'Only an owner can change an owner.' });
    return request(app()).patch(`${GRAPH}/users/owner@corp.test`).send({ accountEnabled: false });
  } },
  { name: 'token exchange fails with no answer from Microsoft', status: 500, code: 'internal_error', call: () => {
    primeDb({ tenant: freshTenant() });
    mockPost.mockRejectedValue(new Error(MICROSOFT_TEXT));
    return request(app()).get(`${GRAPH}/users`);
  } },
];

describe('Microsoft proxy refusals: statuses (the same before and after the move)', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });

  it('a success passes through', async () => {
    const res = await request(app()).get(`${GRAPH}/users`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ value: [] });
  });
});

describe('Microsoft proxy refusals: core error body', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(res.body.success).toBeUndefined();
    if (c.code) expect(res.body.error.code).toBe(c.code);
  });

  it('a failure with no answer from Microsoft sends fixed text, and logs none of it', async () => {
    primeDb({ tenant: freshTenant() });
    mockPost.mockRejectedValue(new Error(MICROSOFT_TEXT));
    const res = await request(app()).get(`${GRAPH}/users`);
    expect(res.body).toEqual({ error: { code: 'internal_error', message: 'The request to Microsoft 365 could not be completed.' } });
    expect(JSON.stringify(logError.mock.calls)).not.toContain('ECONNREFUSED');
  });

  it("Microsoft's own error passes through as Microsoft sent it, with Microsoft's status, and is not logged", async () => {
    const graphError = { error: { code: 'Request_ResourceNotFound', message: `Resource 'ghost' does not exist ${Date.now()}` } };
    mockForward.mockRejectedValue(Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, data: graphError } }));
    const res = await request(app()).get(`${GRAPH}/users/ghost@corp.test`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(graphError);
    const logged = JSON.stringify(logError.mock.calls);
    expect(logged).not.toContain('Request_ResourceNotFound');
    expect(logged).not.toContain('status code 404');
  });
});
