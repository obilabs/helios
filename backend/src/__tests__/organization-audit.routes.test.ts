/**
 * Audit-trail coverage for direct organization user REST mutations.
 *
 * Regression guard for the coverage hole where the UI Add/Edit/Suspend/Promote
 * paths recorded their action only in `security_events` (activityTracker),
 * which the Audit log page does not show. These tests pin that each of those
 * mutations also emits a semantic `securityAudit.log()` row (core's
 * audit_logs, the log the page reads).
 *
 * The real router runs through supertest with the database and all services
 * mocked; auth middleware injects an admin actor.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const ORG_ID = 'org-1';

// ---- mocks (registered before the dynamic import of the router) ----

type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: async <T>(work: () => Promise<T>): Promise<T> => work() },
}));

const mockLogError = jest.fn();
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: mockLogError, debug: jest.fn() },
}));

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@corp.test', role: 'admin', permissions: ['admin:full'], organizationId: ORG_ID };
    next();
  },
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));


jest.unstable_mockModule('../services/password-setup.service.js', () => ({
  PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'sent', queueId: 'q' })) },
}));

jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({
  syncScheduler: { manualSync: jest.fn(async () => ({ success: true })) },
}));

jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: {
    createUser: jest.fn(async () => ({ success: false, error: 'not in test' })),
    updateUser: jest.fn(async () => ({ success: true })),
    deleteUser: jest.fn(async () => ({ success: true })),
    suspendUser: jest.fn(async () => ({ success: true })),
  },
  GoogleWorkspaceService: class {},
}));

const mockTrackUserChange = jest.fn(async () => undefined);
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({
  activityTracker: { trackUserChange: mockTrackUserChange },
}));

const mockAuditLog = jest.fn<(entry: any) => Promise<string>>(async () => 'audit-id');
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  // Role changes use the required write; both land in the same mock.
  securityAudit: { log: mockAuditLog, logRequired: mockAuditLog },
  AuditActions: {
    PERSON_CREATE: 'person.create',
    PERSON_UPDATE: 'person.update',
    ACCOUNT_SUSPEND: 'account.suspend',
    ACCOUNT_UNSUSPEND: 'account.unsuspend',
    ACCOUNT_ROLE_CHANGE: 'account.role.change',
    GROUP_CREATE: 'group.create',
    GROUP_UPDATE: 'group.update',
    GROUP_MEMBER_ADD: 'group_member.add',
    GROUP_MEMBER_REMOVE: 'group_member.remove',
    SERVICE_ACCOUNT_CONFIGURE: 'service_account.configure',
  },
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/organization', organizationRouter);
  return app;
}

function auditFor(action: string): any {
  const call = mockAuditLog.mock.calls.find((c: any[]) => (c[0] as any)?.action === action);
  return call ? (call[0] as any) : undefined;
}

const UPDATED_ROW = {
  id: '10000000-0000-4000-8000-000000000002',
  email: '10000000-0000-4000-8000-000000000002@corp.test',
  first_name: 'U',
  last_name: 'Two',
  role: 'user',
  is_active: true,
  is_external_admin: false,
  updated_at: new Date().toISOString(),
};

beforeEach(() => {
  mockQuery.mockReset();
  mockTrackUserChange.mockClear();
  mockAuditLog.mockClear();

  mockQuery.mockImplementation(async (text: string, params?: unknown[]) => {
    // last-admin guard count
    if (text.includes("role = 'admin'") && text.includes('id != $2')) {
      return { rows: [{ count: '1' }] };
    }
    if (text.includes('SELECT id FROM organizations LIMIT 1')) {
      return { rows: [{ id: ORG_ID }] };
    }
    // create: "already exists" pre-check → not taken
    if (text.includes('SELECT id FROM person_directory WHERE lower(email)')) {
      return { rows: [] };
    }
    // core writes (lib/person-store.ts, lib/accounts.ts)
    if (text.includes('INSERT INTO people')) return { rows: [{ id: 'new-user-1' }], rowCount: 1 };
    if (text.includes('SELECT * FROM people WHERE id = $1')) {
      return { rows: [{ id: params?.[0], organization_id: ORG_ID, first_name: 'U', last_name: 'Two' }] };
    }
    // the person read back after a write
    if (text.includes('FROM person_directory WHERE id = $1') && text.includes('created_at')) {
      return { rows: [{
        id: 'new-user-1', email: 'new@corp.test', first_name: 'New', last_name: 'User', role: 'user',
        is_active: true, is_external_admin: false, created_at: new Date().toISOString(),
      }] };
    }
    if (text.includes('SELECT id, email, first_name, last_name, role FROM person_directory WHERE id = $1')) {
      return params?.[0] === '10000000-0000-4000-8000-000000000002'
        ? { rows: [{ ...UPDATED_ROW, id: '10000000-0000-4000-8000-000000000002', email: '10000000-0000-4000-8000-000000000002@corp.test', role: 'admin' }] }
        : { rows: [{ ...UPDATED_ROW, id: 'a0000000-0000-4000-8000-000000000002', email: 'a0000000-0000-4000-8000-000000000002@corp.test', role: 'user' }] };
    }
    if (text.includes('is_external_admin, updated_at') && text.includes('FROM person_directory')) {
      return { rows: [UPDATED_ROW] };
    }
    // promote: the target has a Helios account
    if (text.includes('SELECT account_id FROM person_directory')) {
      return { rows: [{ account_id: params?.[0] }] };
    }
    // demote: the target exists
    if (text.includes('SELECT id FROM person_directory WHERE id = $1 AND organization_id = $2')) {
      return { rows: [{ id: params?.[0] }] };
    }
    if (text.includes('SELECT google_workspace_id, microsoft_365_id, email FROM person_directory')) {
      return { rows: [{ google_workspace_id: null, microsoft_365_id: null, email: '10000000-0000-4000-8000-000000000002@corp.test' }] };
    }
    // PATCH status target lookup
    if (text.includes('SELECT id, email, status, role, google_workspace_id, microsoft_365_id')) {
      // No platform ids: the route must not call Google / Microsoft for this user.
      return { rows: [{ id: '10000000-0000-4000-8000-000000000002', email: '10000000-0000-4000-8000-000000000002@corp.test', status: 'active', role: 'user', google_workspace_id: null, microsoft_365_id: null }] };
    }
    // PUT target lookup
    if (text.includes('SELECT id, role, email, google_workspace_id, microsoft_365_id FROM person_directory')) {
      return { rows: [{ id: '10000000-0000-4000-8000-000000000002', role: 'user', google_workspace_id: null, microsoft_365_id: null }] };
    }
    // role grants, account changes, audit rows, log_activity, security_events, etc.
    return { rows: [], rowCount: 1 };
  });
});

describe('organization user REST mutations write the audit trail', () => {
  it('POST /organization/users audits user creation', async () => {
    const res = await request(buildApp())
      .post('/organization/users')
      .send({ email: 'new@corp.test', first_name: 'New', last_name: 'User', password: 'password123', role: 'user' });

    expect(res.status).toBe(201);
    const entry = auditFor('person.create');
    expect(entry).toBeTruthy();
    expect(entry.targetType).toBe('user');
    expect(entry.targetId).toBe('new-user-1');
    expect(entry.organizationId).toBe(ORG_ID);
    expect(entry.actorId).toBe('admin-1');
  });

  it('PUT /organization/users/:id audits a profile update', async () => {
    const res = await request(buildApp())
      .put('/organization/users/10000000-0000-4000-8000-000000000002')
      .send({ first_name: 'Changed' });

    expect(res.status).toBe(200);
    const entry = auditFor('person.update');
    expect(entry).toBeTruthy();
    expect(entry.targetId).toBe('10000000-0000-4000-8000-000000000002');
    expect(entry.organizationId).toBe(ORG_ID);
  });

  it('PATCH /organization/users/:id/status audits a suspend', async () => {
    const res = await request(buildApp())
      .patch('/organization/users/10000000-0000-4000-8000-000000000002/status')
      .send({ status: 'suspended' });

    expect(res.status).toBe(200);
    const entry = auditFor('account.suspend');
    expect(entry).toBeTruthy();
    expect(entry.targetId).toBe('10000000-0000-4000-8000-000000000002');
    expect(entry.changesAfter?.status).toBe('suspended');
  });

  it('PATCH /organization/users/:id/status audits an activate', async () => {
    const res = await request(buildApp())
      .patch('/organization/users/10000000-0000-4000-8000-000000000002/status')
      .send({ status: 'active' });

    expect(res.status).toBe(200);
    expect(auditFor('account.unsuspend')).toBeTruthy();
  });

  it('POST /organization/admins/promote/:id audits the role elevation', async () => {
    const res = await request(buildApp())
      .post('/organization/admins/promote/10000000-0000-4000-8000-000000000002')
      .send({});

    expect(res.status).toBe(200);
    const entry = auditFor('account.role.change');
    expect(entry).toBeTruthy();
    expect(entry.changesAfter?.role).toBe('admin');
    expect(entry.targetId).toBe('10000000-0000-4000-8000-000000000002');
  });

  it('POST /organization/admins/demote/:id audits the role demotion', async () => {
    const res = await request(buildApp())
      .post('/organization/admins/demote/a0000000-0000-4000-8000-000000000002')
      .send({});

    expect(res.status).toBe(200);
    const entry = auditFor('account.role.change');
    expect(entry).toBeTruthy();
    expect(entry.changesAfter?.role).toBe('user');
    expect(entry.targetId).toBe('a0000000-0000-4000-8000-000000000002');
  });
});

describe('a failed role change is logged without the database message', () => {
  const SECRETS = ['correct horse battery staple', '$2b$12$' + 'a'.repeat(53), 'helios_prod_' + 'Q'.repeat(43)];

  beforeEach(() => {
    mockLogError.mockClear();
    mockAuditLog.mockImplementation(async () => {
      throw Object.assign(new Error(`refused: ${SECRETS.join(', ')}`), {
        code: '23514', detail: `Failing row contains (${SECRETS.join(', ')})`,
      });
    });
  });

  it.each([
    ['promote', '/organization/admins/promote/10000000-0000-4000-8000-000000000002', 'Failed to promote user'],
    ['demote', '/organization/admins/demote/a0000000-0000-4000-8000-000000000002', 'Failed to demote admin'],
  ])('%s', async (_name, path, message) => {
    const res = await request(buildApp()).post(path).send({});
    expect(res.status).toBe(500);
    const line = mockLogError.mock.calls.find((c) => c[0] === message);
    expect(line).toBeTruthy();
    expect(line![1]).toEqual({ code: '23514', error: 'constraint' });
    const serialized = JSON.stringify(mockLogError.mock.calls);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
  });
});
