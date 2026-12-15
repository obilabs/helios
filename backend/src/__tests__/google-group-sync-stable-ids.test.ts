/**
 * Syncing groups from Google keeps each group's Helios id.
 *
 * Until 2026-12-01 syncGroups deleted every Google group and inserted it again
 * with a new id. On a real tenant, pressing "Sync Groups" broke every
 * onboarding template (they store group ids), and the delete cascaded to group
 * members and API relay rules. Groups are core groups now; members change
 * through the audited member functions.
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
  query.mockReset().mockImplementation(async (sql: string, params?: unknown[]) => {
    if (/helios_upsert_external_group/.test(sql)) return { rows: [{ id: `kept-${(params as string[])[2]}` }] };
    if (/FROM people|FROM platform_accounts/.test(sql)) {
      return { rows: [{ email: 'ana@example.org', id: 'p-ana' }, { email: 'ben@example.org', id: 'p-ben' }] };
    }
    if (/FROM groups/.test(sql) && /NOT \(external_id = ANY/.test(sql)) return { rows: [{ id: 'old-group' }] };
    if (/helios_sync_group_members/.test(sql)) return { rows: [{ added: 0, removed: 0, unchanged: 0 }] };
    if (/helios_delete_group/.test(sql)) return { rows: [{ done: true }] };
    return { rows: [], rowCount: 0 };
  });
  jest.spyOn(googleWorkspaceService as any, 'getGroups').mockResolvedValue({
    success: true,
    data: { groups: [
      { id: 'g-staff', name: 'All staff', email: 'all-staff@example.org', directMembersCount: 3 },
      { id: 'g-support', name: 'Support', email: 'support@example.org', directMembersCount: 2 },
    ] },
  });
  jest.spyOn(googleWorkspaceService as any, 'getGroupMembers').mockImplementation(async (...args: unknown[]) => (
    args[1] === 'g-staff'
      ? { success: true, data: { members: [{ email: 'ana@example.org', role: 'OWNER' }, { email: 'outsider@else.test', role: 'MEMBER' }] } }
      : { success: false, error: 'Backend Error' }
  ));
});

const sqls = () => query.mock.calls.map((c) => String(c[0]));
const callsTo = (fn: string) => query.mock.calls.filter((c) => String(c[0]).includes(fn));

describe('syncGroups', () => {
  it('keeps each group by its Google id (core groups, external_source google_workspace)', async () => {
    await googleWorkspaceService.syncGroups(ORG);
    expect(sqls().some((s) => /DELETE FROM groups/i.test(s))).toBe(false);
    const upserts = callsTo('helios_upsert_external_group');
    expect(upserts.map((c) => (c[1] as unknown[]).slice(0, 3))).toEqual([
      [ORG, 'google_workspace', 'g-staff'],
      [ORG, 'google_workspace', 'g-support'],
    ]);
  });

  it("makes a group's synced members Google's, with their role; people Helios does not have are left out", async () => {
    await googleWorkspaceService.syncGroups(ORG);
    const syncs = callsTo('helios_sync_group_members');
    expect(syncs).toHaveLength(1);
    expect((syncs[0]![1] as unknown[])[0]).toBe('kept-g-staff');
    expect(JSON.parse(String((syncs[0]![1] as unknown[])[1]))).toEqual([{ person_id: 'p-ana', role: 'owner' }]);
  });

  it('a group whose members could not be read keeps its members', async () => {
    await googleWorkspaceService.syncGroups(ORG);
    const groups = callsTo('helios_sync_group_members').map((c) => (c[1] as unknown[])[0]);
    expect(groups).not.toContain('kept-g-support');
  });

  it('reads every group\'s members from Google before it writes anything', async () => {
    const order: string[] = [];
    const answer = query.getMockImplementation()!;
    query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (/INSERT|DELETE|UPDATE|helios_/.test(sql)) order.push('write');
      return answer(sql, params);
    });
    const members = (googleWorkspaceService as any).getGroupMembers.getMockImplementation();
    (googleWorkspaceService as any).getGroupMembers.mockImplementation(async (...args: unknown[]) => {
      order.push('google');
      return members(...args);
    });
    await googleWorkspaceService.syncGroups(ORG);
    expect(order.lastIndexOf('google')).toBeLessThan(order.indexOf('write'));
    expect(order.filter((o) => o === 'google')).toHaveLength(2);
  });

  it('removes only the groups that are gone from Google, after the upserts, through the audited delete', async () => {
    await googleWorkspaceService.syncGroups(ORG);
    const calls = query.mock.calls.map((c) => [String(c[0]), c[1]] as const);
    const find = calls.findIndex(([s]) => /FROM groups/.test(s) && /NOT \(external_id = ANY/.test(s));
    const lastUpsert = calls.map(([s]) => /helios_upsert_external_group/.test(s)).lastIndexOf(true);
    expect(find).toBeGreaterThan(lastUpsert);
    expect(calls[find]![1]).toEqual([ORG, ['g-staff', 'g-support']]);
    const deletes = callsTo('helios_delete_group');
    expect(deletes.map((c) => (c[1] as unknown[])[0])).toEqual(['old-group']);
  });

  // Google's groups list can take minutes to include a group just created. A
  // sync in that window must not remove the group Helios has just added.
  it("keeps a group added in the last 10 minutes even when Google's list leaves it out", async () => {
    await googleWorkspaceService.syncGroups(ORG);
    const find = sqls().find((s) => /FROM groups/.test(s) && /NOT \(external_id = ANY/.test(s))!;
    expect(find).toMatch(/created_at < NOW\(\) - INTERVAL '10 minutes'/);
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
    expect(id).toBe('kept-g-new');
    const [, params] = callsTo('helios_upsert_external_group')[0]!;
    expect((params as unknown[]).slice(0, 6)).toEqual([ORG, 'google_workspace', 'g-new', 'Team', 'team@example.org', 'Team mail']);
    expect(JSON.parse(String((params as unknown[])[6]))).toMatchObject({ group_type: 'google_group' });
  });

  it('writes nothing without a Google id', async () => {
    expect(await googleWorkspaceService.recordCreatedGroup(ORG, { email: 'x@example.org' })).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
});
