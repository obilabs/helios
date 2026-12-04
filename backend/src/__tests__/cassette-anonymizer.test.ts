import { describe, it, expect } from '@jest/globals';
import { CassetteAnonymizer, findLeaks } from '../testing/cassette-anonymizer.js';
import type { CassetteEntry } from '../testing/google-cassette.js';

// The real values here are made up; a committed test never names a real tenant.
const REAL = 'realcorp-tenant.io';
const options = {
  domains: { [REAL]: 'corp.example.test' },
  keepLocalParts: ['ava.lin'],
  names: { 'Jordan Realname': 'Admin Person' },
};

function raw(): CassetteEntry[] {
  return [
    {
      seq: 1, t: '2026-12-03T16:00:00.000Z', method: 'GET', host: 'admin.googleapis.com',
      path: 'admin/directory/v1/users', query: { domain: REAL, pageToken: 'token-real-1' }, body: null, status: 200,
      headers: { 'content-type': 'application/json' },
      data: {
        nextPageToken: 'token-real-2',
        users: [
          { id: '112233445566778899001', primaryEmail: `ava.lin@${REAL}`, name: { fullName: 'Ava Lin' }, customerId: 'C03abc9xy',
            thumbnailPhotoUrl: 'https://lh3.googleusercontent.com/a/real', lastLoginIp: '81.2.69.160', creationTime: '2026-11-24T10:00:00.000Z' },
          { id: '998877665544332211009', primaryEmail: `jordan@${REAL}`, name: { fullName: 'Jordan Realname' },
            phones: [{ value: '+44 20 7946 0958', type: 'work' }] },
        ],
      },
    },
    {
      seq: 2, t: '2026-12-03T16:00:05.000Z', method: 'GET', host: 'admin.googleapis.com',
      path: `admin/directory/v1/users/jordan%40${REAL}`, query: null, body: null, status: 200, headers: {},
      data: { id: '998877665544332211009', primaryEmail: `jordan@${REAL}`, thumbnailPhotoUrl: '//lh3.googleusercontent.com/a/real=mo' },
    },
    {
      seq: 3, t: '2026-12-03T16:00:09.000Z', method: 'POST', host: 'admin.googleapis.com',
      path: 'admin/directory/v1/groups/00gjdgxs1abcdef/members', query: null,
      body: { email: 'friend@personal-mail.net', role: 'MEMBER' }, status: 200, headers: {},
      data: { id: '00gjdgxs1abcdef', email: 'friend@personal-mail.net', role: 'MEMBER', type: 'USER' },
    },
    {
      seq: 4, t: '2026-12-03T16:00:12.000Z', method: 'POST', host: 'admin.googleapis.com',
      path: 'admin/datatransfer/v1/transfers', query: null,
      body: { userKey: `jordan@${REAL}` }, status: 200, headers: {}, data: {},
    },
    {
      seq: 5, t: '2026-12-03T16:00:13.000Z', method: 'POST', host: 'admin.googleapis.com',
      path: `admin/directory/v1/users/jordan%40${REAL}/signOut`, query: null, body: null, status: 204, headers: {}, data: null,
    },
  ];
}

describe('cassette anonymiser', () => {
  it("keeps Google's fixed words where ids go, in queries, paths and bodies", () => {
    const entries: CassetteEntry[] = [
      { seq: 1, t: '', method: 'GET', host: 'admin.googleapis.com', path: 'admin/directory/v1/users',
        query: { customer: 'my_customer' }, body: null, status: 200, headers: {}, data: { users: [] } },
      { seq: 2, t: '', method: 'GET', host: 'admin.googleapis.com', path: 'admin/directory/v1/customer/my_customer/domains',
        query: null, body: null, status: 200, headers: {}, data: { domains: [] } },
      { seq: 3, t: '', method: 'DELETE', host: 'www.googleapis.com', path: 'drive/v3/files/1AbCdEfGh2IjKlMnOp/permissions/anyoneWithLink',
        query: null, body: { permissionId: 'anyoneWithLink', fileId: '1AbCdEfGh2IjKlMnOp' }, status: 204, headers: {}, data: null },
    ];
    const out = new CassetteAnonymizer(options).entries(entries);
    expect(out[0].query?.customer).toBe('my_customer');
    expect(out[1].path).toBe('admin/directory/v1/customer/my_customer/domains');
    expect(out[2].path).toMatch(/\/permissions\/anyoneWithLink$/);
    expect(out[2].path).not.toContain('1AbCdEfGh2IjKlMnOp');
    expect((out[2].body as any).permissionId).toBe('anyoneWithLink');
  });

  it('finds the real data in a raw recording', () => {
    const leaks = findLeaks(raw());
    expect(leaks.length).toBeGreaterThan(0);
    expect(leaks.join('\n')).not.toContain(REAL); // reports places, never values
  });

  it('leaves nothing outside the allow-list and keeps one mapping across the run', () => {
    const out = new CassetteAnonymizer(options).entries(raw());
    expect(findLeaks(out)).toEqual([]);
    const text = JSON.stringify(out);
    expect(text).not.toContain(REAL);
    expect(text).not.toContain('Jordan Realname');
    expect(text).not.toContain('token-real');
    expect(text).not.toContain('81.2.69.160');
    expect(text).not.toContain('googleusercontent');

    const users = (out[0].data as any).users;
    // A listed persona keeps its name part; anyone else becomes userN.
    expect(users[0].primaryEmail).toBe('ava.lin@corp.example.test');
    expect(users[1].primaryEmail).toMatch(/^user\d+@corp\.example\.test$/);
    // The same person and id are the same stand-in in the list, the path and the body.
    expect(out[1].path).toBe(`admin/directory/v1/users/${encodeURIComponent(users[1].primaryEmail)}`.replace('%40', '%40'));
    expect((out[1].data as any).id).toBe(users[1].id);
    // Group id in the path matches the group id in the response.
    expect(out[2].path).toBe(`admin/directory/v1/groups/${(out[2].data as any).id}/members`);
    // An outside address is still outside, under a stand-in domain.
    expect((out[2].body as any).email).toMatch(/@outside\.example\.com$/);
    // The page token the list returned is the one the next request sends.
    expect(out[0].query?.pageToken).not.toBe('token-real-1');
    expect(users[1].phones[0].value).toBe('+1 555 0100');
    // An address under an id-like key stays an address, so later paths still match.
    expect((out[3].body as any).userKey).toBe(users[1].primaryEmail);
    expect(out[4].path).toBe(`admin/directory/v1/users/${users[1].primaryEmail.replace('@', '%40')}/signOut`);
    expect(users[0].creationTime).toBe('2026-11-24T10:00:00.000Z');
  });
});
