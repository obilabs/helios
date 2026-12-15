/**
 * The Google Workspace module sync (performFullSync, modules.routes):
 *   - lists users for the whole account (customer my_customer), not one
 *     domain. Listing the primary domain only left out people on the other
 *     domains, and the clean-up then deleted their gw_synced_users rows.
 *   - stores each group's member count from Google's directMembersCount. It
 *     used to read one member and store 0 or 1, and 0 when that read failed.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

type QueryResult = { rows: any[] };
const query = jest.fn<(sql: string, params?: unknown[]) => Promise<QueryResult>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../services/telemetry.service.js', () => ({ telemetryService: { trackCommand: jest.fn() } }));

const { GoogleWorkspaceSyncService } = await import('../services/google-workspace-sync.service.js');
const svc = new GoogleWorkspaceSyncService() as any;

const user = (id: string, email: string) => ({ id, primaryEmail: email, name: {} });
const ACCOUNT = [
  user('u1', 'ann@example.com'),
  user('u2', 'bob@example.com'),
  user('u3', 'cat@example.org'), // a secondary domain of the same account
];

/** Answers the way Google does: `domain` lists that domain only, `customer` the whole account. Two users a page. */
function fakeUsersList() {
  return jest.fn(async (args: any) => {
    const all = args.domain ? ACCOUNT.filter((u) => u.primaryEmail.endsWith(`@${args.domain}`)) : ACCOUNT;
    const start = args.pageToken ? Number(args.pageToken) : 0;
    const next = start + 2 < all.length ? String(start + 2) : undefined;
    return { data: { users: all.slice(start, start + 2), nextPageToken: next } };
  });
}

const deleted = () => query.mock.calls
  .filter(([sql]) => sql.startsWith('DELETE FROM gw_synced_users'))
  .map(([, params]) => (params as unknown[])[1]);

beforeEach(() => {
  query.mockReset();
  query.mockImplementation(async (sql: string) => {
    if (sql.startsWith('SELECT google_id, email FROM gw_synced_users')) {
      return { rows: ACCOUNT.map((u) => ({ google_id: u.id, email: u.primaryEmail })) };
    }
    return { rows: [] };
  });
});

describe('syncUsers', () => {
  it('lists every user in the account, every page, and keeps users on other domains', async () => {
    const list = fakeUsersList();
    const r = await svc.syncUsers({ users: { list } }, 'org-1', 'example.com');

    expect(list.mock.calls[0][0]).toMatchObject({ customer: 'my_customer' });
    expect(list.mock.calls[0][0]).not.toHaveProperty('domain');
    expect(list).toHaveBeenCalledTimes(2);
    expect(r.total).toBe(3);
    expect(deleted()).toEqual([]);
  });

  it('a failed page fails the sync before anything is deleted', async () => {
    const list = jest.fn<(args: any) => Promise<any>>()
      .mockResolvedValueOnce({ data: { users: [ACCOUNT[0]], nextPageToken: 'p2' } })
      .mockRejectedValueOnce(new Error('Backend Error'));
    await expect(svc.syncUsers({ users: { list } }, 'org-1', 'example.com')).rejects.toThrow('Backend Error');
    expect(deleted()).toEqual([]);
  });
});

describe('syncGroups member count', () => {
  const writtenCounts = () => query.mock.calls
    .filter(([sql]) => /INSERT INTO gw_groups|UPDATE gw_groups/.test(sql))
    .map(([, params]) => (params as unknown[])[5]);

  it('stores Google\'s directMembersCount for groups on every page, without listing members', async () => {
    const membersList = jest.fn();
    const groupsList = jest.fn<(args: any) => Promise<any>>()
      .mockResolvedValueOnce({ data: { groups: [{ id: 'g1', email: 'a@example.com', directMembersCount: '250' }], nextPageToken: 'p2' } })
      .mockResolvedValueOnce({ data: { groups: [{ id: 'g2', email: 'b@example.com', directMembersCount: '0' }] } });

    const r = await svc.syncGroups({ groups: { list: groupsList }, members: { list: membersList } }, 'org-1', 'example.com');

    expect(r.total).toBe(2);
    expect(writtenCounts()).toEqual([250, 0]);
    expect(membersList).not.toHaveBeenCalled();
  });

  it('a count Google leaves out is stored as unknown, not 0', async () => {
    const groupsList = jest.fn<(args: any) => Promise<any>>()
      .mockResolvedValueOnce({ data: { groups: [{ id: 'g1', email: 'a@example.com' }] } });
    await svc.syncGroups({ groups: { list: groupsList }, members: { list: jest.fn() } }, 'org-1', 'example.com');
    expect(writtenCounts()).toEqual([null]);
  });
});
