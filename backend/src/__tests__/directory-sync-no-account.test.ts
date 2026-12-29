/**
 * A Google Workspace sync files people, never Helios accounts.
 *
 * A new Google user becomes a person (core `people`) with a Google platform
 * account (`platform_accounts`, keyed by the Google user id). A Helios account
 * is made only at first Google sign-in or by an administrator, so the sync
 * issues no INSERT INTO accounts. Disconnecting Google removes the Google
 * platform accounts and deletes only people who came from Google alone and
 * have no Helios account.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type Row = Record<string, any>;
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount?: number }>>();
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: async (work: () => Promise<unknown>) => work() },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../services/cache.service.js', () => ({ cacheService: { invalidateDirectory: jest.fn(async () => undefined) } }));
const getUsers = jest.fn<any>();
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { getUsers, googleAccountExists: jest.fn() },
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
const { disconnectPlatform, GOOGLE_DISCONNECTED } = await import('../lib/directory-link.js');

const ORG = 'org-1';
const sql = () => mockQuery.mock.calls.map(([t]) => String(t));
const callsMatching = (re: RegExp) => mockQuery.mock.calls.filter(([t]) => re.test(String(t)));

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('FROM organizations o')) return { rows: [{ domain: 'example.com', name: 'Org', admin_email: 'admin@example.com' }] };
    if (text.includes('INSERT INTO people')) return { rows: [{ id: 'person-new' }], rowCount: 1 };
    if (text.includes('INSERT INTO platform_accounts')) return { rows: [{ id: 'pa-new' }], rowCount: 1 };
    // Nobody yet: no platform account with this Google id, nobody at this address.
    return { rows: [], rowCount: 0 };
  });
});

describe('a Google sync of a new user', () => {
  beforeEach(async () => {
    getUsers.mockResolvedValueOnce({
      success: true,
      users: [{ id: 'g-100', primaryEmail: 'new@example.com', name: { givenName: 'New', familyName: 'Person' }, suspended: false }],
    });
    await syncScheduler.syncOrganizationData(ORG);
  });

  it('creates a person', () => {
    const people = callsMatching(/INSERT INTO people/);
    expect(people).toHaveLength(1);
    expect(people[0][1]).toEqual(expect.arrayContaining([ORG, 'new@example.com', 'New', 'Person', 'staff']));
  });

  it('creates their Google platform account, keyed by the Google user id', () => {
    const accounts = callsMatching(/INSERT INTO platform_accounts/);
    expect(accounts).toHaveLength(1);
    const params = accounts[0][1] as unknown[];
    expect(params.slice(0, 5)).toEqual([ORG, 'google_workspace', 'g-100', 'person-new', 'new@example.com']);
    expect(params[6]).toBe('active');
    expect(params[7]).toBe('synced');
  });

  it('issues no INSERT INTO accounts', () => {
    expect(sql().some((t) => /INSERT INTO accounts\b/i.test(t))).toBe(false);
    expect(sql().some((t) => /organization_users/.test(t))).toBe(false); // vocabulary-allow: the retired table, quoted to check it is gone
  });
});

describe('a suspended Google user', () => {
  it('is recorded as suspended on the platform account (the database suspends any Helios account)', async () => {
    getUsers.mockResolvedValueOnce({
      success: true,
      users: [{ id: 'g-200', primaryEmail: 'held@example.com', name: { givenName: 'Held', familyName: 'Back' }, suspended: true }],
    });
    await syncScheduler.syncOrganizationData(ORG);
    const params = callsMatching(/INSERT INTO platform_accounts/)[0][1] as unknown[];
    expect(params[6]).toBe('suspended');
    // The account itself is not touched in TypeScript.
    expect(sql().some((t) => /UPDATE accounts/i.test(t))).toBe(false);
  });
});

describe('a Google sync records whether the account is a guest', () => {
  const sync = async (user: Record<string, unknown>) => {
    getUsers.mockResolvedValueOnce({
      success: true,
      users: [{ id: 'g-200', primaryEmail: 'g@partner.example', name: { givenName: 'G', familyName: 'Uest' }, suspended: false, ...user }],
    });
    await syncScheduler.syncOrganizationData(ORG);
    const account = callsMatching(/INSERT INTO platform_accounts/)[0];
    return (account[1] as unknown[])[9];
  };

  it('writes true for a guest and files the person from their accounts', async () => {
    expect(await sync({ isGuestUser: true })).toBe(true);
    expect(callsMatching(/UPDATE people p SET person_type = f\.person_type/)).toHaveLength(1);
  });

  it('writes false for a member, so a cleared guest account clears on the next sync', async () => {
    expect(await sync({ isGuestUser: false })).toBe(false);
  });

  it('an absent field is not a guest on the full sync', async () => {
    expect(await sync({})).toBe(false);
  });
});

describe('disconnecting Google Workspace', () => {
  it('deletes only people from Google alone with no Helios account, and removes the Google accounts', async () => {
    mockQuery.mockImplementation(async (text: string) => {
      if (text.includes('SELECT DISTINCT pd.id')) return { rows: [{ id: 'p-google-only' }] };
      if (text.includes('helios_delete_person')) return { rows: [{ done: true }] };
      if (text.includes('DELETE FROM platform_accounts')) return { rows: [{ person_id: 'p-admin' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });

    const result = await disconnectPlatform(ORG, 'google_workspace', 'admin-1', GOOGLE_DISCONNECTED);

    const pick = callsMatching(/SELECT DISTINCT pd\.id/)[0];
    expect(String(pick[0])).toMatch(/pd\.account_id IS NULL/);
    expect(pick[1]).toEqual([ORG, 'google_workspace', 'microsoft_365']);

    const deleted = callsMatching(/helios_delete_person/);
    expect(deleted).toHaveLength(1);
    expect(deleted[0][1]).toEqual(['p-google-only', 'admin-1', GOOGLE_DISCONNECTED]);

    // The deleted person's Google id is kept (marked deleted) so a reconnect can restore them by it.
    const kept = callsMatching(/UPDATE platform_accounts SET platform_state = 'deleted'/);
    expect(kept[0][1]).toEqual([ORG, 'google_workspace', ['p-google-only']]);
    const removed = callsMatching(/DELETE FROM platform_accounts/);
    expect(removed[0][1]).toEqual([ORG, 'google_workspace', ['p-google-only']]);

    expect(result).toEqual({ accountsRemoved: 2, peopleDeleted: 1 });
  });
});
