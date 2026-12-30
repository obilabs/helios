/**
 * Bulk user update and bulk suspend change Google Workspace as well as Helios
 * for a linked account, Google first, so the two cannot disagree silently.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const updateUser = jest.fn<(...args: any[]) => Promise<any>>();
const suspendUser = jest.fn<(...args: any[]) => Promise<any>>();

// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
const logged = jest.fn();
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: logged },
}));
jest.unstable_mockModule('../services/queue.service.js', () => ({ queueService: {} }));
jest.unstable_mockModule('../websocket/bulk-operations.gateway.js', () => ({ bulkOperationEvents: {} }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { updateUser, suspendUser },
}));

const { bulkOperationsService } = await import('../services/bulk-operations.service.js');
const run = (type: string, item: any) => (bulkOperationsService as any).processItem(type, item, 'org-1', 'admin-1');
const wrote = (sql: string) => query.mock.calls.some(([text]) => String(text).includes(sql));

describe('bulk operations and Google Workspace', () => {
  beforeEach(() => {
    query.mockReset();
    updateUser.mockReset();
    suspendUser.mockReset();
  });

  const linked = (googleId: string | null, role = 'user') =>
    query.mockImplementation(async (text: string) => {
      const sql = String(text);
      if (sql.includes('FROM person_directory') && sql.includes('google_workspace_id')) {
        return { rows: [{ id: 'u1', email: 'a@corp.test', role, google_workspace_id: googleId, account_id: 'u1' }] };
      }
      if (sql.includes('COUNT(*)')) return { rows: [{ count: '1' }] };
      // The person store reads the person before changing them.
      if (sql.startsWith('SELECT * FROM people WHERE id = $1')) return { rows: [{ id: 'u1', organization_id: 'org-1' }] };
      if (sql.startsWith('SELECT id FROM')) return { rows: [{ id: 'list-1' }] };
      return { rows: [], rowCount: 1 };
    });

  it('update: pushes the same fields to Google for a linked account, then updates Helios', async () => {
    linked('100123');
    updateUser.mockResolvedValue({ success: true });
    const out = await run('user_update', { email: 'a@corp.test', job_title_name: 'Lead', department: 'Ops' });

    expect(updateUser).toHaveBeenCalledWith('org-1', '100123', expect.objectContaining({ job_title_name: 'Lead', department: 'Ops' }));
    expect(wrote('UPDATE people SET')).toBe(true);
    expect(out.google_workspace).toBe('updated');
  });

  it('update: when Google refuses, the row fails and Helios is not changed', async () => {
    linked('100123');
    updateUser.mockResolvedValue({ success: false, error: 'Invalid Input' });

    await expect(run('user_update', { email: 'a@corp.test', job_title_name: 'Lead' })).rejects.toThrow(/^Google Workspace refused the change for a@corp\.test\. Nothing was changed\. The server log has the reason\.$/);
    expect(wrote('UPDATE people SET')).toBe(false);
  });

  it('update: an account that is not linked is changed in Helios only, and says so', async () => {
    linked(null);
    const out = await run('user_update', { email: 'a@corp.test', job_title_name: 'Lead' });
    expect(updateUser).not.toHaveBeenCalled();
    expect(out.google_workspace).toBe('not linked');
  });

  it('update and create: the retired job title field is refused, not ignored', async () => {
    linked('100123');
    await expect(run('user_update', { email: 'a@corp.test', jobTitle: 'Lead' })).rejects.toThrow(/jobTitle is no longer accepted; use job_title_name/); // vocabulary-allow: the retired name, sent to be refused
    await expect(run('user_create', { email: 'b@corp.test', first_name: 'B', last_name: 'C', job_title: 'Lead' })).rejects.toThrow(/job_title is no longer accepted/); // vocabulary-allow: the retired name, sent to be refused
    expect(updateUser).not.toHaveBeenCalled();
    expect(wrote('UPDATE people SET')).toBe(false);
    expect(wrote('INSERT INTO people')).toBe(false);
  });

  it('update: an unknown address fails before anything is sent to Google', async () => {
    query.mockResolvedValue({ rows: [] });
    await expect(run('user_update', { email: 'nobody@corp.test', job_title_name: 'Lead' })).rejects.toThrow(/User not found/);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('suspend: suspends in Google first for a linked account', async () => {
    linked('100123');
    suspendUser.mockResolvedValue({ success: true });
    const out = await run('user_suspend', { email: 'a@corp.test' });
    expect(suspendUser).toHaveBeenCalledWith('org-1', '100123');
    expect(out.google_workspace).toBe('suspended');
  });

  it('suspend: removes the sessions of the person it suspends', async () => {
    linked(null);
    await run('user_suspend', { email: 'a@corp.test' });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('helios_suspend_account'), ['u1', 'deactivated', 'bulk_suspension', null]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('core_end_sessions'), ['u1']);
  });

  it.each([
    ['user_update', { email: 'a@corp.test', department: 'Ops' }, 'UPDATE people SET'],
    ['user_suspend', { email: 'a@corp.test' }, 'helios_suspend_account'],
  ])('%s: when Google took the change and Helios cannot save it, the row says so and the log keeps the error', async (type, item, write) => {
    linked('100123');
    updateUser.mockResolvedValue({ success: true });
    suspendUser.mockResolvedValue({ success: true });
    const answer = query.getMockImplementation()!;
    query.mockImplementation(async (sql: string, ...rest: any[]) => {
      if (String(sql).includes(write)) throw Object.assign(new Error('disk full'), { severity: 'ERROR', code: '53100' });
      return answer(sql, ...rest);
    });
    await expect(run(type, item)).rejects.toThrow(/^Google Workspace was changed, but Helios could not save the change\. The server log has the reason\.$/);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('not saved in Helios'), { personId: 'u1', code: '53100', error: 'disk full' });
  });

  it.each([
    ['user_update', { email: 'a@corp.test', department: 'Ops' }],
    ['user_suspend', { email: 'a@corp.test' }],
  ])('%s: a link on record that is not an account id is not sent to Google, and the row fails', async (type, item) => {
    linked('b@corp.test');
    await expect(run(type, item)).rejects.toThrow(/is not an account id\. Link the account again\. Nothing was changed\.$/);
    expect([updateUser.mock.calls, suspendUser.mock.calls]).toEqual([[], []]);
    expect([wrote('UPDATE people SET'), wrote('helios_suspend_account')]).toEqual([false, false]);
  });

  it('suspend: when Google refuses, the user is not marked suspended in Helios', async () => {
    linked('100123');
    suspendUser.mockResolvedValue({ success: false, error: 'Not Authorized' });
    await expect(run('user_suspend', { email: 'a@corp.test' })).rejects.toThrow(/^Google Workspace refused to suspend a@corp\.test\. Nothing was changed\. The server log has the reason\.$/);
    expect(wrote('helios_suspend_account')).toBe(false);
    expect(wrote('core_end_sessions')).toBe(false);
  });
});
