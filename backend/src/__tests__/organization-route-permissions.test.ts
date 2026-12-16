/**
 * The organization router keeps every route's guards while its replies move to
 * core's shapes (PR 7b-3: the organization and settings section; the /users
 * section follows).
 *
 * 1. The guard chain of all 42 routes (requirePermission and guardTarget, in
 *    order) is pinned as written: a change to any of them fails here.
 * 2. Through the real router, each guarded route of the organization and
 *    settings section refuses a session without its permission with 403
 *    naming it, before the database is read, and a session holding only that
 *    permission gets past the guard.
 * 3. The inline target-rule refusals (field difference, delegations) and the
 *    admin:full and own-role refusals on promote and demote keep their body.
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
jest.unstable_mockModule('../services/cache.service.js', () => ({
  cacheService: {
    get: async (): Promise<null> => null,
    set: async (): Promise<void> => undefined,
    del: async (): Promise<void> => undefined,
    invalidateDirectory: async (): Promise<void> => undefined,
  },
}));

let currentUser: Record<string, unknown> | null;
const stubSession = (req: any, res: any, next: any) => {
  if (!currentUser) return res.status(401).json({ error: { code: 'unauthorized', message: 'Sign in to continue.' } });
  req.user = currentUser;
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({
  requireAuth: stubSession, authenticateToken: stubSession, optionalAuth: (_req: any, _res: any, next: any) => next(),
}));

const organization = (await import('../routes/organization.routes.js')).default;

const ORG = '00000000-0000-4000-8000-000000000001';
const ID = '10000000-0000-4000-8000-000000000001';

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/o', organization);
  return a;
}

const source = readFileSync(fileURLToPath(new URL('../routes/organization.routes.ts', import.meta.url)), 'utf8');

/** Every route's guard chain, as on main before 7b-3 (unchanged). */
const GUARDS = [
  "router.get('/setup/status'",
  "router.post('/setup'",
  "router.get('/current', optionalAuth",
  "router.put('/settings', requirePermission('organization:write')",
  "router.get('/field-drift', requirePermission('people:read')",
  "router.post('/field-drift/:id/resolve', requirePermission('people:write')",
  "router.get('/sync-settings', requirePermission('sync:read')",
  "router.put('/sync-settings', requirePermission('settings:write')",
  "router.get('/users', requirePermission('people:read')",
  "router.get('/users/count', requirePermission('people:read')",
  "router.get('/users/export', requirePermission('people:read')",
  "router.get('/users/stats', requirePermission('people:read')",
  "router.get('/users/validate-delegate', requirePermission('mail_delegates:write')",
  "router.get('/users/:userId', requirePermission('people:read')",
  "router.post('/users', requirePermission(['people:write', 'passwords:write'])",
  "router.put('/users/:userId', requirePermission('people:write'), guardTarget('userId')",
  "router.get('/users/:userId/snapshots', requirePermission('people:read')",
  "router.get('/sync-status', requirePermission('sync:read')",
  "router.delete('/users/:userId', requirePermission('people:delete'), guardTarget('userId', { removesAccess: true })",
  "router.patch('/users/:userId/status', requirePermission('accounts:write'), guardTarget('userId')",
  "router.patch('/users/:userId/restore', requirePermission('people:delete'), guardTarget('userId')",
  "router.post('/users/:userId/reset-password', requirePermission('passwords:write'), guardTarget('userId')",
  "router.get('/users/:userId/activity', requirePermission('audit:read')",
  "router.get('/users/:userId/groups', requirePermission('groups:read')",
  "router.get('/stats', requirePermission('people:read')",
  "router.get('/admins', requirePermission('roles:read')",
  "router.post('/admins/promote/:userId', requirePermission('roles:write'), guardTarget('userId')",
  "router.put('/users/:userId/role', requirePermission('roles:write'), guardTarget('userId')",
  "router.post('/admins/demote/:userId', requirePermission('roles:write'), guardTarget('userId', { removesAccess: true })",
  "router.post('/users/:userId/block', requirePermission('accounts:write'), guardTarget('userId', { removesAccess: true })",
  "router.post('/users/:userId/transfer', requirePermission('data_transfers:write'), guardTarget('userId')",
  "router.post('/users/:userId/reassign-reports', requirePermission('people:write')",
  "router.get('/users/:userId/email-settings', requirePermission('mail_forwarding:write'), guardTarget('userId')",
  "router.post('/users/:userId/email-settings', requirePermission('mail_forwarding:write'), guardTarget('userId')",
  "router.get('/users/:userId/google-license', requirePermission('platform_licenses:read')",
  "router.put('/users/:userId/google-license', requirePermission('platform_licenses:write'), guardTarget('userId')",
  "router.delete('/users/:userId/google-license', requirePermission('platform_licenses:write'), guardTarget('userId')",
  "router.get('/delegations', requirePermission('mail_delegates:write')",
  "router.post('/delegations', requirePermission('mail_delegates:write')",
  "router.delete('/delegations', requirePermission('mail_delegates:write')",
  "router.get('/license-limits', requirePermission('platform_licenses:read')",
  "router.put('/license-limits', requirePermission('settings:write')",
];

