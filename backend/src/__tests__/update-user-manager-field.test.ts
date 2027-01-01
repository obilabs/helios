/**
 * The person someone reports to has one field name: `reports_to_id`.
 *
 * Every read returns it under that name and creating or updating a person
 * takes it under that name; Helios, Google and Microsoft 365 all get the one
 * value. The names it had before are refused with 400, so an old caller is
 * told instead of its change being dropped.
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
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: async (work: () => Promise<unknown>) => work() },
}));
// People are written through the core library (lib/person-store.ts).
class PersonWriteError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}
const updatePerson = jest.fn<any>(async () => true);
jest.unstable_mockModule('../lib/person-store.js', () => ({
  updatePerson, PersonWriteError,
  createPerson: jest.fn(), deletePerson: jest.fn(), restorePerson: jest.fn(),
  upsertPlatformAccount: jest.fn(), unlinkPlatformAccount: jest.fn(), setPlatformState: jest.fn(), liftPlatformSuspension: jest.fn(), requeueSignature: jest.fn(),
}));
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
    if (text.includes('SELECT id, role, email, google_workspace_id, microsoft_365_id FROM person_directory WHERE id = $1')) {
      return { rows: [{ id: PERSON, role: 'user', google_workspace_id: '100001', microsoft_365_id: opts.microsoft ? '11111111-0000-4000-8000-000000000001' : null }] };
    }
    if (text.includes('SELECT account_purpose FROM person_directory')) return { rows: [{ account_purpose: 'person' }] };
    if (text.includes('is_external_admin, updated_at') && text.includes('FROM person_directory')) {
      return { rows: [{ id: PERSON, email: 'person@example.com', first_name: 'Pat', last_name: 'Lee', role: 'user', is_active: true }] };
    }
    if (text.includes('SELECT google_workspace_id, microsoft_365_id, email FROM person_directory')) {
      return { rows: [{ google_workspace_id: '100001', microsoft_365_id: opts.microsoft ? '11111111-0000-4000-8000-000000000001' : null, email: 'person@example.com' }] };
    }
    if (text.includes('SELECT email FROM person_directory WHERE id = $1')) {
      return { rows: params?.[0] === MANAGER ? [{ email: 'boss@example.com' }] : [] };
    }
    if (text.includes('SELECT microsoft_365_id FROM person_directory WHERE id = $1')) {
      return { rows: params?.[0] === MANAGER ? [{ microsoft_365_id: '11111111-0000-4000-8000-000000000002' }] : [] };
    }
    return { rows: [], rowCount: 0 };
  });
}

/** The manager written to the person (reports_to_id), and whether it was written at all. */
function storedManager(): { value: unknown; provided: unknown } {
  const fields = ((updatePerson.mock.calls[0] ?? [])[1] ?? {}) as Record<string, unknown>;
  expect((updatePerson.mock.calls[0] ?? [])[0]).toBe(PERSON);
  return { value: fields.reports_to_id ?? null, provided: 'reports_to_id' in fields };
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

describe('PUT /users/:id with reports_to_id', () => {
  it('stores the manager and tells Google who it is', async () => {
    const res = await put({ reports_to_id: MANAGER });
    expect(res.status).toBe(200);
    expect(storedManager()).toEqual({ value: MANAGER, provided: true });
    expect(gws.updateUser).toHaveBeenCalledWith(ORG_ID, '100001', expect.objectContaining({ managerEmail: 'boss@example.com' }));
  });

  it('clears the manager in Helios and in Google when sent null', async () => {
    const res = await put({ reports_to_id: null });
    expect(res.status).toBe(200);
    expect(storedManager()).toEqual({ value: null, provided: true });
    expect(gws.updateUser).toHaveBeenCalledWith(ORG_ID, '100001', expect.objectContaining({ managerEmail: null }));
  });

  it('tells Microsoft 365 as well, for a person linked there', async () => {
    primeDb({ microsoft: true });
    const res = await put({ reports_to_id: MANAGER });
    expect(res.status).toBe(200);
    expect(graph.setUserManager).toHaveBeenCalledWith('11111111-0000-4000-8000-000000000001', '11111111-0000-4000-8000-000000000002');
  });

  it('removes the Microsoft 365 manager when sent null', async () => {
    primeDb({ microsoft: true });
    await put({ reports_to_id: null });
    expect(graph.removeUserManager).toHaveBeenCalledWith('11111111-0000-4000-8000-000000000001');
  });
});

describe('PUT /users/:id without a manager in the request', () => {
  it('leaves the manager alone everywhere', async () => {
    const res = await put({ job_title_name: 'Analyst' });
    expect(res.status).toBe(200);
    expect(storedManager()).toEqual({ value: null, provided: false });
    expect(gws.updateUser).toHaveBeenCalledWith(ORG_ID, '100001', expect.objectContaining({ managerEmail: undefined }));
    expect(graph.setUserManager).not.toHaveBeenCalled();
    expect(graph.removeUserManager).not.toHaveBeenCalled();
  });
});

describe('PUT /users/:id with a manager that would make a loop', () => {
  it('answers 400 with the reason, and tells no platform', async () => {
    updatePerson.mockRejectedValueOnce(new PersonWriteError('reports_to_loop', 'That manager reports to this person: the reporting line would loop'));
    const res = await put({ reports_to_id: MANAGER });
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: 'invalid_request', message: expect.stringMatching(/would loop/) });
    expect(gws.updateUser).not.toHaveBeenCalled();
  });
});

describe('PUT /users/:id with a retired name for the manager', () => {
  it.each([
    ['reportingManagerId'], // vocabulary-allow: the retired name, refused
    ['managerId'], // vocabulary-allow: the retired name, refused
  ])('answers 400 for %s and changes nothing', async (name) => {
    const res = await put({ [name]: MANAGER });
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({ code: 'invalid_request', message: `${name} is no longer accepted; use reports_to_id.` });
    expect(updatePerson).not.toHaveBeenCalled();
    expect(gws.updateUser).not.toHaveBeenCalled();
  });
});
