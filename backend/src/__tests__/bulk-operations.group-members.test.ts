/**
 * Bulk "Add to Groups" / "Remove from Groups" work on the groups shown on the
 * Groups page (core groups, members changed through lib/group-members.ts). The CSV names a group by
 * its address (group_email). A Google Workspace group is changed in Google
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

type Group = { id: string; name: string; external_id: string | null; external_source: string | null };

function stack(group: Group | null, { member = false } = {}) {
  query.mockImplementation(async (text: string) => {
    const sql = String(text);
    if (sql.includes('FROM person_directory')) return { rows: [{ id: 'u1', email: 'a@corp.test' }] };
    if (sql.includes('FROM groups')) return { rows: group ? [group] : [] };
    if (sql.includes('FROM group_members')) return { rows: member ? [{ membership_source: group?.external_source ? 'synced' : 'assigned' }] : [] };
    return { rows: [], rowCount: 1 };
  });
}

const helios: Group = { id: 'g1', name: 'Engineering', external_id: null, external_source: null };
const google: Group = { id: 'g2', name: 'Sales', external_id: 'gw-42', external_source: 'google_workspace' };
const microsoft: Group = { id: 'g3', name: 'Ops', external_id: 'ms-1', external_source: 'microsoft_365' };

describe('bulk group membership', () => {
  beforeEach(() => {
    query.mockReset();
    addUserToGroup.mockReset();
    removeUserFromGroup.mockReset();
  });

  it('add: finds the group by its address on the Groups page table and adds the person', async () => {
    stack(helios);
    const out = await run('group_membership_add', { group_email: 'eng@corp.test', person_email: 'a@corp.test' });

    expect(sqlCalls().some((s) => s.includes('FROM groups') && s.includes('LOWER(email)'))).toBe(true);
    expect(wrote('helios_add_group_member')).toBe(true);
    expect(sqlCalls().some((s) => s.includes('user_group'))).toBe(false);
    expect(out).toMatchObject({ person_id: 'u1', group_id: 'g1', action: 'added', google_workspace: 'not linked' });
    expect(addUserToGroup).not.toHaveBeenCalled();
  });

  it('add: a Google Workspace group is changed in Google first', async () => {
    stack(google);
    addUserToGroup.mockResolvedValue({ success: true });
    const out = await run('group_membership_add', { group_email: 'sales@corp.test', person_email: 'a@corp.test' });

    expect(addUserToGroup).toHaveBeenCalledWith('org-1', 'a@corp.test', 'gw-42', 'MEMBER');
    const add = query.mock.calls.find(([text]) => String(text).includes('helios_add_group_member'));
    expect(add?.[1]?.slice(0, 4)).toEqual(['g2', 'u1', 'admin-1', 'synced']);
    expect(out.google_workspace).toBe('added');
  });

  it('add: when Google refuses, the row fails and Helios is not changed', async () => {
    stack(google);
    addUserToGroup.mockResolvedValue({ success: false, error: 'Not Authorized' });

    await expect(run('group_membership_add', { group_email: 'sales@corp.test', person_email: 'a@corp.test' }))
      .rejects.toThrow(/Google Workspace refused.*Not Authorized.*Nothing was changed/);
    expect(wrote('helios_add_group_member')).toBe(false);
  });

  it('add: a Microsoft 365 group is refused and nothing is changed', async () => {
    stack(microsoft);
    await expect(run('group_membership_add', { group_email: 'ops@corp.test', person_email: 'a@corp.test' }))
      .rejects.toThrow(/Microsoft 365/);
    expect(wrote('helios_add_group_member')).toBe(false);
  });

  it('add: an unknown group fails with the address in the message', async () => {
    stack(null);
    await expect(run('group_membership_add', { group_email: 'nobody@corp.test', person_email: 'a@corp.test' }))
      .rejects.toThrow(/Group not found: nobody@corp.test/);
  });

  it('add: a group id is only looked up inside the organization', async () => {
    stack(helios);
    await run('group_membership_add', { group_id: 'g1', person_email: 'a@corp.test' });
    const lookup = query.mock.calls.find(([text]) => String(text).includes('FROM groups'));
    expect(String(lookup?.[0])).toMatch(/organization_id = \$2/);
    expect(lookup?.[1]).toEqual(['g1', 'org-1']);
  });

  it('remove: goes through the audited removal, like the Groups page', async () => {
    stack(helios, { member: true });
    const out = await run('group_membership_remove', { group_email: 'eng@corp.test', person_email: 'a@corp.test' });

    expect(wrote('helios_remove_group_member')).toBe(true);
    expect(sqlCalls().some((s) => /DELETE\s+FROM\s+group_members/i.test(s))).toBe(false);
    expect(out).toMatchObject({ action: 'removed', google_workspace: 'not linked' });
  });

  it('remove: a person who is not a member fails and nothing is sent to Google', async () => {
    stack(google, { member: false });
    await expect(run('group_membership_remove', { group_email: 'sales@corp.test', person_email: 'a@corp.test' }))
      .rejects.toThrow(/Membership not found/);
    expect(removeUserFromGroup).not.toHaveBeenCalled();
  });

  it('remove: when Google refuses, Helios is not changed', async () => {
    stack(google, { member: true });
    removeUserFromGroup.mockResolvedValue({ success: false, error: 'Backend Error' });
    await expect(run('group_membership_remove', { group_email: 'sales@corp.test', person_email: 'a@corp.test' }))
      .rejects.toThrow(/Google Workspace refused/);
    expect(wrote('helios_remove_group_member')).toBe(false);
  });
});
