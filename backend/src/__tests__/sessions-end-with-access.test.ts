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
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const ORG_ID = 'org-1';
type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery, inTransaction: (work: () => unknown) => work() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@example.com', role: 'admin', permissions: ['admin:full'], organizationId: ORG_ID };
    next();
  },
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({ PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'sent', queueId: 'q' })) } }));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({ syncScheduler: { manualSync: jest.fn(async () => ({ success: true })) } }));
const gws = {
  updateUser: jest.fn<any>(async () => ({ success: true })),
  suspendUser: jest.fn<any>(async () => ({ success: true })),
  restoreUser: jest.fn<any>(async () => ({ success: true })),
  deleteUser: jest.fn<any>(async () => ({ success: true })),
  // The account at an id, as Google holds it.
  readAccount: jest.fn<any>(async (_org: string, id: string) => ({ ok: true, account: { id, primaryEmail: 'pat@example.com' }, addresses: ['pat@example.com'], displayName: 'Pat' })),
  getUserGroups: jest.fn<any>(async () => ({ success: true, data: [] as unknown[] })),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws, GoogleWorkspaceService: class {} }));
jest.unstable_mockModule('../services/microsoft-graph.service.js', () => ({ microsoftGraphService: { setAccountEnabled: jest.fn(async () => ({ success: true })) }, chooseUpnDomain: jest.fn(() => 'example.net') }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackUserChange: jest.fn(async () => undefined) } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit'), logRequired: jest.fn(async () => 'audit') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../services/user-snapshot.service.js', () => ({
  userSnapshotService: { capture: jest.fn(async () => ({ success: true, snapshot: { id: 's' } })), latest: jest.fn(async () => null), recreate: jest.fn(), endDeparture: jest.fn(), list: jest.fn(async () => []) },
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');

const PERSON = {
  id: '10000000-0000-4000-8000-000000000001', email: 'leaver@example.com', first_name: 'Lee', last_name: 'Ver', role: 'user', status: 'active',
  google_workspace_id: '100001', microsoft_365_id: null as string | null, reports_to_id: null as string | null,
};

function primeDb(): void {
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('SELECT google_workspace_id FROM person_directory')) return { rows: [{ google_workspace_id: '100001' }] };
    if (text.includes('COUNT(*)')) return { rows: [{ count: '1', cnt: '1' }] };
    if (text.includes('FROM person_directory WHERE id = $1')) return { rows: [PERSON] };
    if (text.includes('helios_delete_person')) return { rows: [{ done: true }], rowCount: 1 };
    if (/UPDATE (accounts|platform_accounts)/.test(text)) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
}

/** Positions in the query log, so "after the person was changed" can be checked. */
function position(fragment: string): number {
  return mockQuery.mock.calls.findIndex(([text]) => String(text).includes(fragment));
}
/** Accounts signed out everywhere (endSessions: core keeps an ended session as history). */
function sessionsEndedFor(): unknown[] {
  return mockQuery.mock.calls
    .filter(([text]) => String(text).includes('core_end_sessions(core_live_session_ids($1::uuid)'))
    .map(([, params]) => (params as unknown[])[0]);
}
const ENDED = 'core_end_sessions(core_live_session_ids($1::uuid)';
const SUSPENDED = "UPDATE accounts SET status = 'suspended'";

function app(): Express {
  const a = express();
  a.use(express.json());
  // The block route reaches Google through the Google proxy, in this process.
  a.all('/api/v1/google/*', (_req, res) => res.json({}));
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
    const res = await request(app()).patch('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/status').send({ status: 'suspended' });
    expect(res.status).toBe(200);
    expect(sessionsEndedFor()).toEqual(['10000000-0000-4000-8000-000000000001']);
    expect(position(ENDED)).toBeGreaterThan(position(SUSPENDED));
    // The Google account's new state is recorded on the person too.
    expect(position("UPDATE platform_accounts SET platform_state")).toBeGreaterThan(-1);
  });

  it('moving a person to staged removes their sessions too (they are no longer active)', async () => {
    const res = await request(app()).patch('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/status').send({ status: 'staged' });
    expect(res.status).toBe(200);
    expect(sessionsEndedFor()).toEqual(['10000000-0000-4000-8000-000000000001']);
  });

  it('restoring a person to active removes nothing', async () => {
    const res = await request(app()).patch('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/status').send({ status: 'active' });
    expect(res.status).toBe(200);
    expect(sessionsEndedFor()).toEqual([]);
  });

  it('a suspend that Google refuses changes nothing and removes nothing', async () => {
    gws.suspendUser.mockImplementationOnce(async () => ({ success: false, error: 'Not Authorized' }));
    const res = await request(app()).patch('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/status').send({ status: 'suspended' });
    expect(res.status).toBe(502);
    expect(sessionsEndedFor()).toEqual([]);
  });

  it('delete removes their sessions, after the person is marked deleted', async () => {
    const res = await request(app()).delete('/api/v1/organization/users/10000000-0000-4000-8000-000000000001').send({ google_action: 'keep' });
    expect(res.status).toBe(200);
    expect(sessionsEndedFor()).toEqual(['10000000-0000-4000-8000-000000000001']);
    expect(position(ENDED)).toBeGreaterThan(position('helios_delete_person'));
  });

  it('a delete that Google refuses changes nothing and removes nothing', async () => {
    gws.deleteUser.mockImplementationOnce(async () => ({ success: false, error: 'Not Authorized' }));
    const res = await request(app()).delete('/api/v1/organization/users/10000000-0000-4000-8000-000000000001').send({ google_action: 'delete' });
    expect(res.status).toBe(502);
    expect(sessionsEndedFor()).toEqual([]);
  });

  it('block removes their sessions, after the person is marked blocked', async () => {
    const res = await request(app()).post('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/block').send({ reason: 'test' });
    expect(res.status).toBe(200);
    expect(sessionsEndedFor()).toEqual(['10000000-0000-4000-8000-000000000001']);
    expect(position(ENDED)).toBeGreaterThan(position(SUSPENDED));
  });
});
