/**
 * The Google sync never marks a person deleted on absence alone (2026-12-05).
 *
 * Marking deleted now means: the person's Google platform account is marked
 * deleted (the database suspends their Helios account) and the person is
 * deleted with ABSENT_FROM_GOOGLE, which a later sync undoes by Google id.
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
jest.unstable_mockModule('../lib/sync-settings.js', () => ({
  loadSyncSettings: jest.fn(async () => ({ needs_saving: false, field_ownership: {} })), syncSettingsNeedSaving: async () => false,
  SyncSettingsNeedSavingError: class extends Error {}, SYNC_SETTINGS_NEED_SAVING_CODE: 'sync_settings_need_saving',
}));
jest.unstable_mockModule('../services/microsoft-sync.service.js', () => ({ microsoftSyncService: {} }));
jest.unstable_mockModule('../services/field-drift.service.js', () => ({
  fieldDriftService: { reconcileUser: jest.fn(async () => ({ pulled: 0, drifted: 0, converged: 0 })), closeUnknownFields: jest.fn(async () => 0) },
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
    // The person a Google id is linked to (lib/directory-link.ts).
    if (text.includes('FROM platform_accounts pa') && text.includes('LEFT JOIN person_directory pd')) {
      const row = rowsByGoogleId[String(params?.[2])];
      return { rows: row ? [row] : [] };
    }
    if (text.includes('NOT (pa.external_id = ANY')) return { rows: missingRows };
    if (text.includes('INSERT INTO people')) return { rows: [{ id: 'new-row' }], rowCount: 1 };
    if (text.includes('INSERT INTO platform_accounts')) return { rows: [{ id: 'pa-1' }], rowCount: 1 };
    if (text.includes('SELECT * FROM people')) return { rows: [{ id: 'r1', organization_id: ORG }] };
    if (text.includes('helios_restore_person') || text.includes('helios_delete_person')) return { rows: [{ done: true }] };
    return { rows: [], rowCount: 0 };
  });
});

/** Persons the sync deleted (helios_delete_person), with their arguments. */
const markedDeleted = () =>
  mockQuery.mock.calls.filter(([t]) => /helios_delete_person/.test(String(t)));
const platformMarkedDeleted = () =>
  mockQuery.mock.calls.filter(([t]) => /UPDATE platform_accounts SET platform_state = 'deleted'/.test(String(t)));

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
    expect(calls[0][1]).toEqual(['r1', null, ABSENT_FROM_GOOGLE]);
    // The Google account is marked deleted: the database suspends the Helios account.
    expect(platformMarkedDeleted()).toHaveLength(1);
    expect(platformMarkedDeleted()[0][1]).toEqual([ORG, 'google_workspace', 'g1']);
  });
});

describe('a person the sync marked deleted comes back when Google lists them again', () => {
  const revived = () => mockQuery.mock.calls.filter(([t]) => /helios_restore_person/.test(String(t)));
  const platformWrites = () => mockQuery.mock.calls.filter(([t]) => /INSERT INTO platform_accounts/.test(String(t)));

  it('brings back a person the sync marked, with Google\'s suspended state', async () => {
    rowsByGoogleId.g1 = { person_id: 'r1', platform_state: 'deleted', id: 'r1', email: 'back@example.com', deleted_at: ago(60_000), deleted_reason: ABSENT_FROM_GOOGLE, has_google: false };
    getUsers.mockResolvedValueOnce({ success: true, users: [googleUser('g1', 'back@example.com', true)] });
    await syncScheduler.syncOrganizationData(ORG);
    expect(revived()).toHaveLength(1);
    expect(revived()[0][1]).toEqual(['r1', null]);
    // The Google account records Google's state (suspended); the database applies it.
    const write = platformWrites()[0][1] as unknown[];
    expect(write.slice(0, 4)).toEqual([ORG, 'google_workspace', 'g1', 'r1']);
    expect(write[6]).toBe('suspended');
  });

  it('never brings back a person an admin deleted, and leaves their Google state alone', async () => {
    rowsByGoogleId.g1 = { person_id: 'r1', platform_state: 'deleted', id: 'r1', email: 'kept@example.com', deleted_at: ago(60_000), deleted_reason: 'Deleted in Helios', has_google: false };
    getUsers.mockResolvedValueOnce({ success: true, users: [googleUser('g1', 'kept@example.com')] });
    await syncScheduler.syncOrganizationData(ORG);
    expect(revived()).toHaveLength(0);
    expect((platformWrites()[0][1] as unknown[])[6]).toBeNull();
  });

  it('never brings back a person by email: only their Google id counts', async () => {
    getUsers.mockResolvedValueOnce({ success: true, users: [googleUser('g-new', 'reused@example.com')] });
    await syncScheduler.syncOrganizationData(ORG);
    expect(revived()).toHaveLength(0);
    // The email lookup only considers live people.
    const byEmail = mockQuery.mock.calls.find(([t]) => /FROM person_directory pd/.test(String(t)) && /lower\(pd\.email\)/.test(String(t)));
    expect(String(byEmail![0])).toMatch(/pd\.deleted_at IS NULL/);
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
