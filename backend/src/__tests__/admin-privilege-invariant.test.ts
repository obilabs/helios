/**
 * Enforcement tests for the security principle:
 *
 *   "Admin is bootstrapped once, then only granted — never self-served."
 *   (_north_star/PRINCIPLES.md → Engineering & Security #1)
 *
 * What these tests pin down (fail the build on regression):
 *   1. The first-run bootstrap (POST /organization/setup) closes permanently
 *      once an organization exists (409).
 *   2. No account-creation endpoint grants admin from request input — a
 *      request attempting to set a privileged role does NOT produce an admin
 *      (single-user create, and bulk import).
 *   3. Elevation to admin is a SEPARATE, admin-gated, audited route
 *      (POST /organization/admins/promote/:userId) — non-admins are rejected.
 *   4. LAST-ADMIN GUARD: delete / demote / suspend / deactivate / block of
 *      the final remaining active admin is refused on every path (409, the
 *      target rule in lib/account-guard.ts).
 *   5. Self-signup posture: better-auth public sign-up is disabled and
 *      privileged fields are not client-inputtable.
 *
 * Real handlers are exercised through the router via supertest, with the
 * database and external services mocked (no live Postgres / Google needed).
 * Auth uses the REAL middleware/auth.ts and requirePermission, with the
 * better-auth session lookup reading a test session cookie.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { sessionCookie, sessionFromHeaders } from './helpers/session-cookie.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// ---- mocks (must be registered before the dynamic imports) ----

type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
// A transaction that fails rolls back: the statements it ran are noted, so a
// test can tell a committed change from one that was undone.
const rolledBack = new Set<number>();
const mockInTransaction = async <T>(work: () => Promise<T>): Promise<T> => {
  const first = mockQuery.mock.calls.length;
  try {
    return await work();
  } catch (error) {
    for (let i = first; i < mockQuery.mock.calls.length; i++) rolledBack.add(i);
    throw error;
  }
};
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: mockInTransaction },
}));

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// better-auth: the session is the test cookie (helpers/session-cookie.ts),
// read by the REAL authenticateToken and requirePermission.
jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: { api: { getSession: sessionFromHeaders } },
}));


jest.unstable_mockModule('../services/password-setup.service.js', () => ({
  PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'sent', queueId: 'q' })) },
}));

jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({
  syncScheduler: { getOrganizationStats: jest.fn(async () => ({})) },
}));

jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: {
    createUser: jest.fn(async () => ({ success: false, error: 'not in test' })),
    updateUser: jest.fn(async () => ({ success: true })),
    deleteUser: jest.fn(async () => ({ success: true })),
    suspendUser: jest.fn(async () => ({ success: true })),
    getUserGroups: jest.fn(async () => ({ success: true, data: [] })),
    removeUserFromGroup: jest.fn(async () => ({ success: true })),
  },
  GoogleWorkspaceService: class {},
}));

const mockTrackUserChange = jest.fn(async () => undefined);
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({
  activityTracker: { trackUserChange: mockTrackUserChange },
}));

const auditLog = jest.fn<(entry: any) => Promise<undefined>>(async () => undefined);
// The required write (role changes): resolves with a row id, or throws when
// the row cannot be written.
const auditLogRequired = jest.fn<(entry: any) => Promise<string>>(async () => 'audit-row-1');
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: auditLog, logRequired: auditLogRequired },
  AuditActions: { ACCOUNT_ROLE_CHANGE: 'account.role.change' },
}));

// bulk-operations.service dependencies (unit-tested in the same file)
jest.unstable_mockModule('../services/queue.service.js', () => ({
  queueService: { addJob: jest.fn(), getQueue: jest.fn() },
}));
jest.unstable_mockModule('../services/csv-parser.service.js', () => ({
  csvParserService: { parse: jest.fn(), validate: jest.fn() },
}));
jest.unstable_mockModule('../websocket/bulk-operations.gateway.js', () => ({
  bulkOperationEvents: { emitProgress: jest.fn(), emitCompleted: jest.fn(), emitFailed: jest.fn() },
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');
const { BulkOperationsService } = await import('../services/bulk-operations.service.js');

// ---- fixtures ----

const ORG_ID = 'org-1';

function tokenFor(role: string, userId: string): string {
  return sessionCookie({ userId, email: `${userId}@corp.test`, role, organizationId: ORG_ID });
}

const ADMIN_TOKEN = tokenFor('admin', 'admin-1');
const USER_TOKEN = tokenFor('user', 'user-1');

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/organization', organizationRouter);
  return app;
}

/**
 * Prime the DB mock. Queries are routed by SQL fragment:
 *  - orgExists          → 'SELECT id FROM organizations LIMIT 1'
 *  - targetUser         → the per-route target-user lookup
 *  - otherActiveAdmins  → the target rule's "no other active admin" fact
 * Everything else returns empty rows / a generic RETURNING row.
 */
