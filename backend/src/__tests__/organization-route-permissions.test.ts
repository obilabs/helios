/**
 * The organization router keeps every route's guards while its replies move to
 * core's shapes (7b-3: the organization and settings section; 7b-4: the
 * /users section).
 *
 * 1. The guard chain of all 45 routes (requirePermission and guardTarget, in
 *    order) is pinned as written: a change to any of them fails here.
 * 2. Through the real router, each guarded route refuses a session missing
 *    exactly its permission (holding every other permission the section
 *    names) with 403 naming it, before the database is read, and a session
 *    holding only that permission gets past the guard.
 * 3. The inline target-rule refusals, the field-permission refusal and the
 *    admin:full and own-role refusals stay, in core's error shape through
 *    lib/refusals.ts (7c-1: the shared refusals).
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

/**
 * Every route's guard chain, as on main before 7b-3: the permissions and target checks are unchanged,
 * and the checks for retired field names and for the id's form come only after them.
 */
const GUARDS = [
  "router.get('/setup/status'",
  "router.post('/setup'",
  "router.get('/current', optionalAuth",
  "router.put('/settings', requirePermission('organization:write')",
  "router.get('/field-drift', requirePermission('people:read')",
  "router.post('/field-drift/:id/resolve', requirePermission('people:write')",
  "router.get('/sync-settings', requirePermission('sync:read')",
  "router.put('/sync-settings', requirePermission('settings:write'), refuseOldSyncSettings",
  "router.get('/users', requirePermission('people:read'), refuseOldPeopleQuery",
  "router.get('/users/details', requirePermission('people:read'), refuseOldPeopleQuery",
  "router.get('/users/google-only', requirePermission('people:read')",
  "router.get('/users/count', requirePermission('people:read')",
  "router.get('/users/export', requirePermission('people:read')",
  "router.get('/users/stats', requirePermission('people:read')",
  "router.get('/users/:person_id', requirePermission('people:read'), heliosIdOnly, deletedForAdmins",
  "router.get('/users/:person_id/details', requirePermission('people:read'), heliosIdOnly, deletedForAdmins",
  "router.post('/users', requirePermission(['people:write', 'passwords:write']), refuseOldCreateNames",
  "router.put('/users/:person_id', requirePermission('people:write'), guardTarget('person_id'), refuseOldUpdateNames",
  "router.put('/users/:person_id/email', requirePermission('people:write'), guardTarget('person_id')",
  "router.get('/users/:person_id/snapshots', requirePermission('people:read'), heliosIdOnly, deletedForAdmins",
  "router.get('/sync-status', requirePermission('sync:read')",
  "router.delete('/users/:person_id', requirePermission('people:delete'), guardTarget('person_id', { removesAccess: true }), refuseOldDeleteNames, heliosIdOnly",
  "router.patch('/users/:person_id/status', requirePermission('accounts:write'), guardTarget('person_id'), refuseOldStatusNames, heliosIdOnly",
  "router.patch('/users/:person_id/restore', requirePermission('people:delete'), guardTarget('person_id'), heliosIdOnly",
  "router.post('/users/:person_id/reset-password', requirePermission('passwords:write'), guardTarget('person_id'), heliosIdOnly",
  "router.get('/users/:person_id/activity', requirePermission('audit:read'), heliosIdOnly, deletedForAdmins",
  "router.get('/users/:person_id/groups', requirePermission('groups:read'), heliosIdOnly, deletedForAdmins",
  "router.get('/stats', requirePermission('people:read')",
  "router.get('/admins', requirePermission('roles:read')",
  "router.post('/admins/promote/:person_id', requirePermission('roles:write'), guardTarget('person_id'), heliosIdOnly",
  "router.put('/users/:person_id/role', requirePermission('roles:write'), guardTarget('person_id'), heliosIdOnly",
  "router.post('/admins/demote/:person_id', requirePermission('roles:write'), guardTarget('person_id', { removesAccess: true }), heliosIdOnly",
  "router.post('/users/:person_id/block', requirePermission('accounts:write'), guardTarget('person_id', { removesAccess: true }), refuseOldBlockNames, heliosIdOnly",
  "router.post('/users/:person_id/transfer', requirePermission('data_transfers:write'), guardTarget('person_id'), refuseOldTransferNames, heliosIdOnly",
  "router.post('/users/:person_id/reassign-reports', requirePermission('people:write'), heliosIdOnly",
  "router.get('/users/:person_id/email-settings', requirePermission('mail_forwarding:write'), guardTarget('person_id'), heliosIdOnly",
  "router.post('/users/:person_id/email-settings', requirePermission('mail_forwarding:write'), guardTarget('person_id'), refuseOldEmailSettingNames, heliosIdOnly",
  "router.get('/users/:person_id/google-license', requirePermission('platform_licenses:read'), heliosIdOnly, deletedForAdmins",
  "router.put('/users/:person_id/google-license', requirePermission('platform_licenses:write'), guardTarget('person_id'), refuseOldLicenceNames, heliosIdOnly",
  "router.delete('/users/:person_id/google-license', requirePermission('platform_licenses:write'), guardTarget('person_id'), refuseOldLicenceNames, heliosIdOnly",
  "router.get('/delegations', requirePermission('mail_delegates:write')",
  "router.post('/delegations', requirePermission('mail_delegates:write'), refuseOldDelegationNames",
  "router.delete('/delegations', requirePermission('mail_delegates:write'), refuseOldDelegationNames",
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

/** The /users section's routes (7b-4), every permission each one names. */
const USERS: Case[] = [
  ['get', '/o/users', 'people:read'],
  ['get', '/o/users/details', 'people:read'],
  ['get', '/o/users/google-only', 'people:read'],
  ['get', '/o/users/count', 'people:read'],
  ['get', '/o/users/export', 'people:read'],
  ['get', '/o/users/stats', 'people:read'],
  ['get', `/o/users/${ID}`, 'people:read'],
  ['get', `/o/users/${ID}/details`, 'people:read'],
  ['post', '/o/users', 'people:write'],
  ['post', '/o/users', 'passwords:write'],
  ['put', `/o/users/${ID}`, 'people:write'],
  ['put', `/o/users/${ID}/email`, 'people:write'],
  ['get', `/o/users/${ID}/snapshots`, 'people:read'],
  ['delete', `/o/users/${ID}`, 'people:delete'],
  ['patch', `/o/users/${ID}/status`, 'accounts:write'],
  ['patch', `/o/users/${ID}/restore`, 'people:delete'],
  ['post', `/o/users/${ID}/reset-password`, 'passwords:write'],
  ['get', `/o/users/${ID}/activity`, 'audit:read'],
  ['get', `/o/users/${ID}/groups`, 'groups:read'],
  ['put', `/o/users/${ID}/role`, 'roles:write'],
  ['post', `/o/users/${ID}/block`, 'accounts:write'],
  ['post', `/o/users/${ID}/transfer`, 'data_transfers:write'],
  ['post', `/o/users/${ID}/reassign-reports`, 'people:write'],
  ['get', `/o/users/${ID}/email-settings`, 'mail_forwarding:write'],
  ['post', `/o/users/${ID}/email-settings`, 'mail_forwarding:write'],
  ['get', `/o/users/${ID}/google-license`, 'platform_licenses:read'],
  ['put', `/o/users/${ID}/google-license`, 'platform_licenses:write'],
  ['delete', `/o/users/${ID}/google-license`, 'platform_licenses:write'],
];

/** What a session holding only `permission` needs to pass a route's guard. */
function onlyFor(path: string, method: string, permission: string): string[] {
  return method === 'post' && path === '/o/users' ? ['people:write', 'passwords:write'] : [permission];
}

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
    expect(res.body.error.code).toBe('forbidden');
    expect(res.body.error.details).toEqual({ permission });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each(SECTION)('%s %s gets past the guard with %s', async (method, path, permission) => {
    currentUser = { userId: '10000000-0000-4000-8000-000000000009', organizationId: ORG, permissions: [permission] };
    const res = await request(app())[method](path).send({});
    expect(res.body?.error?.details?.permission).toBeUndefined();
  });

  it('every /users route is in the section list', () => {
    const declared = GUARDS.filter((g) => g.includes("('/users")).length;
    expect(new Set(USERS.map(([m, p]) => `${m} ${p}`)).size).toBe(declared);
  });

  it.each(USERS)('%s %s is refused without %s (every other permission held), before the database is read', async (method, path, permission) => {
    const others = [...new Set(USERS.map((r) => r[2]))].filter((p) => p !== permission);
    currentUser = { userId: ID, organizationId: ORG, permissions: others };
    const res = await request(app())[method](path).send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
    expect(res.body.error.details).toEqual({ permission });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each(USERS)('%s %s gets past the guard with %s', async (method, path, permission) => {
    currentUser = { userId: '10000000-0000-4000-8000-000000000009', organizationId: ORG, permissions: onlyFor(path, method, permission) };
    const res = await request(app())[method](path).send({});
    expect(res.body?.error?.details?.permission).toBeUndefined();
  });

  it('the /users section keeps its inline target-rule, field-permission and role refusals', () => {
    const kept = [
      "return refusePermission(res, 'admin:full', 'Only an administrator can unblock an account');",
      "return refusePermission(res, 'admin:full', 'Only an owner or administrator can grant roles');",
      "return refuseForbidden(res, 'This role change is not allowed for you.');",
      "return refusePermission(res, missing[1], 'You do not have permission to change this field.');",
      "const callerIsAdmin = sessionHolds(req.user, 'admin:full');",
      // Create: a privileged role is never set at creation, a new account starts as a member.
      "return fail(res, 400, 'role_not_allowed', 'An administrator cannot be created directly. Create the account as a user, then grant administrator access in Settings > Roles & Admins.');",
      "return fail(res, 400, 'role_not_allowed', 'A new account starts as a member. Grant another role after it is created.');",
      // Update: administrator access is never granted by editing a person.
      "return fail(res, 400, 'role_not_allowed', 'Administrator access cannot be granted by editing a user. Grant it in Settings > Roles & Admins.');",
      // Delete: nobody deletes themselves.
      "return fail(res, 400, 'self_delete', 'You cannot delete yourself');",
      "const missing = moreAsked.find(([sent, perm]) => sent && !sessionHolds(req.user, perm));",
      "const mayChangeGroups = sessionHolds(req.user, 'groups:write');",
    ];
    for (const line of kept) expect([line, source.includes(line)]).toEqual([line, true]);
    // checkTarget refusals: field difference, create, update, status and role.
    // Reports that move are judged in refusedReassignment, which three routes share;
    // the receiver of a transfer is looked up in transferReceiver, which two share.
    expect(source.split('if (!d.ok) return refuseTarget(res, d);').length - 1).toBe(2);
    expect(source.split('if (!d.ok && d.status !== 404) return refuseTarget(res, d);').length - 1).toBe(1);
    expect(source.split('        return refuseTarget(res, d);').length - 1).toBe(1);
    expect(source.split('await refusedReassignment(req, res, organizationId').length - 1).toBe(3);
    expect(source.split('await transferReceiver(res, organizationId').length - 1).toBe(2);
    // The own-role refusal is on promote and on PUT /users/:userId/role.
    expect(source.split("return fail(res, 400, 'own_role', 'You cannot change your own role');").length - 1).toBe(2);
  });

  it('the inline target-rule, admin:full and own-role refusals stay', () => {
    const kept = [
      "if (!d.ok && d.status !== 404) return refuseTarget(res, d);",
      "await personMailbox(organizationId, userId, req.user!.userId, 'read');",
      "await personMailbox(organizationId, userId, req.user!.userId, 'change');",
      "return refusePermission(res, 'admin:full', 'Only administrators can promote users');",
      "return fail(res, 400, 'own_role', 'You cannot change your own role');",
      "return refusePermission(res, 'admin:full', 'Only administrators can demote users');",
      "return fail(res, 400, 'own_role', 'You cannot demote yourself');",
    ];
    for (const line of kept) expect([line, source.includes(line)]).toEqual([line, true]);
    // The mailbox refusal is on both delegation writes (one shared check, lib/mailbox-account.ts).
    expect(source.split('await namedMailbox(').length - 1).toBe(1);
    expect(source.split('await delegationTarget(req, res, ').length - 1).toBe(2);
    // No refusal in this router is left in the old shape.
    expect(source).not.toMatch(/json\(\{\s*success: false/);
  });
});
