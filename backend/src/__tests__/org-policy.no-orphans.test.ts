/**
 * No-orphans policy: a user with active direct reports cannot be suspended,
 * offboarded or deleted unless the reports are reassigned in the same action.
 *
 * Offline. The service is exercised directly and through the status route
 * (the route test is the one that fails if a future change drops the guard).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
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
  createUser: jest.fn<any>(async () => ({ success: false, error: 'not in test' })),
  undeleteUser: jest.fn<any>(async () => ({ success: true })),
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

const { orgPolicyService } = await import('../services/org-policy.service.js');
const { default: organizationRouter } = await import('../routes/organization.routes.js');

const MANAGER = { id: 'b0000000-0000-4000-8000-000000000001', email: 'manager@example.com', status: 'active', role: 'user', google_workspace_id: '100001', microsoft_365_id: null as string | null };
const NEW_MANAGER = '40000000-0000-4000-8000-000000000002';
const REPORTS = [
  { id: 'rep-1', email: 'rep1@example.com', first_name: 'Rep', last_name: 'One' },
  { id: 'rep-2', email: 'rep2@example.com', first_name: 'Rep', last_name: 'Two' },
];

const GOOGLE_IDS: Record<string, string> = { 'b0000000-0000-4000-8000-000000000001': '100001', 'rep-1': '100002', 'rep-2': '100003', [NEW_MANAGER]: '100004' };

function primeDb(reports: any[]): void {
  let moved = false; // after the reassign UPDATE, nobody reports to the manager any more
  mockQuery.mockImplementation(async (text: string, params?: unknown[]) => {
    if (/reports_to_id = \$2\s+AND is_active = true/.test(text)) return { rows: moved ? [] : reports };
    if (text.startsWith('SELECT id, email, first_name, last_name FROM person_directory WHERE reports_to_id')) return { rows: reports };
    // The person store (updatePerson): read the person, check the line does not loop, write.
    if (text.startsWith('SELECT * FROM people WHERE id = $1')) return { rows: [{ id: params?.[0], organization_id: ORG_ID, reports_to_id: 'b0000000-0000-4000-8000-000000000001' }] };
    if (text.includes('helios_reports_to_loops')) return { rows: [{ loops: false }] };
    if (text.startsWith('UPDATE people SET reports_to_id = $2 WHERE id = $1')) {
      moved = true;
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('SELECT google_workspace_id FROM person_directory WHERE id = $1')) return { rows: [{ google_workspace_id: GOOGLE_IDS[String(params?.[0])] }] };
    if (text.includes('SELECT email FROM person_directory WHERE id = $1')) return { rows: [{ email: 'newboss@example.com' }] };
    if (text.includes('FROM person_directory WHERE id = $1 AND organization_id = $2 AND status != \'deleted\'')) return { rows: [MANAGER] };
    if (text.includes("SELECT id, email, role, status FROM person_directory WHERE id = $1")) return { rows: [MANAGER] };
    if (text.includes('SELECT google_workspace_id FROM person_directory WHERE id = $1') ) return { rows: [{ google_workspace_id: '100001' }] };
    if (text.startsWith('SELECT 1 FROM people WHERE id = $1')) return { rows: params?.[0] === NEW_MANAGER ? [{}] : [] };
    if (text.includes('COUNT(*)')) return { rows: [{ count: '1', cnt: '1' }] };
    return { rows: [], rowCount: 0 };
  });
}

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('service', () => {
  it('flags a user with active reports and names them', async () => {
    primeDb(REPORTS);
    const c = await orgPolicyService.checkNoOrphans(ORG_ID, 'b0000000-0000-4000-8000-000000000001');
    expect(c.ok).toBe(false);
    expect(orgPolicyService.describeOrphans('suspend', c.reports)).toMatch(/Cannot suspend this user: 2 people report to them \(Rep One, Rep Two\)/);
  });

  it('passes a user with no active reports', async () => {
    primeDb([]);
    expect((await orgPolicyService.checkNoOrphans(ORG_ID, 'b0000000-0000-4000-8000-000000000001')).ok).toBe(true);
  });

  it('reassigning all to one pushes the manager relation to Google for every report', async () => {
    primeDb(REPORTS);
    const r = await orgPolicyService.reassignDirectReports(ORG_ID, 'b0000000-0000-4000-8000-000000000001', { mode: 'all_to_one', target_manager_id: NEW_MANAGER });
    expect(r.reassigned_count).toBe(2);
    expect(gws.updateUser).toHaveBeenCalledTimes(2);
    expect(gws.updateUser).toHaveBeenCalledWith(ORG_ID, GOOGLE_IDS['rep-1'], { managerEmail: 'newboss@example.com' });
  });

  it('all-to-one leaves out the new manager when they are one of the reports and says so', async () => {
    primeDb(REPORTS);
    const r = await orgPolicyService.reassignDirectReports(ORG_ID, 'b0000000-0000-4000-8000-000000000001', { mode: 'all_to_one', target_manager_id: 'rep-1' });
    const moves = mockQuery.mock.calls.filter((c) => String(c[0]).startsWith('UPDATE people SET reports_to_id'));
    expect(moves.map((c) => (c[1] as any[])[0])).toEqual(['rep-2']);
    const self = r.results.find((x) => x.report_id === 'rep-1');
    expect(self?.success).toBe(false);
    expect(self?.error).toMatch(/cannot report to themselves/);
  });

  it('refuses to reassign reports to the departing manager', async () => {
    primeDb(REPORTS);
    await expect(orgPolicyService.reassignDirectReports(ORG_ID, 'b0000000-0000-4000-8000-000000000001', { mode: 'all_to_one', target_manager_id: 'b0000000-0000-4000-8000-000000000001' })).rejects.toThrow(/own manager/);
  });

  it('a Google rejection marks that report failed instead of hiding it', async () => {
    primeDb(REPORTS);
    gws.updateUser.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, error: 'Invalid manager' });
    const r = await orgPolicyService.reassignDirectReports(ORG_ID, 'b0000000-0000-4000-8000-000000000001', { mode: 'all_to_one', target_manager_id: NEW_MANAGER });
    expect(r.reassigned_count).toBe(1);
    expect(r.results.find((x) => x.report_id === 'rep-2')?.error).toMatch(/Google Workspace rejected/);
    // The Helios row is put back so Helios and Google never disagree.
    const revert = mockQuery.mock.calls.find((c) => String(c[0]).startsWith('UPDATE people SET reports_to_id') && (c[1] as any[])[1] === 'b0000000-0000-4000-8000-000000000001');
    expect(revert).toBeDefined();
    expect((revert![1] as any[]).slice(0, 2)).toEqual(['rep-2', 'b0000000-0000-4000-8000-000000000001']);
  });
});

describe('PATCH /users/:id/status suspend', () => {
  it('is refused with 409 and the orphan list while people report to the user; Google is not touched', async () => {
    primeDb(REPORTS);
    const res = await request(app()).patch('/api/v1/organization/users/b0000000-0000-4000-8000-000000000001/status').send({ status: 'suspended' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('has_direct_reports');
    expect(res.body.error.details.orphans.map((o: any) => o.email)).toEqual(['rep1@example.com', 'rep2@example.com']);
    expect(gws.suspendUser).not.toHaveBeenCalled();
  });

  it('proceeds when reassign_reports is supplied in the same request', async () => {
    primeDb(REPORTS);
    const res = await request(app())
      .patch('/api/v1/organization/users/b0000000-0000-4000-8000-000000000001/status')
      .send({ status: 'suspended', reassign_reports: { mode: 'all_to_one', target_manager_id: NEW_MANAGER } });
    expect(res.status).toBe(200);
    expect(gws.updateUser).toHaveBeenCalledTimes(2);
    expect(gws.suspendUser).toHaveBeenCalledTimes(1);
    expect(res.body.data.reassigned.reassigned_count).toBe(2);
  });

  it('activating is never blocked by reports', async () => {
    primeDb(REPORTS);
    const res = await request(app()).patch('/api/v1/organization/users/b0000000-0000-4000-8000-000000000001/status').send({ status: 'active' });
    expect(res.status).toBe(200);
  });
});

describe('DELETE /users/:id', () => {
  it('is refused with 409 while people report to the user', async () => {
    primeDb(REPORTS);
    const res = await request(app()).delete('/api/v1/organization/users/b0000000-0000-4000-8000-000000000001').send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('has_direct_reports');
    expect(res.body.error.details.orphans).toHaveLength(2);
    expect(gws.deleteUser).not.toHaveBeenCalled();
  });
});
