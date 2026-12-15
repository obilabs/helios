/**
 * Google lists are read to the end (2026-12-15). Each read below used to take
 * the first page as the whole list: a user's groups past 200, buildings past
 * 100, rooms past 500 (with the type filter applied to that page only) and a
 * calendar's sharing entries past 100 were missing without a word. A page that
 * fails fails the read, with no partial list.
 *
 * Also: the connection tests no longer report a user count read from a sample
 * of one to five users.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn(async () => ({ rows: [] })) } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type ListFn = jest.Mock<(args: any) => Promise<any>>;
const fake = {
  groupsList: jest.fn() as ListFn,
  buildingsList: jest.fn() as ListFn,
  calendarsList: jest.fn() as ListFn,
  aclList: jest.fn() as ListFn,
  usersList: jest.fn() as ListFn,
  domainsList: jest.fn() as ListFn,
};
jest.unstable_mockModule('googleapis', () => ({
  google: {
    admin: jest.fn(() => ({
      groups: { list: fake.groupsList },
      users: { list: fake.usersList },
      domains: { list: fake.domainsList },
      resources: { buildings: { list: fake.buildingsList }, calendars: { list: fake.calendarsList } },
    })),
    calendar: jest.fn(() => ({ acl: { list: fake.aclList } })),
  },
}));
jest.unstable_mockModule('google-auth-library', () => ({ JWT: jest.fn().mockImplementation(() => ({})) }));

const { googleWorkspaceService } = await import('../services/google-workspace.service.js');
const svc = googleWorkspaceService as any;

/** Two pages, the first pointing at the second. */
const twoPages = (fn: ListFn, key: string, first: any[], second: any[]) => {
  fn.mockResolvedValueOnce({ data: { [key]: first, nextPageToken: 'page-2' } })
    .mockResolvedValueOnce({ data: { [key]: second } });
};
/** A first page that points at a second page that fails. */
const secondPageFails = (fn: ListFn, key: string, first: any[]) => {
  fn.mockResolvedValueOnce({ data: { [key]: first, nextPageToken: 'page-2' } })
    .mockRejectedValueOnce(new Error('Backend Error'));
};

beforeEach(() => {
  Object.values(fake).forEach((fn) => fn.mockReset());
  svc.getCredentials = jest.fn(async () => ({ client_email: 'sa@example.iam', private_key: 'k', project_id: 'p' }));
  svc.getAdminEmail = jest.fn(async () => 'admin@example.com');
});

describe('getUserGroups', () => {
  it('reads every page', async () => {
    twoPages(fake.groupsList, 'groups', [{ id: 'g1' }, { id: 'g2' }], [{ id: 'g3' }]);
    const r = await googleWorkspaceService.getUserGroups('org-1', 'user-1');
    expect(r.success).toBe(true);
    expect(r.data.map((g: any) => g.id)).toEqual(['g1', 'g2', 'g3']);
    expect(fake.groupsList.mock.calls[1][0]).toMatchObject({ userKey: 'user-1', pageToken: 'page-2' });
  });

  it('a failed page fails the read, with no list', async () => {
    secondPageFails(fake.groupsList, 'groups', [{ id: 'g1' }]);
    const r = await googleWorkspaceService.getUserGroups('org-1', 'user-1');
    expect(r.success).toBe(false);
    expect(r.data).toBeUndefined();
  });
});

describe('listBuildings', () => {
  it('reads every page', async () => {
    twoPages(fake.buildingsList, 'buildings', [{ buildingId: 'b1' }], [{ buildingId: 'b2' }]);
    const r = await googleWorkspaceService.listBuildings('org-1');
    expect(r.buildings?.map((b) => b.buildingId)).toEqual(['b1', 'b2']);
    expect(fake.buildingsList.mock.calls[1][0]).toMatchObject({ pageToken: 'page-2' });
  });

  it('a failed page fails the read', async () => {
    secondPageFails(fake.buildingsList, 'buildings', [{ buildingId: 'b1' }]);
    const r = await googleWorkspaceService.listBuildings('org-1');
    expect(r.success).toBe(false);
    expect(r.buildings).toBeUndefined();
  });
});

describe('listCalendarResources', () => {
  it('reads every page, then applies the type filter to the whole list', async () => {
    twoPages(
      fake.calendarsList,
      'items',
      [{ resourceId: 'r1', resourceType: 'Projector', resourceCategory: 'OTHER' }],
      [{ resourceId: 'r2', resourceType: 'Room', resourceCategory: 'CONFERENCE_ROOM' }],
    );
    const r = await googleWorkspaceService.listCalendarResources('org-1', { resourceType: 'conference_room' });
    expect(fake.calendarsList).toHaveBeenCalledTimes(2);
    expect(r.resources?.map((x) => x.resourceId)).toEqual(['r2']);
  });

  it('a failed page fails the read', async () => {
    secondPageFails(fake.calendarsList, 'items', [{ resourceId: 'r1' }]);
    const r = await googleWorkspaceService.listCalendarResources('org-1');
    expect(r.success).toBe(false);
    expect(r.resources).toBeUndefined();
  });
});

describe('listCalendarAcl', () => {
  it('reads every page', async () => {
    twoPages(fake.aclList, 'items', [{ id: 'user:a@example.com', role: 'reader' }], [{ id: 'user:b@example.net', role: 'writer' }]);
    const r = await googleWorkspaceService.listCalendarAcl('org-1', 'room@example.com');
    expect(r.acl?.map((e) => e.id)).toEqual(['user:a@example.com', 'user:b@example.net']);
    expect(fake.aclList.mock.calls[1][0]).toMatchObject({ calendarId: 'room@example.com', pageToken: 'page-2' });
  });

  it('a failed page fails the read', async () => {
    secondPageFails(fake.aclList, 'items', [{ id: 'user:a@example.com' }]);
    const r = await googleWorkspaceService.listCalendarAcl('org-1', 'room@example.com');
    expect(r.success).toBe(false);
    expect(r.acl).toBeUndefined();
  });
});

describe('connection tests report no count from a sample', () => {
  it('testConnection', async () => {
    fake.domainsList.mockResolvedValue({ data: {} });
    fake.usersList.mockResolvedValue({ data: { users: [{ id: 'u1', isAdmin: true }] } });
    const r = await googleWorkspaceService.testConnection('org-1', 'example.com', 'admin@example.com');
    expect(r.success).toBe(true);
    expect(r.details).not.toHaveProperty('userCount');
    expect(r.details).not.toHaveProperty('adminUsers');
  });

  it('testConnectionWithDelegation', async () => {
    fake.usersList.mockResolvedValue({ data: { users: [{ id: 'u1' }] } });
    fake.groupsList.mockResolvedValue({ data: {} });
    const r = await googleWorkspaceService.testConnectionWithDelegation({ client_email: 'sa', private_key: 'k', project_id: 'p' } as any, 'admin@example.com', 'example.com');
    expect(r.success).toBe(true);
    expect(r.details).not.toHaveProperty('userCount');
  });
});
