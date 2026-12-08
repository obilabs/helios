/**
 * Syncing groups from Google keeps each group's Helios id.
 *
 * Until 2026-12-01 syncGroups deleted every Google group and inserted it again
 * with a new id. On a real tenant, pressing "Sync Groups" broke every
 * onboarding template (they store group ids), and the delete cascaded to group
 * members and API relay rules.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(sql: string, params?: unknown[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({
  // The real inTransaction runs the work on one connection; here the work just runs.
  db: { query, inTransaction: (work: () => Promise<unknown>) => work() },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { googleWorkspaceService } = await import('../services/google-workspace.service.js');

const ORG = 'org-1';

beforeEach(() => {
  query.mockReset().mockImplementation(async (sql: string) => {
    if (/INSERT INTO access_groups/.test(sql)) return { rows: [{ id: 'kept-id' }] };
    return { rows: [], rowCount: 0 };
  });
  jest.spyOn(googleWorkspaceService as any, 'getGroups').mockResolvedValue({
    success: true,
    data: { groups: [
      { id: 'g-staff', name: 'All staff', email: 'all-staff@example.org', directMembersCount: 3 },
      { id: 'g-support', name: 'Support', email: 'support@example.org', directMembersCount: 2 },
    ] },
  });
  jest.spyOn(googleWorkspaceService as any, 'getGroupMembers').mockResolvedValue({ success: true, data: { members: [] } });
});

describe('syncGroups', () => {
  it('never deletes every Google group before inserting (that changed every id)', async () => {
    await googleWorkspaceService.syncGroups(ORG);
    const sqls = query.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => /DELETE FROM access_groups WHERE organization_id = \$1 AND platform = \$2\s*$/.test(s.trim()))).toBe(false);
  });

  it('updates each group in place, keyed on the Google id', async () => {
    await googleWorkspaceService.syncGroups(ORG);
    const inserts = query.mock.calls.filter((c) => /INSERT INTO access_groups/.test(String(c[0])));
    expect(inserts).toHaveLength(2);
    for (const [sql] of inserts) {
      expect(String(sql)).toMatch(/ON CONFLICT \(organization_id, platform, external_id\) DO UPDATE/);
    }
  });

  it('removes only the groups that are gone from Google, after the upserts', async () => {
    await googleWorkspaceService.syncGroups(ORG);
    const calls = query.mock.calls.map((c) => [String(c[0]), c[1]] as const);
    const del = calls.findIndex(([s]) => /DELETE FROM access_groups/.test(s));
    const lastInsert = calls.map(([s]) => /INSERT INTO access_groups/.test(s)).lastIndexOf(true);
    expect(del).toBeGreaterThan(lastInsert);
    expect(calls[del][0]).toMatch(/NOT \(external_id = ANY\(\$2::text\[\]\)\)/);
    expect(calls[del][1]).toEqual([ORG, ['g-staff', 'g-support']]);
  });

  // Google's groups list can take minutes to include a group just created. A
  // sync in that window must not remove the group Helios has just added.
  it("keeps a group added in the last 10 minutes even when Google's list leaves it out", async () => {
    await googleWorkspaceService.syncGroups(ORG);
    const del = query.mock.calls.map((c) => String(c[0])).find((s) => /DELETE FROM access_groups/.test(s))!;
    expect(del).toMatch(/created_at < NOW\(\) - INTERVAL '10 minutes'/);
  });
});

describe('recordCreatedGroup', () => {
  it("writes the group from Google's create answer, keyed on the Google id like a sync", async () => {
    const id = await googleWorkspaceService.recordCreatedGroup(ORG, {
      id: 'g-new',
      email: 'team@example.org',
      name: 'Team',
      description: 'Team mail',
    });
    expect(id).toBe('kept-id');
    const [sql, params] = query.mock.calls.find((c) => /INSERT INTO access_groups/.test(String(c[0])))!;
    expect(String(sql)).toMatch(/ON CONFLICT \(organization_id, platform, external_id\) DO UPDATE/);
    expect(String(sql)).toMatch(/'google_workspace', 'google_group'/);
    expect((params as unknown[]).slice(0, 5)).toEqual([ORG, 'Team', 'team@example.org', 'Team mail', 'g-new']);
  });

  it('writes nothing without a Google id', async () => {
    expect(await googleWorkspaceService.recordCreatedGroup(ORG, { email: 'x@example.org' })).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
});
