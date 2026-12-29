/**
 * The Google sync's log lines name the Google Workspace domain it reads.
 *
 * They named the organisation's own domain, which can differ from the
 * Workspace the connection was set up with, so the log pointed at a directory
 * the sync never touched.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type Row = Record<string, any>;
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount?: number }>>();
const info = jest.fn<(message: string, meta?: Record<string, unknown>) => void>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info, warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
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

const ORG = 'org-1';
let orgRow: Row;

/** The domain named by the sync's log line with this message. */
const loggedDomain = (message: string) => info.mock.calls.find(([m]) => m === message)?.[1]?.domain;

beforeEach(() => {
  jest.clearAllMocks();
  getUsers.mockResolvedValue({ success: true, users: [] });
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('FROM organizations o')) return { rows: [orgRow] };
    return { rows: [], rowCount: 0 };
  });
});

describe('the sync names the Google Workspace domain it reads', () => {
  it('reads the Workspace domain from the Google connection', async () => {
    orgRow = { domain: 'company.example', name: 'Org', admin_email: 'admin@workspace.example', workspace_domain: 'workspace.example' };
    await syncScheduler.syncOrganizationData(ORG);

    const orgQuery = String(mockQuery.mock.calls.find(([t]) => String(t).includes('FROM organizations o'))?.[0]);
    expect(orgQuery).toContain('gc.domain AS workspace_domain');
  });

  it('names it when the organisation\'s own domain is a different one', async () => {
    orgRow = { domain: 'company.example', name: 'Org', admin_email: 'admin@workspace.example', workspace_domain: 'workspace.example' };
    await syncScheduler.syncOrganizationData(ORG);

    expect(loggedDomain('Starting sync for organization')).toBe('workspace.example');
    expect(loggedDomain('Sync completed successfully')).toBe('workspace.example');
    // The read itself is labelled with the same domain.
    expect(getUsers).toHaveBeenCalledWith(ORG, 'workspace.example', 'admin@workspace.example', 500, { allPages: true });
  });

  it('falls back to the organisation\'s domain when the connection records none', async () => {
    orgRow = { domain: 'company.example', name: 'Org', admin_email: 'admin@company.example', workspace_domain: null };
    await syncScheduler.syncOrganizationData(ORG);

    expect(loggedDomain('Starting sync for organization')).toBe('company.example');
    expect(loggedDomain('Sync completed successfully')).toBe('company.example');
  });
});
