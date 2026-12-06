/**
 * getUsers reads every page when asked (2026-12-05). The sync read one page of
 * up to 500 and treated everyone else as gone.
 */
import { describe, it, expect, jest } from '@jest/globals';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn(async () => ({ rows: [] })) } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { googleWorkspaceService } = await import('../services/google-workspace.service.js');

function fakeAdmin(pages: Array<{ users: any[]; nextPageToken?: string }>) {
  const list = jest.fn(async (_args: any) => ({ data: pages.shift() ?? { users: [] } }));
  jest.spyOn(googleWorkspaceService as any, 'getCredentials').mockResolvedValue({ client_email: 'sa@example.iam' });
  jest.spyOn(googleWorkspaceService as any, 'createAdminClient').mockReturnValue({ users: { list } });
  return list;
}
const u = (n: number) => ({ id: `g${n}`, primaryEmail: `p${n}@example.com`, name: {} });

describe('getUsers paging', () => {
  it('with allPages, follows nextPageToken to the end', async () => {
    const list = fakeAdmin([
      { users: [u(1), u(2)], nextPageToken: 't2' },
      { users: [u(3)], nextPageToken: 't3' },
      { users: [u(4)] },
    ]);
    const res = await googleWorkspaceService.getUsers('org-1', 'example.com', 'admin@example.com', 500, { allPages: true });
    expect(res.success).toBe(true);
    expect(res.users?.map((x) => x.id)).toEqual(['g1', 'g2', 'g3', 'g4']);
    expect(list).toHaveBeenCalledTimes(3);
    expect(list.mock.calls[1][0]).toMatchObject({ pageToken: 't2' });
  });

  it('a failed page fails the whole call', async () => {
    let n = 0;
    jest.spyOn(googleWorkspaceService as any, 'getCredentials').mockResolvedValue({ client_email: 'sa@example.iam' });
    jest.spyOn(googleWorkspaceService as any, 'createAdminClient').mockReturnValue({
      users: { list: jest.fn(async () => { n++; if (n === 2) throw new Error('page 2 failed'); return { data: { users: [u(1)], nextPageToken: 't2' } }; }) },
    });
    const res = await googleWorkspaceService.getUsers('org-1', 'example.com', 'admin@example.com', 500, { allPages: true });
    expect(res.success).toBe(false);
    expect(res.users).toBeUndefined();
  });

  it('without allPages, reads one page as before', async () => {
    const list = fakeAdmin([{ users: [u(1)], nextPageToken: 't2' }, { users: [u(2)] }]);
    const res = await googleWorkspaceService.getUsers('org-1', 'example.com', 'admin@example.com', 100);
    expect(res.users?.map((x) => x.id)).toEqual(['g1']);
    expect(list).toHaveBeenCalledTimes(1);
  });
});
