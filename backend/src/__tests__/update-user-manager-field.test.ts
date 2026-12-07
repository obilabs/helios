/**
 * A person's manager has one field name: `reportingManagerId`.
 *
 * Every read returns the manager as `reportingManagerId`, and creating a person
 * takes it under that name. Updating a person stored `reportingManagerId` in
 * Helios but told Google and Microsoft 365 about the manager only when the
 * request used the older name `managerId`, so the same change reached the
 * platforms or not depending on which name the caller happened to use.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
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
  setAccountPurpose: jest.fn<any>(async () => ({ success: true })),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws, GoogleWorkspaceService: class {} }));
const graph = {
  initialize: jest.fn<any>(async (): Promise<void> => undefined),
  updateUser: jest.fn<any>(async (): Promise<void> => undefined),
  upsertUserOpenExtension: jest.fn<any>(async (): Promise<void> => undefined),
  setUserManager: jest.fn<any>(async (): Promise<void> => undefined),
  removeUserManager: jest.fn<any>(async (): Promise<void> => undefined),
};
jest.unstable_mockModule('../services/microsoft-graph.service.js', () => ({ microsoftGraphService: graph, chooseUpnDomain: jest.fn(() => 'example.net') }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackUserChange: jest.fn(async () => undefined) } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../services/user-snapshot.service.js', () => ({
  userSnapshotService: { capture: jest.fn(async () => ({ success: true, snapshot: { id: 's' } })), latest: jest.fn(async () => null), recreate: jest.fn(), list: jest.fn(async () => []) },
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');

const PERSON = 'u-1';
const MANAGER = 'm-1';

/** The person is linked to Google and, when asked, to Microsoft 365. */
function primeDb(opts: { microsoft?: boolean } = {}): void {
  mockQuery.mockImplementation(async (text: string, params?: unknown[]) => {
    if (text.includes('SELECT id, role FROM organization_users WHERE id = $1')) return { rows: [{ id: PERSON, role: 'user' }] };
    if (text.includes('SELECT account_purpose FROM organization_users')) return { rows: [{ account_purpose: 'person' }] };
    if (text.includes('UPDATE organization_users SET') && text.includes('RETURNING id, email, first_name')) {
      return { rows: [{ id: PERSON, email: 'person@example.com', first_name: 'Pat', last_name: 'Lee', role: 'user', is_active: true }] };
    }
    if (text.includes('SELECT google_workspace_id, microsoft_365_id, email FROM organization_users')) {
      return { rows: [{ google_workspace_id: 'g-1', microsoft_365_id: opts.microsoft ? 'ms-1' : null, email: 'person@example.com' }] };
    }
    if (text.includes('SELECT email FROM organization_users WHERE id = $1')) {
      return { rows: params?.[0] === MANAGER ? [{ email: 'boss@example.com' }] : [] };
    }
    if (text.includes('SELECT microsoft_365_id FROM organization_users WHERE id = $1')) {
      return { rows: params?.[0] === MANAGER ? [{ microsoft_365_id: 'ms-boss' }] : [] };
    }
    return { rows: [], rowCount: 0 };
  });
}

/** The manager value and the "manager was provided" flag bound to the UPDATE. */
function storedManager(): { value: unknown; provided: unknown } {
  const update = mockQuery.mock.calls.find(([t]) => String(t).includes('reporting_manager_id = CASE WHEN $32'));
  const params = (update?.[1] ?? []) as unknown[];
  return { value: params[9], provided: params[31] };
}

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

const put = (body: Record<string, unknown>) => request(app()).put(`/api/v1/organization/users/${PERSON}`).send(body);

beforeEach(() => {
  jest.clearAllMocks();
  primeDb();
});

describe('PUT /users/:id with reportingManagerId', () => {
  it('stores the manager and tells Google who it is', async () => {
    const res = await put({ reportingManagerId: MANAGER });
    expect(res.status).toBe(200);
    expect(storedManager()).toEqual({ value: MANAGER, provided: true });
    expect(gws.updateUser).toHaveBeenCalledWith(ORG_ID, 'g-1', expect.objectContaining({ managerEmail: 'boss@example.com' }));
  });

  it('clears the manager in Helios and in Google when sent null', async () => {
    const res = await put({ reportingManagerId: null });
    expect(res.status).toBe(200);
    expect(storedManager()).toEqual({ value: null, provided: true });
    expect(gws.updateUser).toHaveBeenCalledWith(ORG_ID, 'g-1', expect.objectContaining({ managerEmail: null }));
  });

  it('tells Microsoft 365 as well, for a person linked there', async () => {
    primeDb({ microsoft: true });
    const res = await put({ reportingManagerId: MANAGER });
    expect(res.status).toBe(200);
    expect(graph.setUserManager).toHaveBeenCalledWith('ms-1', 'ms-boss');
  });

  it('removes the Microsoft 365 manager when sent null', async () => {
    primeDb({ microsoft: true });
    await put({ reportingManagerId: null });
    expect(graph.removeUserManager).toHaveBeenCalledWith('ms-1');
  });
});

describe('PUT /users/:id without a manager in the request', () => {
  it('leaves the manager alone everywhere', async () => {
    const res = await put({ jobTitle: 'Analyst' });
    expect(res.status).toBe(200);
    expect(storedManager()).toEqual({ value: null, provided: false });
    expect(gws.updateUser).toHaveBeenCalledWith(ORG_ID, 'g-1', expect.objectContaining({ managerEmail: undefined }));
    expect(graph.setUserManager).not.toHaveBeenCalled();
    expect(graph.removeUserManager).not.toHaveBeenCalled();
  });
});

describe('PUT /users/:id with the older name managerId', () => {
  it('still behaves the same', async () => {
    const res = await put({ managerId: MANAGER });
    expect(res.status).toBe(200);
    expect(storedManager()).toEqual({ value: MANAGER, provided: true });
    expect(gws.updateUser).toHaveBeenCalledWith(ORG_ID, 'g-1', expect.objectContaining({ managerEmail: 'boss@example.com' }));
  });
});
