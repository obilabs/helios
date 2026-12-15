/**
 * Bulk "Add to Groups" / "Remove from Groups" work on the groups shown on the
 * Groups page (access_groups / access_group_members). The CSV names a group by
 * its address (groupEmail). A Google Workspace group is changed in Google
 * first; when Google refuses, the row fails and Helios is not changed.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const addUserToGroup = jest.fn<(...args: any[]) => Promise<any>>();
const removeUserFromGroup = jest.fn<(...args: any[]) => Promise<any>>();

// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.unstable_mockModule('../services/queue.service.js', () => ({ queueService: {} }));
jest.unstable_mockModule('../websocket/bulk-operations.gateway.js', () => ({ bulkOperationEvents: {} }));
jest.unstable_mockModule('../services/google-workspace-batch.service.js', () => ({ googleWorkspaceBatchService: {} }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { addUserToGroup, removeUserFromGroup },
}));

const { bulkOperationsService } = await import('../services/bulk-operations.service.js');
const run = (type: string, item: any) => (bulkOperationsService as any).processItem(type, item, 'org-1', 'admin-1');
const sqlCalls = () => query.mock.calls.map(([text]) => String(text));
const wrote = (sql: string) => sqlCalls().some((text) => text.includes(sql));

type Group = { id: string; name: string; external_id: string | null; platform: string };

function stack(group: Group | null, { member = false } = {}) {
  query.mockImplementation(async (text: string) => {
    const sql = String(text);
    if (sql.includes('FROM person_directory')) return { rows: [{ id: 'u1', email: 'a@corp.test' }] };
    if (sql.includes('FROM access_groups')) return { rows: group ? [group] : [] };
    if (sql.includes('SELECT id FROM access_group_members')) return { rows: member ? [{ id: 'm1' }] : [] };
    return { rows: [], rowCount: 1 };
  });
}

const helios: Group = { id: 'g1', name: 'Engineering', external_id: null, platform: 'manual' };
const google: Group = { id: 'g2', name: 'Sales', external_id: 'gw-42', platform: 'google_workspace' };

describe('bulk group membership', () => {
  beforeEach(() => {
    query.mockReset();
    addUserToGroup.mockReset();
    removeUserFromGroup.mockReset();
  });

  it('add: finds the group by its address on the Groups page table and adds the person', async () => {
    stack(helios);
    const out = await run('group_membership_add', { groupEmail: 'eng@corp.test', userEmail: 'a@corp.test' });

    expect(sqlCalls().some((s) => s.includes('FROM access_groups') && s.includes('LOWER(email)'))).toBe(true);
    expect(wrote('INSERT INTO access_group_members')).toBe(true);
    expect(sqlCalls().some((s) => s.includes('user_group'))).toBe(false);
    expect(out).toMatchObject({ userId: 'u1', groupId: 'g1', action: 'added', googleWorkspace: 'not linked' });
    expect(addUserToGroup).not.toHaveBeenCalled();
  });

  it('add: a Google Workspace group is changed in Google first', async () => {
    stack(google);
    addUserToGroup.mockResolvedValue({ success: true });
    const out = await run('group_membership_add', { groupEmail: 'sales@corp.test', userEmail: 'a@corp.test' });

    expect(addUserToGroup).toHaveBeenCalledWith('org-1', 'a@corp.test', 'gw-42');
    expect(wrote('INSERT INTO access_group_members')).toBe(true);
    expect(out.googleWorkspace).toBe('added');
  });

  it('add: when Google refuses, the row fails and Helios is not changed', async () => {
    stack(google);
    addUserToGroup.mockResolvedValue({ success: false, error: 'Not Authorized' });

    await expect(run('group_membership_add', { groupEmail: 'sales@corp.test', userEmail: 'a@corp.test' }))
      .rejects.toThrow(/Google Workspace refused.*Not Authorized.*Nothing was changed/);
    expect(wrote('INSERT INTO access_group_members')).toBe(false);
  });

  it('add: an unknown group fails with the address in the message', async () => {
    stack(null);
    await expect(run('group_membership_add', { groupEmail: 'nobody@corp.test', userEmail: 'a@corp.test' }))
      .rejects.toThrow(/Group not found: nobody@corp.test/);
  });

  it('add: a group id is only looked up inside the organization', async () => {
    stack(helios);
    await run('group_membership_add', { groupId: 'g1', userEmail: 'a@corp.test' });
    const lookup = query.mock.calls.find(([text]) => String(text).includes('FROM access_groups'));
    expect(String(lookup?.[0])).toMatch(/organization_id = \$2/);
    expect(lookup?.[1]).toEqual(['g1', 'org-1']);
  });

  it('remove: marks the membership removed, like the Groups page', async () => {
    stack(helios, { member: true });
    const out = await run('group_membership_remove', { groupEmail: 'eng@corp.test', userEmail: 'a@corp.test' });

    expect(sqlCalls().some((s) => s.includes('UPDATE access_group_members') && s.includes('removed_at = NOW()'))).toBe(true);
    expect(out).toMatchObject({ action: 'removed', googleWorkspace: 'not linked' });
  });

  it('remove: a person who is not a member fails and nothing is sent to Google', async () => {
    stack(google, { member: false });
    await expect(run('group_membership_remove', { groupEmail: 'sales@corp.test', userEmail: 'a@corp.test' }))
      .rejects.toThrow(/Membership not found/);
    expect(removeUserFromGroup).not.toHaveBeenCalled();
  });

  it('remove: when Google refuses, Helios is not changed', async () => {
    stack(google, { member: true });
    removeUserFromGroup.mockResolvedValue({ success: false, error: 'Backend Error' });
    await expect(run('group_membership_remove', { groupEmail: 'sales@corp.test', userEmail: 'a@corp.test' }))
      .rejects.toThrow(/Google Workspace refused/);
    expect(wrote('UPDATE access_group_members')).toBe(false);
  });
});
