/**
 * Keys and MTP pairings made before the permission names moved to
 * @obilabs/core hold names Helios no longer has. They are refused with a
 * clear reason at authentication, flagged in the key list, and not renewed
 * into a new key that would carry the same names.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Request, Response, NextFunction } from 'express';
import request from 'supertest';

type QueryResult = { rows: any[]; rowCount?: number };
const query = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
const inTransaction = async <T>(work: () => Promise<T>): Promise<T> => work();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { userId: 'admin-1', email: 'admin@corp.test', role: 'admin', organizationId: 'org-1' } as any;
    next();
  },
  requireAdmin: (_req: Request, _res: Response, next: NextFunction) => next(),
}));

const { authenticateApiKey } = await import('../middleware/api-key-auth.js');
const { authenticateMtpPairing } = await import('../middleware/mtp-auth.js');
const { default: apiKeysRoutes } = await import('../routes/api-keys.routes.js');
const { outdatedKeyPermissions, outdatedPairingScopes } = await import('../utils/apiKey.js');

const KEY = 'helios_dev_' + 'A'.repeat(43);

function storedKey(permissions: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'key-1', organization_id: 'org-1', name: 'k', description: null, type: 'service',
    key_prefix: 'helios_dev_AAAA', permissions, expires_at: null, is_active: true,
    vendor_config: null, service_config: null, ip_whitelist: null, rate_limit_config: null,
    created_at: new Date().toISOString(), last_used_at: null,
    paired_at: new Date().toISOString(), pairing_window_expires_at: null, revoked_at: null,
    ...extra,
  };
}

function keyApp() {
  const app = express();
  app.use(authenticateApiKey);
  app.get('/x', (req, res) => res.json({ permissions: req.apiKey?.permissions ?? null }));
  return app;
}

function pairingApp() {
  const app = express();
  app.use(authenticateMtpPairing);
  app.get('/x', (req, res) => res.json({ scopes: req.mtpPairing?.scopes ?? null }));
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

describe('which names are outdated', () => {
  it('reports the names Helios no longer has', () => {
    expect(outdatedKeyPermissions(['users:read', 'people:read', 'mtp:poll'])).toEqual(['users:read', 'mtp:poll']);
    expect(outdatedKeyPermissions(['people:read', 'admin.directory.users:GET'])).toEqual([]);
    expect(outdatedKeyPermissions(null)).toEqual([]);
    expect(outdatedKeyPermissions('["people:read"]')).toHaveLength(1);
    expect(outdatedPairingScopes(['mtp:offboard'])).toEqual(['mtp:offboard']);
    expect(outdatedPairingScopes(['mtp:read', 'people:offboard'])).toEqual([]);
    // A relay pattern means nothing on a pairing.
    expect(outdatedPairingScopes(['admin.directory.users:GET'])).toHaveLength(1);
  });
});

describe('an API key holding an old name', () => {
  it('is refused with the reason and the names', async () => {
    query.mockResolvedValue({ rows: [storedKey(['users:read', 'people:write'])] });
    const res = await request(keyApp()).get('/x').set('X-API-Key', KEY);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ kind: 'outdated_permissions', outdatedPermissions: ['users:read'] });
    expect(res.body.message).toMatch(/issue a new key/i);
  });

  it('is refused when its permissions are not a list', async () => {
    query.mockResolvedValue({ rows: [storedKey('people:read')] });
    const res = await request(keyApp()).get('/x').set('X-API-Key', KEY);
    expect(res.status).toBe(403);
    expect(res.body.kind).toBe('outdated_permissions');
  });

  it('a key with current names passes', async () => {
    query.mockResolvedValue({ rows: [storedKey(['people:read'])] });
    const res = await request(keyApp()).get('/x').set('X-API-Key', KEY);
    expect(res.status).toBe(200);
    expect(res.body.permissions).toEqual(['people:read']);
  });
});

describe('an MTP pairing holding an old name', () => {
  it('is refused as a key to replace, with the reason', async () => {
    query.mockResolvedValue({ rows: [storedKey(['mtp:poll', 'mtp:offboard'], { type: 'helios-mtp-pairing' })] });
    const res = await request(pairingApp()).get('/x').set('Authorization', `Bearer ${KEY}`);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ kind: 'invalid_key', outdatedPermissions: ['mtp:poll', 'mtp:offboard'] });
    expect(res.body.message).toMatch(/pair again/i);
  });

  it('a pairing with current names passes', async () => {
    query.mockResolvedValue({ rows: [storedKey(['mtp:read', 'people:offboard'], { type: 'helios-mtp-pairing' })] });
    const res = await request(pairingApp()).get('/x').set('Authorization', `Bearer ${KEY}`);
    expect(res.status).toBe(200);
  });
});

describe('managing keys that hold old names', () => {
  it('the key list flags them', async () => {
    query.mockResolvedValue({ rows: [storedKey(['users:read']), { ...storedKey(['people:read']), id: 'key-2' }] });
    const res = await request(adminApp()).get('/keys');
    expect(res.status).toBe(200);
    const keys = res.body.data;
    const byId = Object.fromEntries(keys.map((k: any) => [k.id, k.outdatedPermissions]));
    expect(byId).toEqual({ 'key-1': ['users:read'], 'key-2': [] });
  });

  it('renewal is refused and no new key is made', async () => {
    query.mockResolvedValue({ rows: [storedKey(['users:read'])] });
    const res = await request(adminApp()).post('/keys/key-1/renew').send({});
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ kind: 'outdated_permissions', outdatedPermissions: ['users:read'] });
    expect(query.mock.calls.some(([sql]) => /INSERT INTO api_keys/.test(sql))).toBe(false);
    expect(query.mock.calls.some(([sql]) => /SET is_active = false/.test(sql))).toBe(false);
  });

  it('a key with current names is renewed with them', async () => {
    query.mockImplementation(async (sql: string) =>
      /INSERT INTO api_keys/.test(sql)
        ? { rows: [{ id: 'key-new', name: 'k', type: 'service', key_prefix: 'p', created_at: 'now', expires_at: null }] }
        : { rows: [storedKey(['people:read'])] });
    const res = await request(adminApp()).post('/keys/key-1/renew').send({});
    expect(res.status).toBe(201);
    const insert = query.mock.calls.find(([sql]) => /INSERT INTO api_keys/.test(sql))!;
    expect(insert[1]).toContainEqual(['people:read']);
  });
});
