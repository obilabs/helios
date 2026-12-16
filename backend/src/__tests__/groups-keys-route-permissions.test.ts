/**
 * Every Groups and API key route keeps the permission it had before the move
 * to core's reply shapes (PR 7b-2), shown through the real routers: a session
 * without the permission is refused with 403 naming it, before the database is
 * read; a session holding only that permission gets past the guard. Member
 * add and remove also keep the target rule (guardKnownTarget) after it.
 *
 * The routes added by 7b-2 (the /details side routes and the core member
 * list) take the read permission of the route they came from.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const mockQuery = jest.fn(async (): Promise<{ rows: unknown[]; rowCount: number }> => ({ rows: [], rowCount: 0 }));
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: async (work: () => Promise<unknown>) => work() },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

let currentUser: Record<string, unknown> | null;
const stubSession = (req: any, res: any, next: any) => {
  if (!currentUser) return res.status(401).json({ error: { code: 'unauthorized', message: 'Sign in to continue.' } });
  req.user = currentUser;
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({ requireAuth: stubSession, authenticateToken: stubSession }));

const groups = (await import('../routes/access-groups.routes.js')).default;
const keys = (await import('../routes/api-keys.routes.js')).default;

const ORG = '00000000-0000-4000-8000-000000000001';
const ID = '10000000-0000-4000-8000-000000000001';
const OTHER = '10000000-0000-4000-8000-000000000002';

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/g', groups);
  a.use('/k', keys);
  return a;
}

type Case = [method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, permission: string];

/** Every route and its permission (unchanged from before 7b-2; the new ones marked). */
const ROUTES: Case[] = [
  ['get', '/g', 'groups:read'],
  ['get', '/g/details', 'groups:read'], // new: Helios fields beside the core list
  ['get', `/g/${ID}`, 'groups:read'],
  ['get', `/g/${ID}/members`, 'groups:read'], // new: members moved out of GET /:id
  ['get', `/g/${ID}/members/details`, 'groups:read'], // new
  ['put', `/g/${ID}`, 'groups:write'],
  ['delete', `/g/${ID}`, 'groups:delete'],
  ['post', '/g', 'groups:write'],
  ['post', `/g/${ID}/members`, 'groups:write'],
  ['delete', `/g/${ID}/members/${OTHER}`, 'groups:delete'],
  ['get', `/g/${ID}/rules`, 'groups:read'],
  ['post', `/g/${ID}/rules`, 'groups:write'],
  ['put', `/g/${ID}/rules/${OTHER}`, 'groups:write'],
  ['delete', `/g/${ID}/rules/${OTHER}`, 'groups:delete'],
  ['post', `/g/${ID}/evaluate`, 'groups:write'],
  ['post', `/g/${ID}/apply-rules`, 'groups:write'],
  ['put', `/g/${ID}/membership-type`, 'groups:write'],
  ['post', `/g/${ID}/sync/google`, 'sync:write'],
  ['get', `/g/${ID}/sync/status`, 'groups:read'],
  ['post', '/k', 'admin:full'],
  ['get', '/k', 'api_keys:read'],
  ['get', '/k/details', 'api_keys:read'], // new
  ['get', `/k/${ID}`, 'api_keys:read'],
  ['patch', `/k/${ID}`, 'admin:full'],
  ['delete', `/k/${ID}`, 'admin:full'],
  ['post', `/k/${ID}/renew`, 'admin:full'],
  ['get', `/k/${ID}/usage`, 'api_keys:read'],
];

beforeEach(() => {
  mockQuery.mockClear();
});

describe('Groups and API key routes keep their permissions', () => {
  it.each(ROUTES)('%s %s is refused without %s, before the database is read', async (method, path, permission) => {
    // Every other permission the two routers use, but not this one.
    const others = [...new Set(ROUTES.map((r) => r[2]))].filter((p) => p !== permission && p !== 'admin:full');
    currentUser = { userId: OTHER, organizationId: ORG, permissions: others };
    const res = await request(app())[method](path).send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
    expect(res.body.error.details).toEqual({ permission });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each(ROUTES)('%s %s gets past the guard with %s', async (method, path, permission) => {
    currentUser = { userId: OTHER, organizationId: ORG, permissions: [permission] };
    const res = await request(app())[method](path).send({});
    expect(res.body?.error?.details?.permission).toBeUndefined();
  });

  it('every route in the two routers is in the table, with the same permission', () => {
    const read = (f: string) => readFileSync(fileURLToPath(new URL(`../routes/${f}`, import.meta.url)), 'utf8');
    const declared = (src: string, prefix: string) =>
      [...src.matchAll(/router\.(get|post|put|patch|delete)\('([^']+)',\s*requirePermission\('([^']+)'\)/g)]
        .map(([, m, p, perm]) => `${m} ${prefix}${p === '/' ? '' : p} ${perm}`);
    const found = [...declared(read('access-groups.routes.ts'), '/g'), ...declared(read('api-keys.routes.ts'), '/k')]
      .map((s) => s.replace(/:id/g, ID).replace(/:(userId|ruleId)/g, OTHER));
    expect(found.sort()).toEqual(ROUTES.map(([m, p, perm]) => `${m} ${p} ${perm}`).sort());
    // Every route of each router is guarded (no route without requirePermission).
    for (const f of ['access-groups.routes.ts', 'api-keys.routes.ts']) {
      const all = [...read(f).matchAll(/router\.(get|post|put|patch|delete)\(/g)].length;
      expect([f, all]).toEqual([f, declared(read(f), '').length]);
    }
  });

  it('member add and remove still apply the target rule after the permission', () => {
    const src = readFileSync(fileURLToPath(new URL('../routes/access-groups.routes.ts', import.meta.url)), 'utf8');
    expect(src).toContain("router.post('/:id/members', requirePermission('groups:write'), guardKnownTarget((r) => r.body?.userId)");
    expect(src).toContain("router.delete('/:id/members/:userId', requirePermission('groups:delete'), guardKnownTarget((r) => r.params.userId)");
  });
});
