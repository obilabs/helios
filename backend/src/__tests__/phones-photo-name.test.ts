/**
 * A person's phones and photo have one name each in every reply and write body:
 * `mobile_phone`, `work_phone` and `photo_url` (the shared vocabulary, and the
 * core `people` columns). The replies and bodies below used camelCase names
 * before (listed in OLD_NAMES).
 *
 * A write is followed past Helios to Google Workspace and Microsoft 365: a body
 * read under the wrong name would save nothing and push nothing, and answer 200.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const ORG_ID = 'org-1';
const SELF = 'u-self';
const PERSON = 'u-1';
const PHOTO = 'https://files.example.com/p.png';
const PERSON_UUID = '11111111-1111-4111-8111-111111111111';
type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();

jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: async (work: () => Promise<unknown>) => work() },
}));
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
const session = (req: any, _res: any, next: any) => {
  req.user = { userId: SELF, email: 'admin@example.com', role: 'admin', permissions: ['admin:full'], organizationId: ORG_ID, isEmployee: true };
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: session,
  requireAuth: session,
  requireEmployee: (_req: any, _res: any, next: any) => next(),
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
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({
  activityTracker: { trackUserChange: jest.fn(async () => undefined), trackViewSwitch: jest.fn(async () => undefined) },
}));
jest.unstable_mockModule('../services/media-upload.service.js', () => ({
  mediaUploadService: {}, MediaType: {}, refreshProfileCompleteness: jest.fn(async () => undefined),
}));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../services/user-snapshot.service.js', () => ({
  userSnapshotService: { capture: jest.fn(async () => ({ success: true, snapshot: { id: 's' } })), latest: jest.fn(async () => null), recreate: jest.fn(), list: jest.fn(async () => []) },
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');
const { default: orgChartRouter } = await import('../routes/org-chart.routes.js');
const { default: meRouter } = await import('../routes/me.routes.js');
const { peopleService } = await import('../services/people.service.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', orgChartRouter);
  a.use('/api/v1/organization', organizationRouter);
  a.use('/api/v1/me', meRouter);
  return a;
}

const OLD_NAMES = ['mobilePhone', 'workPhone', 'avatarUrl', 'avatar_url', 'photoUrl']; // vocabulary-allow: the old names, quoted to refuse them

function hasNoOldName(value: unknown): void {
  const text = JSON.stringify(value);
  for (const old of OLD_NAMES) expect(text).not.toContain(`"${old}"`);
}

/** The person being edited is linked to Google and Microsoft 365. */
function primeLinkedPerson(): void {
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('SELECT id, role, email, google_workspace_id, microsoft_365_id FROM person_directory WHERE id = $1')) {
      return { rows: [{ id: PERSON, role: 'user', google_workspace_id: '100001', microsoft_365_id: '11111111-0000-4000-8000-000000000001' }] };
    }
    if (text.includes('is_external_admin, updated_at') && text.includes('FROM person_directory')) {
      return { rows: [{ id: PERSON, email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', role: 'user', is_active: true }] };
    }
    if (text.includes('SELECT google_workspace_id, microsoft_365_id, email FROM person_directory')) {
      return { rows: [{ google_workspace_id: '100001', microsoft_365_id: '11111111-0000-4000-8000-000000000001', email: 'pat@example.com' }] };
    }
    return { rows: [], rowCount: 0 };
  });
}

/** The fields written to the person by the first updatePerson call. */
function written(): Record<string, unknown> {
  return ((updatePerson.mock.calls[0] ?? [])[1] ?? {}) as Record<string, unknown>;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
});