type Case = [method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, permission: string];

/** The organization and settings section's guarded routes (7b-3). */
const SECTION: Case[] = [
  ['put', '/o/settings', 'organization:write'],
  ['get', '/o/field-drift', 'people:read'],
  ['post', `/o/field-drift/${ID}/resolve`, 'people:write'],
  ['get', '/o/sync-settings', 'sync:read'],
  ['put', '/o/sync-settings', 'settings:write'],
  ['get', '/o/sync-status', 'sync:read'],
  ['get', '/o/stats', 'people:read'],
  ['get', '/o/admins', 'roles:read'],
  ['post', `/o/admins/promote/${ID}`, 'roles:write'],
  ['post', `/o/admins/demote/${ID}`, 'roles:write'],
  ['get', '/o/delegations', 'mail_delegates:write'],
  ['post', '/o/delegations', 'mail_delegates:write'],
  ['delete', '/o/delegations', 'mail_delegates:write'],
  ['get', '/o/license-limits', 'platform_licenses:read'],
  ['put', '/o/license-limits', 'settings:write'],
];

beforeEach(() => {
  mockQuery.mockClear();
});

describe('organization router guards', () => {
  it('every route keeps its guard chain, in order', () => {
    const found = [...source.matchAll(/^router\.(?:get|post|put|patch|delete)\(.*?(?=, async \(req)/gm)].map((m) => m[0]);
    expect(found).toEqual(GUARDS);
  });

  it.each(SECTION)('%s %s is refused without %s, before the database is read', async (method, path, permission) => {
    const others = [...new Set(SECTION.map((r) => r[2]))].filter((p) => p !== permission);
    currentUser = { userId: ID, organizationId: ORG, permissions: others };
    const res = await request(app())[method](path).send({});
    expect(res.status).toBe(403);
    expect(res.body.requiredPermission).toBe(permission);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each(SECTION)('%s %s gets past the guard with %s', async (method, path, permission) => {
    currentUser = { userId: '10000000-0000-4000-8000-000000000009', organizationId: ORG, permissions: [permission] };
    const res = await request(app())[method](path).send({});
    expect(res.body?.requiredPermission).toBeUndefined();
  });

  it('the inline target-rule, admin:full and own-role refusals keep their body', () => {
    const kept = [
      "if (!d.ok && d.status !== 404) return res.status(d.status ?? 403).json({ success: false, code: d.code, error: d.error });",
      "return res.status(mailboxCheck.status ?? 403).json({ success: false, code: mailboxCheck.code, error: mailboxCheck.error });",
      "error: 'Only administrators can promote users'",
      "return res.status(400).json({ success: false, error: 'You cannot change your own role' });",
      "error: 'Only administrators can demote users'",
      "error: 'You cannot demote yourself'",
    ];
    for (const line of kept) expect([line, source.includes(line)]).toEqual([line, true]);
    // The mailbox refusal is on both delegation writes.
    expect(source.split('json({ success: false, code: mailboxCheck.code, error: mailboxCheck.error })').length - 1).toBe(2);
  });
});