function primeDb(opts: {
  orgExists?: boolean;
  targetUser?: Record<string, unknown> | null;
  otherActiveAdmins?: number;
  emailTaken?: boolean;
}): void {
  mockQuery.mockImplementation(async (text: string, params?: unknown[]) => {
    // The target rule (lib/account-guard.ts): the caller is an admin acting
    // on the target person; the target is an administrator when its role is
    // admin, and the last one when no other active admin remains.
    if (text.includes('core_may_act_on_person')) {
      if (!opts.targetUser) return { rows: [] };
      const targetIsAdmin = opts.targetUser.role === 'admin';
      return { rows: [{
        person_id: opts.targetUser.id,
        may_act: true,
        target_is_owner: false,
        target_is_admin: targetIsAdmin,
        no_other_owner: true,
        no_other_admin: (opts.otherActiveAdmins ?? 1) === 0,
      }] };
    }
    // The auth middleware's per-request check (lib/session-gate.ts): an active
    // account; the role comes from the database (admin-* ids hold admin).
    if (text.includes('FROM accounts a JOIN people p')) {
      return { rows: [{
        account_status: 'active', person_deleted_at: null, must_change_password: false,
        permissions: (String(params?.[0]).startsWith('admin')) ? ['admin:full'] : ['ai:write'], is_owner: false, is_contact: false,
      }] };
    }
    if (text.includes('SELECT id FROM organizations LIMIT 1')) {
      return { rows: opts.orgExists === false ? [] : [{ id: ORG_ID }] };
    }
    // Core writes (lib/person-store.ts, lib/accounts.ts).
    if (text.includes('INSERT INTO people')) return { rows: [{ id: 'new-user-1' }], rowCount: 1 };
    if (text.includes('helios_delete_person')) return { rows: [{ done: true }], rowCount: 1 };
    if (/^\s*(INSERT INTO accounts|INSERT INTO account_roles|DELETE FROM account_roles|UPDATE accounts)/.test(text)) {
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('FROM person_directory WHERE id = $1') && params?.[0] === 'new-user-1') {
      return { rows: [{
        id: 'new-user-1', email: 'new@corp.test', first_name: 'New', last_name: 'User', role: 'user',
        is_active: true, is_external_admin: false, created_at: new Date().toISOString(),
      }] };
    }
    if (text.includes('SELECT id FROM person_directory WHERE lower(email)')) {
      return { rows: opts.emailTaken ? [{ id: 'existing-1' }] : [] };
    }
    if (text.includes('reports_to_id = $2')) {
      return { rows: [] }; // no-orphans policy: nobody reports to the target in these cases
    }
    if (text.includes('SELECT account_id FROM person_directory')) {
      return { rows: opts.targetUser ? [{ account_id: opts.targetUser.id, ...opts.targetUser }] : [] };
    }
    if (text.includes('FROM person_directory')) {
      // Also the reply's read of core's person item, which carries the timestamps.
      const stamp = '2026-12-01T00:00:00.000Z';
      return { rows: opts.targetUser ? [{ created_at: stamp, updated_at: stamp, ...opts.targetUser }] : [] };
    }
    // audit rows, log_activity, security_events, sessions, etc.
    return { rows: [] };
  });
}

function queriesMatching(fragment: string): string[] {
  return mockQuery.mock.calls.map((c) => c[0]).filter((q) => q.includes(fragment));
}

/** Statements containing `fragment` that were not rolled back. */
function committedMatching(fragment: string): string[] {
  return mockQuery.mock.calls
    .map((c, i) => ({ q: c[0], i }))
    .filter(({ q, i }) => q.includes(fragment) && !rolledBack.has(i))
    .map(({ q }) => q);
}

