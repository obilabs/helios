/**
 * The Google sync never marks a person deleted on absence alone (2026-12-05).
 *
 * The recorded run on 2026-12-03 showed a person created two seconds earlier
 * marked deleted by the sync, with no way back: Google's list had not caught up,
 * the sync read one page of up to 500 and treated everyone missing from it as
 * gone, and a deleted row was never revived when Google listed it again.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type Row = Record<string, any>;
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount?: number }>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../services/cache.service.js', () => ({ cacheService: { invalidateDirectory: jest.fn(async () => undefined) } }));
const getUsers = jest.fn<any>();
const googleAccountExists = jest.fn<any>();
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { getUsers, googleAccountExists },
}));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({ decodeServiceAccountKey: jest.fn() }));
jest.unstable_mockModule('../services/oauth-token-sync.service.js', () => ({ OAuthTokenSyncService: class {} }));
jest.unstable_mockModule('../lib/sync-settings.js', () => ({ loadSyncSettings: jest.fn(async () => ({ fieldOwnership: {} })) }));
jest.unstable_mockModule('../services/microsoft-sync.service.js', () => ({ microsoftSyncService: {} }));
jest.unstable_mockModule('../services/field-drift.service.js', () => ({
  fieldDriftService: { reconcileUser: jest.fn(async () => ({ pulled: 0, drifted: 0, converged: 0 })) },
}));
jest.unstable_mockModule('../services/login-activity-sync.service.js', () => ({ loginActivitySync: {} }));
jest.unstable_mockModule('../services/app-access-activity-sync.service.js', () => ({ appAccessActivitySync: {} }));
jest.unstable_mockModule('../services/google-scope-grants.service.js', () => ({ googleScopeGrants: {} }));

const { syncScheduler } = await import('../services/sync-scheduler.service.js');
const { ABSENT_FROM_GOOGLE, ABSENCE_GRACE_MS, answerFromError } = await import('../lib/sync-absence.js');

const ORG = 'org-1';
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** Helios rows matched by Google id, and the rows the absence query returns. */
let rowsByGoogleId: Record<string, Row>;
let missingRows: Row[];

const googleUser = (id: string, email: string, suspended = false) => ({
  id, primaryEmail: email, name: { givenName: 'A', familyName: 'B', fullName: 'A B' }, suspended, orgUnitPath: '/',
});

