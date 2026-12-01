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
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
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
});