const roleChanges = (targetId: string) =>
  auditLogRequired.mock.calls.filter(([e]) => e.action === 'account.role.change' && e.targetId === targetId);

beforeEach(() => {
  mockQuery.mockReset();
  rolledBack.clear();
  auditLogRequired.mockReset();
  auditLogRequired.mockImplementation(async () => 'audit-row-1');
  mockTrackUserChange.mockClear();
});

// ---------------------------------------------------------------------------
// 1. Bootstrap closes permanently
// ---------------------------------------------------------------------------

describe('bootstrap: POST /organization/setup', () => {
  it('refuses with 409 once an organization exists (idempotent-closed)', async () => {
    primeDb({ orgExists: true });
    const res = await request(buildApp())
      .post('/organization/setup')
      .send({
        organization_name: 'Evil Corp',
        organization_domain: 'evil.test',
        admin_email: 'attacker@evil.test',
        admin_password: 'password123',
        admin_first_name: 'A',
        admin_last_name: 'B',
      });

    expect(res.status).toBe(409);
    // and no admin was created
    expect(queriesMatching('INSERT INTO people')).toHaveLength(0);
    expect(queriesMatching('INSERT INTO accounts')).toHaveLength(0);
    expect(queriesMatching('INSERT INTO account_roles')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Account creation never grants admin from request input
// ---------------------------------------------------------------------------

describe('creation: POST /organization/users', () => {
  const validBody = {
    email: 'new@corp.test',
    first_name: 'New',
    last_name: 'User',
    password: 'password123',
  };

  it('rejects role=admin from the request body (400) and creates nothing', async () => {
    primeDb({});
    const res = await request(buildApp())
      .post('/organization/users')
      .set('Cookie', ADMIN_TOKEN)
      .send({ ...validBody, role: 'admin' });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Roles & Admins/);
    expect(queriesMatching('INSERT INTO people')).toHaveLength(0);
  });

  it('rejects role=super_admin and role=platform_owner too', async () => {
    for (const role of ['super_admin', 'platform_owner']) {
      primeDb({});
      const res = await request(buildApp())
        .post('/organization/users')
        .set('Cookie', ADMIN_TOKEN)
        .send({ ...validBody, role });
      expect(res.status).toBe(400);
      expect(queriesMatching('INSERT INTO people')).toHaveLength(0);
    }
  });

  it('rejects role=admin even when combined with isExternalAdmin', async () => {
    primeDb({});
    const res = await request(buildApp())
      .post('/organization/users')
      .set('Cookie', ADMIN_TOKEN)
      .send({ ...validBody, role: 'admin', isExternalAdmin: true });

    expect(res.status).toBe(400);
    expect(queriesMatching('INSERT INTO people')).toHaveLength(0);
  });

  it('is admin-gated: a non-admin cannot create accounts at all (403)', async () => {
    primeDb({});
    const res = await request(buildApp())
      .post('/organization/users')
      .set('Cookie', USER_TOKEN)
      .send({ ...validBody, role: 'user' });

    expect(res.status).toBe(403);
    expect(queriesMatching('INSERT INTO people')).toHaveLength(0);
  });

  it('creates a non-privileged account when role=user (the allowed path)', async () => {
    primeDb({});
    const res = await request(buildApp())
      .post('/organization/users')
      .set('Cookie', ADMIN_TOKEN)
      .send({ ...validBody, role: 'user' });

    expect(res.status).toBe(201);
    expect(queriesMatching('INSERT INTO people')).toHaveLength(1);
    expect(queriesMatching('INSERT INTO accounts')).toHaveLength(1);
    // the only role granted is core's member role, never owner or admin
    const grants = queriesMatching('INSERT INTO account_roles');
    expect(grants).toHaveLength(1);
    expect(grants[0]).toContain('core_member_role');
  });
});

describe('creation: bulk import (BulkOperationsService.createUser)', () => {
  it('refuses to create a user with a privileged role from import data', async () => {
    primeDb({});
    const service = new BulkOperationsService() as any;
    await expect(
      service.createUser({ email: 'evil@corp.test', first_name: 'E', last_name: 'V', role: 'admin' }, ORG_ID)
    ).rejects.toThrow(/privileged role/i);
    expect(queriesMatching('INSERT INTO people')).toHaveLength(0);
  });

  it('creates non-privileged users normally', async () => {
    primeDb({});
    const service = new BulkOperationsService() as any;
    const row = await service.createUser(
      { email: 'ok@corp.test', first_name: 'O', last_name: 'K', role: 'user' },
      ORG_ID
    );
    expect(row).toBeTruthy();
    // a person is made, and no role is ever granted from import data
    expect(queriesMatching('INSERT INTO people')).toHaveLength(1);
    expect(queriesMatching('INSERT INTO account_roles')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 3. Elevation is a separate, admin-gated, audited route
// ---------------------------------------------------------------------------

describe('elevation: POST /organization/admins/promote/:userId', () => {
  it('rejects a non-admin caller (403) and never touches the role column', async () => {
    primeDb({ targetUser: { id: '10000000-0000-4000-8000-000000000002', email: '10000000-0000-4000-8000-000000000002@corp.test', role: 'user' } });
    const res = await request(buildApp())
      .post('/organization/admins/promote/10000000-0000-4000-8000-000000000002')
      .set('Cookie', USER_TOKEN)
      .send({});

    expect(res.status).toBe(403);
    expect(queriesMatching('INSERT INTO account_roles')).toHaveLength(0);
  });

  it('rejects an unauthenticated caller (401)', async () => {
    primeDb({});
    const res = await request(buildApp()).post('/organization/admins/promote/10000000-0000-4000-8000-000000000002').send({});
    expect(res.status).toBe(401);
    expect(queriesMatching('INSERT INTO account_roles')).toHaveLength(0);
  });

  it('allows an admin caller and writes an audit record', async () => {
    primeDb({
      targetUser: { id: '10000000-0000-4000-8000-000000000002', email: '10000000-0000-4000-8000-000000000002@corp.test', first_name: 'U', last_name: 'Two', role: 'admin' },
    });
    const res = await request(buildApp())
      .post('/organization/admins/promote/10000000-0000-4000-8000-000000000002')
      .set('Cookie', ADMIN_TOKEN)
      .send({});

    expect(res.status).toBe(200);
    // granted (core account_roles), by the admin who asked
    expect(committedMatching('INSERT INTO account_roles')).toHaveLength(1);
    const grant = mockQuery.mock.calls.find((c) => c[0].includes('INSERT INTO account_roles'));
    expect(grant?.[1]).toEqual(['10000000-0000-4000-8000-000000000002', 'admin', 'admin-1']);
    // AUDITED elevation: one required row in the audit log, nothing in the old table
    expect(roleChanges('10000000-0000-4000-8000-000000000002')).toHaveLength(1);
    expect(queriesMatching('INSERT INTO audit_logs')).toHaveLength(0);
  });

  it('fails, and leaves the role unchanged, when the audit row cannot be written', async () => {
    primeDb({
      targetUser: { id: '10000000-0000-4000-8000-000000000002', email: '10000000-0000-4000-8000-000000000002@corp.test', first_name: 'U', last_name: 'Two', role: 'admin' },
    });
    auditLogRequired.mockRejectedValue(new Error('audit insert failed'));
    const res = await request(buildApp())
      .post('/organization/admins/promote/10000000-0000-4000-8000-000000000002')
      .set('Cookie', ADMIN_TOKEN)
      .send({});

    expect(res.status).toBe(500);
    expect(roleChanges('10000000-0000-4000-8000-000000000002')).toHaveLength(1);
    expect(queriesMatching('INSERT INTO account_roles')).toHaveLength(1);
    expect(committedMatching('INSERT INTO account_roles')).toHaveLength(0);
  });
});

describe('elevation cannot happen through the generic update route', () => {
  it('PUT /organization/users/:id rejects role=admin for a non-admin target (400)', async () => {
    primeDb({ targetUser: { id: '10000000-0000-4000-8000-000000000002', role: 'user' } });
    const res = await request(buildApp())
      .put('/organization/users/10000000-0000-4000-8000-000000000002')
      .set('Cookie', ADMIN_TOKEN)
      .send({ role: 'admin' });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Roles & Admins/);
    expect(queriesMatching('INSERT INTO account_roles')).toHaveLength(0);
    expect(queriesMatching('UPDATE people')).toHaveLength(0);
  });

  it('PUT /organization/users/:id is admin-gated (403 for non-admin)', async () => {
    primeDb({ targetUser: { id: '10000000-0000-4000-8000-000000000002', role: 'user' } });
    const res = await request(buildApp())
      .put('/organization/users/10000000-0000-4000-8000-000000000002')
      .set('Cookie', USER_TOKEN)
      .send({ role: 'admin' });

    expect(res.status).toBe(403);
    expect(queriesMatching('INSERT INTO account_roles')).toHaveLength(0);
    expect(queriesMatching('UPDATE people')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 4. Last-admin guard on every removal/demotion path
// ---------------------------------------------------------------------------

describe('last-admin guard', () => {
  it('DELETE /organization/users/:id refuses to delete the last admin', async () => {
    primeDb({
      targetUser: { id: 'a0000000-0000-4000-8000-000000000002', email: 'a0000000-0000-4000-8000-000000000002@corp.test', role: 'admin', status: 'active' },
      otherActiveAdmins: 0,
    });
    const res = await request(buildApp())
      .delete('/organization/users/a0000000-0000-4000-8000-000000000002')
      .set('Cookie', ADMIN_TOKEN);

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/last administrator/i);
    expect(queriesMatching('helios_delete_person')).toHaveLength(0);
  });

  it('DELETE succeeds when another active admin remains', async () => {
    primeDb({
      targetUser: { id: 'a0000000-0000-4000-8000-000000000002', email: 'a0000000-0000-4000-8000-000000000002@corp.test', role: 'admin', status: 'active' },
      otherActiveAdmins: 1,
    });
    const res = await request(buildApp())
      .delete('/organization/users/a0000000-0000-4000-8000-000000000002')
      .set('Cookie', ADMIN_TOKEN);

    expect(res.status).toBe(200);
    expect(queriesMatching('helios_delete_person')).toHaveLength(1);
  });

  it('POST /organization/admins/demote/:id refuses to demote the last admin', async () => {
    primeDb({
      targetUser: { id: 'a0000000-0000-4000-8000-000000000002', email: 'a0000000-0000-4000-8000-000000000002@corp.test', role: 'admin' },
      otherActiveAdmins: 0,
    });
    const res = await request(buildApp())
      .post('/organization/admins/demote/a0000000-0000-4000-8000-000000000002')
      .set('Cookie', ADMIN_TOKEN)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/last administrator/i);
    expect(queriesMatching('DELETE FROM account_roles')).toHaveLength(0);
  });

  it('demote succeeds (and is audited) when another active admin remains', async () => {
    primeDb({
      targetUser: { id: 'a0000000-0000-4000-8000-000000000002', email: 'a0000000-0000-4000-8000-000000000002@corp.test', first_name: 'A', last_name: 'Two', role: 'user' },
      otherActiveAdmins: 1,
    });
    const res = await request(buildApp())
      .post('/organization/admins/demote/a0000000-0000-4000-8000-000000000002')
      .set('Cookie', ADMIN_TOKEN)
      .send({});

    expect(res.status).toBe(200);
    expect(committedMatching('DELETE FROM account_roles')).toHaveLength(1);
    expect(roleChanges('a0000000-0000-4000-8000-000000000002')).toHaveLength(1);
    expect(queriesMatching('INSERT INTO audit_logs')).toHaveLength(0);
  });

  it('demote fails, and leaves the role unchanged, when the audit row cannot be written', async () => {
    primeDb({
      targetUser: { id: 'a0000000-0000-4000-8000-000000000002', email: 'a0000000-0000-4000-8000-000000000002@corp.test', first_name: 'A', last_name: 'Two', role: 'user' },
      otherActiveAdmins: 1,
    });
    auditLogRequired.mockRejectedValue(new Error('audit insert failed'));
    const res = await request(buildApp())
      .post('/organization/admins/demote/a0000000-0000-4000-8000-000000000002')
      .set('Cookie', ADMIN_TOKEN)
      .send({});

    expect(res.status).toBe(500);
    expect(roleChanges('a0000000-0000-4000-8000-000000000002')).toHaveLength(1);
    expect(queriesMatching('DELETE FROM account_roles')).toHaveLength(1);
    expect(committedMatching('DELETE FROM account_roles')).toHaveLength(0);
  });

  it('PATCH /organization/users/:id/status refuses to suspend the last admin', async () => {
    primeDb({
      targetUser: { id: 'a0000000-0000-4000-8000-000000000002', email: 'a0000000-0000-4000-8000-000000000002@corp.test', status: 'active', role: 'admin' },
      otherActiveAdmins: 0,
    });
    const res = await request(buildApp())
      .patch('/organization/users/a0000000-0000-4000-8000-000000000002/status')
      .set('Cookie', ADMIN_TOKEN)
      .send({ status: 'suspended' });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/last administrator/i);
    expect(queriesMatching('UPDATE accounts SET status')).toHaveLength(0);
  });

  it('PUT /organization/users/:id refuses to demote the last admin via role change', async () => {
    primeDb({
      targetUser: { id: 'a0000000-0000-4000-8000-000000000002', role: 'admin' },
      otherActiveAdmins: 0,
    });
    const res = await request(buildApp())
      .put('/organization/users/a0000000-0000-4000-8000-000000000002')
      .set('Cookie', ADMIN_TOKEN)
      .send({ role: 'user' });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/last administrator/i);
  });

  it('PUT /organization/users/:id refuses to deactivate the last admin', async () => {
    primeDb({
      targetUser: { id: 'a0000000-0000-4000-8000-000000000002', role: 'admin' },
      otherActiveAdmins: 0,
    });
    const res = await request(buildApp())
      .put('/organization/users/a0000000-0000-4000-8000-000000000002')
      .set('Cookie', ADMIN_TOKEN)
      .send({ is_active: false });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/last administrator/i);
  });

  it('POST /organization/users/:id/block refuses to block the last admin', async () => {
    primeDb({
      targetUser: {
        id: 'a0000000-0000-4000-8000-000000000002',
        email: 'a0000000-0000-4000-8000-000000000002@corp.test',
        first_name: 'A',
        last_name: 'Two',
        role: 'admin',
        google_workspace_id: 'gw-1',
      },
      otherActiveAdmins: 0,
    });
    const res = await request(buildApp())
      .post('/organization/users/a0000000-0000-4000-8000-000000000002/block')
      .set('Cookie', ADMIN_TOKEN)
      .send({ reason: 'test' });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/last administrator/i);
    expect(queriesMatching('UPDATE accounts SET status')).toHaveLength(0);
  });

  it('bulk suspend refuses to suspend the last admin', async () => {
    primeDb({
      targetUser: { id: 'a0000000-0000-4000-8000-000000000002', role: 'admin' },
      otherActiveAdmins: 0,
    });
    const service = new BulkOperationsService() as any;
    await expect(
      service.suspendUser({ email: 'a0000000-0000-4000-8000-000000000002@corp.test' }, ORG_ID, 'admin-1')
    ).rejects.toThrow(/last administrator/i);
    expect(queriesMatching("status = 'suspended'")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 5. Self-signup posture (source-level tripwire)
// ---------------------------------------------------------------------------

describe('self-signup posture: better-auth configuration', () => {
  const __filename = fileURLToPath(import.meta.url);
  const authSource = fs.readFileSync(
    path.join(path.dirname(__filename), '..', 'lib', 'auth.ts'),
    'utf8'
  );

  it('public sign-up is disabled (emailAndPassword.disableSignUp: true)', () => {
    expect(authSource).toMatch(/disableSignUp:\s*true/);
  });

  it('privileged fields are not client-inputtable (input: false)', () => {
    // The role is core's account_roles, never a field of the library's user.
    expect(authSource).not.toMatch(/\brole:\s*\{/);
    for (const field of ['organizationId', 'personId', 'status']) {
      const block = authSource.match(new RegExp(`${field}:\\s*\\{[^}]*\\}`, 's'));
      expect(block?.[0] ?? '').toMatch(/input:\s*false/);
    }
    // No additional field anywhere accepts client input.
    expect(authSource).not.toMatch(/input:\s*true/);
  });
});
