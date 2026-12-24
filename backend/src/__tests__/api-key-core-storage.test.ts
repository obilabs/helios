/**
 * API keys on the @obilabs/core schema: key_type, scopes text[] (relay
 * patterns in helios_api_key_details), allowed_ips cidr[], revoked_at.
 *
 * - A key with allowed addresses refuses a request from outside them.
 * - Creating a key stores permission names as scopes and relay patterns as
 *   details, and the type under core's name.
 * - Revoking sets revoked_at; it never writes is_active.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Request, Response, NextFunction } from 'express';
import request from 'supertest';
import { parseCoreReply } from '@obilabs/core';

type QueryResult = { rows: any[]; rowCount?: number };
const query = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
const inTransaction = async <T>(work: () => Promise<T>): Promise<T> => work();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
// Key create and revoke are recorded before they happen; the rows themselves
// are covered by the audit tests.
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit'), logRequired: jest.fn(async () => 'audit') },
  AuditActions: { API_KEY_CREATE: 'api_key.create', API_KEY_REVOKE: 'api_key.revoke' },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { userId: 'admin-1', email: 'admin@corp.test', role: 'admin', permissions: ['admin:full'], organizationId: 'org-1' } as any;
    // What middleware/auth.ts records for a session.
    (req as any).auditActor = { actorType: 'account', actorId: (req as any).user.userId, actorEmail: (req as any).user.email };
    next();
  },
}));

const { authenticateApiKey } = await import('../middleware/api-key-auth.js');
const { default: apiKeysRoutes } = await import('../routes/api-keys.routes.js');
const { ipAllowed, splitKeyPermissions, toStoredKeyType } = await import('../utils/apiKey.js');

const KEY = 'helios_dev_' + 'A'.repeat(43);
const NEW_KEY = '55555555-5555-4555-8555-555555555555';

/** A key row as the routes read core's item (FROM api_keys k). */
function coreKeyRow(id: string, scopes: string[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, name: 'k', description: null, key_type: 'service', account_id: null, key_prefix: 'p', scopes,
    allowed_ips: null, rate_limit_per_minute: null, expires_at: null, last_used_at: null, last_used_ip: null,
    pairing_window_expires_at: null, paired_at: null, created_at: new Date('2026-12-01T10:00:00Z'),
    updated_at: new Date('2026-12-01T10:00:00Z'), created_by: null, revoked_at: null, revoked_by: null,
    revoked_reason: null, ...extra,
  };
}

function storedKey(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'key-1', organization_id: 'org-1', name: 'k', type: 'service',
    permissions: ['people:read'], scopes: ['people:read'], relay_patterns: [], expires_at: null, is_active: true,
    vendor_config: null, service_config: null, ip_whitelist: null,
    ...extra,
  };
}

function keyApp() {
  const app = express();
  app.use(authenticateApiKey);
  app.get('/x', (req, res) => res.json({ id: req.apiKey?.id ?? null }));
  return app;
}

function adminApp() {
  const app = express();
  app.use(express.json());
  app.use('/keys', apiKeysRoutes);
  return app;
}

beforeEach(() => {
  query.mockReset();
});

describe('allowed addresses', () => {
  it('matches single addresses and CIDR ranges, IPv4-mapped IPv6 included', () => {
    expect(ipAllowed('10.1.2.3', ['10.0.0.0/8'])).toBe(true);
    expect(ipAllowed('::ffff:10.1.2.3', ['10.0.0.0/8'])).toBe(true);
    expect(ipAllowed('192.168.1.5', ['192.168.1.5'])).toBe(true);
    expect(ipAllowed('192.168.1.6', ['192.168.1.5', '10.0.0.0/8'])).toBe(false);
    expect(ipAllowed('2001:db8::1', ['2001:db8::/32'])).toBe(true);
    expect(ipAllowed('', ['10.0.0.0/8'])).toBe(false);
    expect(ipAllowed('10.1.2.3', [])).toBe(true);
    expect(ipAllowed('10.1.2.3', null)).toBe(true);
  });

  it('refuses a request from outside the allowed addresses', async () => {
    query.mockResolvedValue({ rows: [storedKey({ ip_whitelist: ['10.0.0.0/8', '192.0.2.7'] })] });
    const res = await request(keyApp()).get('/x').set('X-API-Key', KEY);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('address_not_allowed');
    // The update of last_used_at never ran for a refused request.
    expect(query.mock.calls.some(([sql]) => /UPDATE api_keys/.test(sql))).toBe(false);
  });

  it('accepts a request from inside an allowed range', async () => {
    // supertest connects from the loopback address.
    query.mockResolvedValue({ rows: [storedKey({ ip_whitelist: ['127.0.0.0/8'] })] });
    const res = await request(keyApp()).get('/x').set('X-API-Key', KEY);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe('key-1');
  });

  it('accepts any address when the list is empty', async () => {
    query.mockResolvedValue({ rows: [storedKey({ ip_whitelist: [] })] });
    const res = await request(keyApp()).get('/x').set('X-API-Key', KEY);
    expect(res.status).toBe(200);
  });

  it('looks the key up through the core columns, not the old ones', async () => {
    query.mockResolvedValue({ rows: [storedKey()] });
    await request(keyApp()).get('/x').set('X-API-Key', KEY);
    const lookup = String(query.mock.calls[0][0]);
    expect(lookup).toContain('FROM api_keys k');
    expect(lookup).toContain('helios_api_key_details');
    expect(lookup).toContain('k.revoked_at IS NULL');
    expect(lookup).toContain('k.allowed_ips');
  });

  it('refuses a revoked key', async () => {
    query.mockResolvedValue({ rows: [storedKey({ is_active: false })] });
    const res = await request(keyApp()).get('/x').set('X-API-Key', KEY);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('api_key_revoked'); // vocabulary-allow: an error code
  });
});

