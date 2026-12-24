/**
 * Keys and MTP pairings made before the permission names moved to
 * @obilabs/core hold names Helios no longer has. They are refused with a
 * clear reason at authentication, flagged in the key list, and not renewed
 * into a new key that would carry the same names.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Request, Response, NextFunction } from 'express';
import request from 'supertest';
import { errorReply, parseCoreReply } from '@obilabs/core';

type QueryResult = { rows: any[]; rowCount?: number };
const query = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
const inTransaction = async <T>(work: () => Promise<T>): Promise<T> => work();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { userId: 'admin-1', email: 'admin@corp.test', role: 'admin', permissions: ['admin:full'], organizationId: 'org-1' } as any;
    next();
  },
}));

const { authenticateApiKey } = await import('../middleware/api-key-auth.js');
const { authenticateMtpPairing } = await import('../middleware/mtp-auth.js');
const { default: apiKeysRoutes } = await import('../routes/api-keys.routes.js');
const { outdatedKeyPermissions, outdatedPairingScopes, grantedKeyPermissions, grantedPairingScopes } = await import('../utils/apiKey.js');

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

function storedKey(permissions: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'key-1', organization_id: 'org-1', name: 'k', description: null, type: 'service',
    key_prefix: 'helios_dev_AAAA', permissions, scopes: permissions, relay_patterns: [], expires_at: null, is_active: true,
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
    expect(outdatedKeyPermissions(['users:read', 'people:read', 'mtp:poll'])).toEqual(['users:read', 'mtp:poll']); // vocabulary-allow: the retired name, quoted to refuse it
    expect(outdatedKeyPermissions(['people:read', 'admin.directory.users:GET'])).toEqual([]);
    expect(outdatedKeyPermissions(null)).toEqual([]);
    expect(outdatedKeyPermissions('["people:read"]')).toHaveLength(1);
    expect(outdatedPairingScopes(['mtp:offboard'])).toEqual(['mtp:offboard']); // vocabulary-allow: the retired name, quoted to refuse it
    expect(outdatedPairingScopes(['mtp:read', 'people:offboard'])).toEqual([]);
    // A relay pattern means nothing on a pairing.
    expect(outdatedPairingScopes(['admin.directory.users:GET'])).toHaveLength(1);
  });
});

describe('an API key holding an old name', () => {
  it('is refused with the reason and the names', async () => {
    query.mockResolvedValue({ rows: [storedKey(['users:read', 'people:write'])] }); // vocabulary-allow: the retired name, quoted to refuse it
    const res = await request(keyApp()).get('/x').set('X-API-Key', KEY);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'outdated_permissions', details: { outdated_permissions: ['users:read'] } }); // vocabulary-allow: the retired name, quoted to refuse it
    expect(res.body.error.message).toMatch(/issue a new key/i);
  });

  it('is refused when its permissions are not a list', async () => {
    query.mockResolvedValue({ rows: [storedKey('people:read')] });
    const res = await request(keyApp()).get('/x').set('X-API-Key', KEY);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('outdated_permissions');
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
    query.mockResolvedValue({ rows: [storedKey(['mtp:poll', 'mtp:offboard'], { type: 'helios-mtp-pairing' })] }); // vocabulary-allow: the retired name, quoted to refuse it
    const res = await request(pairingApp()).get('/x').set('Authorization', `Bearer ${KEY}`);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ kind: 'invalid_key', outdatedPermissions: ['mtp:poll', 'mtp:offboard'] }); // vocabulary-allow: the retired name, quoted to refuse it
    expect(res.body.message).toMatch(/pair again/i);
  });

  it('a pairing with current names passes', async () => {
    query.mockResolvedValue({ rows: [storedKey(['mtp:read', 'people:offboard'], { type: 'helios-mtp-pairing' })] });
    const res = await request(pairingApp()).get('/x').set('Authorization', `Bearer ${KEY}`);
    expect(res.status).toBe(200);
  });
});

describe('managing keys that hold old names', () => {
  it('the key details flag them', async () => {
    query.mockResolvedValue({ rows: [storedKey(['users:read']), { ...storedKey(['people:read']), id: 'key-2' }] }); // vocabulary-allow: the retired name, quoted to refuse it
    const res = await request(adminApp()).get('/keys/details');
    expect(res.status).toBe(200);
    const keys = res.body.data;
    const byId = Object.fromEntries(keys.map((k: any) => [k.id, k.outdated_permissions]));
    expect(byId).toEqual({ 'key-1': ['users:read'], 'key-2': [] }); // vocabulary-allow: the retired name, quoted to refuse it
  });

  it('the core item lists only permission names: an old name is never a scope', async () => {
    query.mockResolvedValue({ rows: [coreKeyRow(NEW_KEY, ['users:read', 'people:read'])] }); // vocabulary-allow: the retired name, quoted to refuse it
    const res = await request(adminApp()).get('/keys/key-1');
    expect(res.status).toBe(200);
    expect(parseCoreReply('api_keys.get', res.body).data.scopes).toEqual(['people:read']);
  });

  it('renewal is refused and no new key is made', async () => {
    query.mockResolvedValue({ rows: [storedKey(['users:read'])] }); // vocabulary-allow: the retired name, quoted to refuse it
    const res = await request(adminApp()).post('/keys/key-1/renew').send({});
    expect(res.status).toBe(409);
    expect(errorReply.parse(res.body).error).toMatchObject({ code: 'outdated_permissions', details: { outdated_permissions: ['users:read'] } }); // vocabulary-allow: the retired name, quoted to refuse it
    expect(query.mock.calls.some(([sql]) => /INSERT INTO api_keys/.test(sql))).toBe(false);
    expect(query.mock.calls.some(([sql]) => /SET is_active = false/.test(sql))).toBe(false);
  });

  it('a stored configuration that is not read is listed, and not renewed', async () => {
    const vendor = (vendor_config: unknown) => storedKey(['people:read'], { type: 'vendor', vendor_config });
    query.mockResolvedValue({ rows: [
      vendor({ allowedActors: ['a@example.test'], vendor_name: 'Example' }),
      { ...vendor({ allowed_actors: ['a@example.test'] }), id: 'key-2' },
    ] });
    const details = (await request(adminApp()).get('/keys/details')).body.data;
    expect(details.map((k: any) => [k.id, k.key_type, k.outdated_configuration])).toEqual([
      ['key-1', 'vendor', ['vendor_config.allowedActors']], ['key-2', 'vendor', []],
    ]);

    const res = await request(adminApp()).post('/keys/key-1/renew').send({});
    expect(res.status).toBe(409);
    expect(errorReply.parse(res.body).error).toMatchObject({
      code: 'outdated_configuration', details: { outdated_configuration: ['vendor_config.allowedActors'] },
    });
    expect(query.mock.calls.some(([sql]) => /INSERT INTO|UPDATE api_keys/.test(sql))).toBe(false);
  });

  it('a key with current names is renewed with them', async () => {
    query.mockImplementation(async (sql: string) =>
      /INSERT INTO api_keys/.test(sql)
        ? { rows: [{ id: NEW_KEY, name: 'k' }] }
        : /FROM api_keys k WHERE k.id/.test(sql)
          ? { rows: [coreKeyRow(NEW_KEY, ['people:read'])] }
          : { rows: [storedKey(['people:read'])] });
    const res = await request(adminApp()).post('/keys/key-1/renew').send({});
    expect(res.status).toBe(201);
    const insert = query.mock.calls.find(([sql]) => /INSERT INTO api_keys/.test(sql))!;
    expect(insert[1]).toContainEqual(['people:read']);
    expect(parseCoreReply('api_keys.create', res.body).data).toMatchObject({ id: NEW_KEY, scopes: ['people:read'] });
  });
});

describe('scopes are core permission names', () => {
  const writes: Array<[string, 'post' | 'patch', string, Record<string, unknown>]> = [
    ['create', 'post', '/keys', { name: 'k', key_type: 'service' }],
    ['update', 'patch', '/keys/key-1', {}],
  ];
  it.each(writes)('%s refuses a name that is not a permission with 400 invalid_scope, writing nothing', async (_n, method, path, body) => {
    query.mockResolvedValue({ rows: [storedKey(['people:read'])] });
    const res = await request(adminApp())[method](path).send({ ...body, scopes: ['people:read', 'users:read'] }); // vocabulary-allow: the retired name, quoted to refuse it
    expect(res.status).toBe(400);
    expect(errorReply.parse(res.body).error).toMatchObject({ code: 'invalid_scope', details: { invalid_permissions: ['users:read'] } }); // vocabulary-allow: the retired name, quoted to refuse it
    expect(query.mock.calls.some(([sql]) => /INSERT INTO|UPDATE api_keys/.test(sql))).toBe(false);
  });

  it('a stored name that is not a permission grants nothing for it', () => {
    expect(grantedKeyPermissions(['users:read', 'people:read', 'admin:full '], ['admin.directory.users:GET', 'users:read'])) // vocabulary-allow: the retired name, quoted to refuse it
      .toEqual(['people:read', 'admin.directory.users:GET']);
    // A relay pattern stored as a scope is not a permission name either.
    expect(grantedKeyPermissions(['admin.directory.users:GET'], [])).toEqual([]);
    expect(grantedKeyPermissions(null, null)).toEqual([]);
    expect(grantedPairingScopes(['mtp:poll', 'mtp:read'])).toEqual(['mtp:read']); // vocabulary-allow: the retired name, quoted to refuse it
  });

  it('the key a request carries holds only permission names and relay patterns', async () => {
    query.mockResolvedValue({ rows: [storedKey(['people:read'], { scopes: ['people:read'], relay_patterns: ['admin.directory.users:GET'] })] });
    const res = await request(keyApp()).get('/x').set('X-API-Key', KEY);
    expect(res.status).toBe(200);
    expect(res.body.permissions).toEqual(['people:read', 'admin.directory.users:GET']);
  });
});
