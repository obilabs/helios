/**
 * Suspending, deleting, blocking or offboarding a person signs them out: their
 * sessions are removed by one helper (lib/session-gate.ts endSessions), called
 * from every one of those paths. Before this, a person who was suspended or
 * deleted kept their open session until it expired on its own.
 *
 * The offboarding path is pinned in user-offboarding.service.test.ts and bulk
 * suspend in bulk-operations.google-push.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const ORG_ID = 'org-1';
type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@example.com', role: 'admin', organizationId: ORG_ID };
    next();
  },
  requireAdmin: (_req: any, _res: any, next: any) => next(),
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/auth.service.js', () => ({ authService: { generateAccessToken: jest.fn(() => 't') } }));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({ PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'sent', queueId: 'q' })) } }));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({ syncScheduler: { manualSync: jest.fn(async () => ({ success: true })) } }));
const gws = {
  updateUser: jest.fn<any>(async () => ({ success: true })),
  suspendUser: jest.fn<any>(async () => ({ success: true })),
  restoreUser: jest.fn<any>(async () => ({ success: true })),
  deleteUser: jest.fn<any>(async () => ({ success: true })),
  getUserGroups: jest.fn<any>(async () => ({ success: true, data: [] as unknown[] })),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws, GoogleWorkspaceService: class {} }));
jest.unstable_mockModule('../services/microsoft-graph.service.js', () => ({ microsoftGraphService: { setAccountEnabled: jest.fn(async () => ({ success: true })) }, chooseUpnDomain: jest.fn(() => 'example.net') }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackUserChange: jest.fn(async () => undefined) } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../services/user-snapshot.service.js', () => ({
  userSnapshotService: { capture: jest.fn(async () => ({ success: true, snapshot: { id: 's' } })), latest: jest.fn(async () => null), recreate: jest.fn(), list: jest.fn(async () => []) },
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');

const PERSON = {
  id: 'u-1', email: 'leaver@example.com', first_name: 'Lee', last_name: 'Ver', role: 'user', status: 'active',
  google_workspace_id: 'g-1', microsoft_365_id: null as string | null, reporting_manager_id: null as string | null,
};

function primeDb(): void {
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('SELECT google_workspace_id FROM organization_users')) return { rows: [{ google_workspace_id: 'g-1' }] };
    if (text.includes('COUNT(*)')) return { rows: [{ count: '1', cnt: '1' }] };
    if (text.includes('FROM organization_users WHERE id = $1')) return { rows: [PERSON] };
    if (text.includes('UPDATE organization_users')) return { rows: [{ id: PERSON.id, email: PERSON.email }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
}

/** Positions in the query log, so "after the person was changed" can be checked. */
function position(fragment: string): number {
  return mockQuery.mock.calls.findIndex(([text]) => String(text).includes(fragment));
}
function sessionsEndedFor(): unknown[] {
  return mockQuery.mock.calls
    .filter(([text]) => String(text) === 'DELETE FROM auth_sessions WHERE user_id = $1')
    .map(([, params]) => (params as unknown[])[0]);
}

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  jest.clearAllMocks();
  primeDb();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('signing a person out when they lose access', () => {
  it('suspend removes their sessions, after the person is marked suspended', async () => {
    const res = await request(app()).patch('/api/v1/organization/users/u-1/status').send({ status: 'suspended' });
    expect(res.status).toBe(200);
    expect(sessionsEndedFor()).toEqual(['u-1']);
    expect(position('DELETE FROM auth_sessions')).toBeGreaterThan(position('SET status = $1, is_active = $2'));
  });

  it('moving a person to staged removes their sessions too (they are no longer active)', async () => {
    const res = await request(app()).patch('/api/v1/organization/users/u-1/status').send({ status: 'staged' });
    expect(res.status).toBe(200);
    expect(sessionsEndedFor()).toEqual(['u-1']);
  });

  it('restoring a person to active removes nothing', async () => {
    const res = await request(app()).patch('/api/v1/organization/users/u-1/status').send({ status: 'active' });
    expect(res.status).toBe(200);
    expect(sessionsEndedFor()).toEqual([]);
  });

  it('a suspend that Google refuses changes nothing and removes nothing', async () => {
    gws.suspendUser.mockImplementationOnce(async () => ({ success: false, error: 'Not Authorized' }));
    const res = await request(app()).patch('/api/v1/organization/users/u-1/status').send({ status: 'suspended' });
    expect(res.status).toBe(502);
    expect(sessionsEndedFor()).toEqual([]);
  });

  it('delete removes their sessions, after the person is marked deleted', async () => {
    const res = await request(app()).delete('/api/v1/organization/users/u-1').send({ googleAction: 'keep' });
    expect(res.status).toBe(200);
    expect(sessionsEndedFor()).toEqual(['u-1']);
    expect(position('DELETE FROM auth_sessions')).toBeGreaterThan(position("SET status = 'deleted'"));
  });

  it('a delete that Google refuses changes nothing and removes nothing', async () => {
    gws.deleteUser.mockImplementationOnce(async () => ({ success: false, error: 'Not Authorized' }));
    const res = await request(app()).delete('/api/v1/organization/users/u-1').send({ googleAction: 'delete' });
    expect(res.status).toBe(502);
    expect(sessionsEndedFor()).toEqual([]);
  });

  it('block removes their sessions, after the person is marked blocked', async () => {
    // The block route reaches Google through the local proxy; answer for it.
    globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({}) })) as unknown as typeof fetch;
    const res = await request(app()).post('/api/v1/organization/users/u-1/block').send({ reason: 'test' });
    expect(res.status).toBe(200);
    expect(sessionsEndedFor()).toEqual(['u-1']);
    expect(position('DELETE FROM auth_sessions')).toBeGreaterThan(position("status = 'blocked'"));
  });
});