beforeEach(() => {
  jest.clearAllMocks();
  rowsByGoogleId = {};
  missingRows = [];
  mockQuery.mockImplementation(async (text: string, params?: unknown[]) => {
    if (text.includes('FROM organizations o')) return { rows: [{ domain: 'example.com', name: 'Org', admin_email: 'admin@example.com' }] };
    if (text.includes('SELECT id, google_workspace_id, email, deleted_at, deleted_reason FROM organization_users')) {
      const row = rowsByGoogleId[String(params?.[1])];
      return { rows: row ? [row] : [] };
    }
    if (text.includes('NOT (google_workspace_id = ANY')) return { rows: missingRows };
    if (text.includes('INSERT INTO organization_users')) return { rows: [{ id: 'new-row' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
});

const markedDeleted = () =>
  mockQuery.mock.calls.filter(([t]) => /SET status = 'deleted'/.test(String(t)));

describe('sync reads the whole directory', () => {
  it('asks for every page, not the first 500', async () => {
    getUsers.mockResolvedValueOnce({ success: true, users: [] });
    await syncScheduler.syncOrganizationData(ORG);
    expect(getUsers).toHaveBeenCalledWith(ORG, 'example.com', 'admin@example.com', 500, { allPages: true });
  });

  it('a failed read marks nobody deleted', async () => {
    getUsers.mockResolvedValueOnce({ success: false, error: 'page 2 failed' });
    missingRows = [{ id: 'r1', email: 'old@example.com', google_workspace_id: 'g1', linked_at: ago(86_400_000) }];
    await expect(syncScheduler.syncOrganizationData(ORG)).rejects.toThrow('page 2 failed');
    expect(markedDeleted()).toHaveLength(0);
  });
});

describe('absence from the list is not enough to mark a person deleted', () => {
  it('a person linked minutes ago is left alone, and Google is not even asked', async () => {
    getUsers.mockResolvedValueOnce({ success: true, users: [] });
    missingRows = [{ id: 'r1', email: 'new@example.com', google_workspace_id: 'g1', linked_at: ago(2_000) }];
    await syncScheduler.syncOrganizationData(ORG);
    expect(googleAccountExists).not.toHaveBeenCalled();
    expect(markedDeleted()).toHaveLength(0);
  });

  it('a person Google still has is left alone', async () => {
    getUsers.mockResolvedValueOnce({ success: true, users: [] });
    missingRows = [{ id: 'r1', email: 'old@example.com', google_workspace_id: 'g1', linked_at: ago(ABSENCE_GRACE_MS + 60_000) }];
    googleAccountExists.mockResolvedValueOnce('present');
    await syncScheduler.syncOrganizationData(ORG);
    expect(googleAccountExists).toHaveBeenCalledWith(ORG, 'g1');
    expect(markedDeleted()).toHaveLength(0);
  });

  it('an error asking Google is not a deletion', async () => {
    getUsers.mockResolvedValueOnce({ success: true, users: [] });
    missingRows = [{ id: 'r1', email: 'old@example.com', google_workspace_id: 'g1', linked_at: ago(86_400_000) }];
    googleAccountExists.mockResolvedValueOnce('unknown');
    await syncScheduler.syncOrganizationData(ORG);
    expect(markedDeleted()).toHaveLength(0);
  });

  it('only Google saying "not found" marks the person deleted, with the reason recorded', async () => {
    getUsers.mockResolvedValueOnce({ success: true, users: [] });
    missingRows = [{ id: 'r1', email: 'gone@example.com', google_workspace_id: 'g1', linked_at: ago(86_400_000) }];
    googleAccountExists.mockResolvedValueOnce('gone');
    await syncScheduler.syncOrganizationData(ORG);
    const calls = markedDeleted();
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual(['r1', ABSENT_FROM_GOOGLE]);
  });
});

describe('a person the sync marked deleted comes back when Google lists them again', () => {
  const revived = () => mockQuery.mock.calls.filter(([t]) => /SET deleted_at = NULL, deleted_reason = NULL, status = \$2/.test(String(t)));

  it('brings back a row the sync marked, with Google\'s suspended state', async () => {
    rowsByGoogleId.g1 = { id: 'r1', google_workspace_id: 'g1', email: 'back@example.com', deleted_at: ago(60_000), deleted_reason: ABSENT_FROM_GOOGLE };
    getUsers.mockResolvedValueOnce({ success: true, users: [googleUser('g1', 'back@example.com', true)] });
    await syncScheduler.syncOrganizationData(ORG);
    expect(revived()).toHaveLength(1);
    expect(revived()[0][1]).toEqual(['r1', 'suspended']);
  });

  it('never brings back a person an admin deleted', async () => {
    rowsByGoogleId.g1 = { id: 'r1', google_workspace_id: 'g1', email: 'kept@example.com', deleted_at: ago(60_000), deleted_reason: null };
    getUsers.mockResolvedValueOnce({ success: true, users: [googleUser('g1', 'kept@example.com')] });
    await syncScheduler.syncOrganizationData(ORG);
    expect(revived()).toHaveLength(0);
    expect(mockQuery.mock.calls.some(([t]) => /deleted_at = NULL/.test(String(t)))).toBe(false);
  });
});

describe("reading Google's answer", () => {
  it('404 is gone; anything else is unknown', () => {
    expect(answerFromError({ code: 404, message: 'Resource Not Found: userKey' })).toBe('gone');
    expect(answerFromError({ code: 403, message: 'Not Authorized to access this resource/api' })).toBe('unknown');
    expect(answerFromError({ code: 500, message: 'Backend Error' })).toBe('unknown');
    expect(answerFromError({ message: 'socket hang up' })).toBe('unknown');
  });
});
