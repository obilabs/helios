/**
 * Provisioning write-through: when the migration plan provisions a Google
 * destination account, the new account must appear in the Helios directory
 * IMMEDIATELY — not only after the next sync. These tests mock the DB + Google
 * service and assert provisionMigrationDestinations both creates the account
 * AND files it in the directory (a new person when nobody holds the address, a
 * Google platform account linked to the same-identity person when one does),
 * never a Helios account, and that a write-through failure never fails the
 * provisioning itself.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockCreateUser = jest.fn<(orgId: string, u: any) => Promise<any>>();
const mockListDomains = jest.fn<(orgId: string) => Promise<any>>();
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: {
    createUser: mockCreateUser,
    listGoogleWorkspaceDomains: mockListDomains,
    createGroup: jest.fn(),
    addGmailDelegate: jest.fn(),
    addGroupMember: jest.fn(),
  },
}));

const { MigrationPlanService } = await import('../services/migration/migration-plan.service.js');

const svc = new MigrationPlanService();

/** One M365 source on a verified workspace domain -> same-identity destination. */
const MS_ROW = {
  microsoft_365_id: 'm1',
  microsoft_365_upn: 'todd@example.org',
  user_type: 'staff',
  email: 'todd@example.org',
  name: 'Todd Example',
};

/**
 * Route db.query by SQL text. `existingWriteThroughRow` decides whether the
 * write-through existence check finds a row (UPDATE) or not (INSERT).
 */
function primeDb(opts: { existingWriteThroughRow: boolean; existenceThrows?: boolean }) {
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('organization_settings')) return { rows: [] }; // no persisted plan
    if (text.includes('FROM platform_accounts pa')) {
      if (opts.existenceThrows) throw new Error('db down');
      return { rows: [] }; // the new Google id is not linked yet
    }
    if (text.includes('FROM person_directory pd') && text.includes('lower(pd.email)')) {
      return {
        rows: opts.existingWriteThroughRow
          ? [{ id: 'row-99', email: 'todd@example.org', deleted_at: null, deleted_reason: null, has_google: false }]
          : [],
      };
    }
    if (text.includes('INSERT INTO people')) return { rows: [{ id: 'person-new' }] };
    if (text.includes('SELECT * FROM people')) return { rows: [{ id: 'row-99', organization_id: 'org-1' }] };
    if (text.includes('INSERT INTO platform_accounts')) return { rows: [{ id: 'pa-1' }] };
    if (text.includes('microsoft_365_id IS NOT NULL')) return { rows: [MS_ROW] };
    if (text.includes('google_workspace_id IS NOT NULL')) return { rows: [] }; // no existing Google users
    return { rows: [] };
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockListDomains.mockResolvedValue({
    success: true,
    domains: [{ domainName: 'example.org', verified: true }],
  });
  mockCreateUser.mockResolvedValue({ success: true, userId: 'gid-new' });
});

const platformInsert = () => mockQuery.mock.calls.find((c) => /INSERT INTO platform_accounts/i.test(c[0]));

describe('provisioning write-through', () => {
  it('makes a new person and their Google platform account when nobody holds the destination', async () => {
    primeDb({ existingWriteThroughRow: false });

    const res = await svc.provisionMigrationDestinations('org-1', true);

    expect(res.created).toBe(1);
    expect(mockCreateUser).toHaveBeenCalledTimes(1);
    const person = mockQuery.mock.calls.find((c) => /INSERT INTO people/i.test(c[0]));
    expect(person).toBeTruthy();
    expect(person![1]).toContain('todd@example.org');
    // The new Google id is recorded on the platform account, for the new person.
    const pa = platformInsert();
    expect(pa![1]).toEqual(expect.arrayContaining(['org-1', 'google_workspace', 'gid-new', 'person-new']));
    // A directory write never makes a Helios account.
    expect(mockQuery.mock.calls.some((c) => /INSERT INTO accounts/i.test(c[0]))).toBe(false);
  });

  it('links Google to the existing same-identity person in place (keeps the M365 side)', async () => {
    primeDb({ existingWriteThroughRow: true });

    const res = await svc.provisionMigrationDestinations('org-1', true);

    expect(res.created).toBe(1);
    const pa = platformInsert();
    expect(pa![1]).toEqual(expect.arrayContaining(['google_workspace', 'gid-new', 'row-99']));
    // No new person when one already holds the address.
    expect(mockQuery.mock.calls.some((c) => /INSERT INTO people/i.test(c[0]))).toBe(false);
  });

  it('does NOT run write-through in dry-run mode (execute=false)', async () => {
    primeDb({ existingWriteThroughRow: false });

    const res = await svc.provisionMigrationDestinations('org-1', false);

    expect(res.created).toBe(0);
    expect(res.wouldCreate).toBe(1);
    expect(mockCreateUser).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls.some((c) => /INSERT INTO (people|platform_accounts)/i.test(c[0]))).toBe(false);
  });

  it('a write-through DB failure does not fail provisioning (sync reconciles later)', async () => {
    primeDb({ existingWriteThroughRow: false, existenceThrows: true });

    const res = await svc.provisionMigrationDestinations('org-1', true);

    // The account was still created; the write-through error is swallowed.
    expect(res.created).toBe(1);
    expect(mockCreateUser).toHaveBeenCalledTimes(1);
  });
});