describe('key storage', () => {
  it('splits permission names from relay patterns', () => {
    expect(splitKeyPermissions(['people:read', 'admin.directory.users:GET', 'people:read'])).toEqual({
      scopes: ['people:read'],
      relayPatterns: ['admin.directory.users:GET'],
    });
    expect(toStoredKeyType('helios-mtp-pairing')).toBe('mtp_pairing');
    expect(toStoredKeyType('vendor')).toBe('vendor');
    expect(toStoredKeyType('service')).toBe('service');
  });

  it('creates a key with key_type, scopes, allowed_ips and its details', async () => {
    query.mockImplementation(async (sql: string) =>
      /INSERT INTO api_keys/.test(sql)
        ? { rows: [{ id: NEW_KEY, key_prefix: 'p', expires_at: null }] }
        : /FROM api_keys k WHERE k.id/.test(sql)
          ? { rows: [coreKeyRow(NEW_KEY, ['people:read'], { name: 'svc', allowed_ips: ['10.0.0.0/8'] })] }
          : { rows: [] });
    const res = await request(adminApp())
      .post('/keys')
      .send({
        name: 'svc',
        type: 'service',
        permissions: ['people:read', 'admin.directory.users:GET'],
        allowed_ips: ['10.0.0.0/8'],
        service_config: { service_name: 'sync' },
      });
    expect(res.status).toBe(201);
    // Core's created key: the item with the full key, shown once.
    const created = parseCoreReply('api_keys.create', res.body).data;
    expect(created).toMatchObject({ id: NEW_KEY, key_type: 'service', key_prefix: 'p', scopes: ['people:read'] });
    expect(created.key).toMatch(/^helios_/);

    const insert = query.mock.calls.find(([sql]) => /INSERT INTO api_keys/.test(sql))!;
    expect(insert[0]).toContain('key_type');
    expect(insert[0]).toContain('allowed_ips');
    expect(insert[0]).not.toMatch(/\bpermissions\b|ip_whitelist|\btype,/);
    expect(insert[1]).toContain('service');
    expect(insert[1]).toContainEqual(['people:read']);
    expect(insert[1]).toContainEqual(['10.0.0.0/8']);

    const details = query.mock.calls.find(([sql]) => /INSERT INTO helios_api_key_details/.test(sql))!;
    expect(details[1]).toContainEqual(['admin.directory.users:GET']);
    expect(details[1]).toContain(JSON.stringify({ service_name: 'sync' }));
  });

  it('refuses a relay pattern on an MTP pairing', async () => {
    const res = await request(adminApp())
      .post('/keys')
      .send({ name: 'msp', type: 'helios-mtp-pairing', permissions: ['admin.directory.users:GET'] });
    expect(res.status).toBe(400);
    expect(query.mock.calls.some(([sql]) => /INSERT INTO api_keys/.test(sql))).toBe(false);
  });

  it('revokes a key by setting revoked_at, never is_active', async () => {
    query.mockImplementation(async (sql: string) =>
      /SELECT type, name/.test(sql) ? { rows: [{ type: 'service', name: 'k' }] } : { rows: [], rowCount: 1 });
    const res = await request(adminApp()).delete('/keys/key-1');
    expect(res.status).toBe(200);
    const update = query.mock.calls.find(([sql]) => /UPDATE api_keys/.test(sql))!;
    expect(update[0]).toContain('revoked_at = now()');
    expect(update[0]).toContain('revoked_at IS NULL');
    expect(update[0]).not.toContain('is_active');
    expect(update[1]).toEqual(['key-1', 'org-1', 'admin-1']);
  });

  it('answers 404 when revoking a key that does not exist', async () => {
    query.mockResolvedValue({ rows: [] });
    const res = await request(adminApp()).delete('/keys/nope');
    expect(res.status).toBe(404);
  });
});