describe('PUT /organization/users/{id} takes mobile_phone, work_phone and photo_url', () => {
  it('stores them and sends the phones to Google and the mobile phone to Microsoft 365', async () => {
    primeLinkedPerson();
    const res = await request(app()).put(`/api/v1/organization/users/${PERSON}`)
      .send({ mobile_phone: '+1 555 0100', work_phone: '+1 555 0101', photo_url: PHOTO });
    expect(res.status).toBe(200);
    expect(written()).toMatchObject({ mobile_phone: '+1 555 0100', work_phone: '+1 555 0101', photo_url: PHOTO });
    expect(gws.updateUser).toHaveBeenCalledWith(ORG_ID, '100001', expect.objectContaining({
      phones: [{ type: 'mobile', value: '+1 555 0100' }, { type: 'work', value: '+1 555 0101' }],
    }));
    expect(graph.updateUser).toHaveBeenCalledWith('11111111-0000-4000-8000-000000000001', expect.objectContaining({ mobile_phone: '+1 555 0100' }));
  });

  it('sends Microsoft 365 the six fields it keeps, each under the name the mapper reads', async () => {
    primeLinkedPerson();
    const res = await request(app()).put(`/api/v1/organization/users/${PERSON}`).send({
      first_name: 'Pat', last_name: 'Lee', job_title_name: 'Analyst', department: 'Operations', location: 'Room 4', mobile_phone: '+1 555 0100',
    });
    expect(res.status).toBe(200);
    expect(graph.updateUser).toHaveBeenCalledTimes(1);
    expect(graph.updateUser).toHaveBeenCalledWith('11111111-0000-4000-8000-000000000001', {
      given_name: 'Pat', surname: 'Lee', job_title_name: 'Analyst', department: 'Operations', office_location: 'Room 4', mobile_phone: '+1 555 0100',
    });
  });

  it('does not read the old names', async () => {
    primeLinkedPerson();
    const old = Object.fromEntries(OLD_NAMES.map((n) => [n, 'x']));
    const res = await request(app()).put(`/api/v1/organization/users/${PERSON}`).send({ first_name: 'Pat', ...old });
    expect(res.status).toBe(200);
    const fields = written();
    for (const column of ['mobile_phone', 'work_phone', 'photo_url']) expect(fields).not.toHaveProperty(column);
    expect(gws.updateUser).toHaveBeenCalledWith(ORG_ID, '100001', expect.objectContaining({ phones: undefined }));
  });
});

describe('My profile answers and takes mobile_phone, work_phone and photo_url', () => {
  it('GET /me/profile', async () => {
    mockQuery.mockImplementation(async (text: string) =>
      text.includes('profile_completeness, profile_updated_at')
        ? { rows: [{ id: SELF, email: 'me@example.com', photo_url: PHOTO, mobile_phone: '+1 555 0100', work_phone: '+1 555 0101' }] }
        : { rows: [] });
    const res = await request(app()).get('/api/v1/me/profile');
    expect(res.status).toBe(200);
    expect(res.body.data.profile).toMatchObject({ photo_url: PHOTO, mobile_phone: '+1 555 0100', work_phone: '+1 555 0101' });
    hasNoOldName(res.body);
  });

  it('PUT /me/profile stores both phones', async () => {
    const res = await request(app()).put('/api/v1/me/profile').send({ mobile_phone: '+1 555 0100', work_phone: '+1 555 0101' });
    expect(res.status).toBe(200);
    expect(updatePerson).toHaveBeenCalledWith(SELF, expect.objectContaining({ mobile_phone: '+1 555 0100', work_phone: '+1 555 0101' }));
  });

  it('GET /me/team answers photo_url for direct reports, and every team query selects photo_url', async () => {
    mockQuery.mockImplementation(async (text: string) =>
      /department, photo_url\s+FROM person_directory/.test(text) ? { rows: [{ id: 'p', first_name: 'A', photo_url: PHOTO }] } : { rows: [] });
    const res = await request(app()).get('/api/v1/me/team');
    expect(res.status).toBe(200);
    expect(res.body.data.direct_reports[0].photo_url).toBe(PHOTO);
    hasNoOldName(res.body);
  });
});

describe('the org chart and the People directory answer photo_url', () => {
  it('GET /organization/users/{id}/direct-reports', async () => {
    mockQuery.mockResolvedValue({ rows: [{ user_id: PERSON_UUID, email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', photo_data: PHOTO, direct_reports_count: '0' }] });
    const res = await request(app()).get(`/api/v1/organization/users/${PERSON_UUID}/direct-reports`);
    expect(res.status).toBe(200);
    expect(res.body.data[0].photo_url).toBe(PHOTO);
    hasNoOldName(res.body);
  });

  it("a person's profile, seen by that person, answers photo_url and both phones", async () => {
    mockQuery.mockImplementation(async (text: string) =>
      text.includes('ou.mobile_phone, ou.work_phone')
        ? { rows: [{ id: SELF, email: 'me@example.com', first_name: 'Me', last_name: 'Self', photo_url: PHOTO, mobile_phone: '+1 555 0100', work_phone: '+1 555 0101' }] }
        : { rows: [] });
    const profile = await peopleService.getPersonProfile(SELF, SELF, ORG_ID);
    expect(profile).toMatchObject({ photo_url: PHOTO, mobile_phone: '+1 555 0100', work_phone: '+1 555 0101' });
    hasNoOldName(profile);
  });
});
