import { describe, it, expect } from '@jest/globals';
import { directResourceKey, isDeletedListing, proxyPathTarget, proxyRefusedShape } from '../middleware/proxy-paths.js';

describe('directResourceKey', () => {
  it('decodes an address that arrives URL-encoded', () => {
    expect(directResourceKey('admin/directory/v1/users/ana%40example.com', 'users')).toBe('ana@example.com');
  });

  it('reads a plain address, an id, a trailing slash and a query string', () => {
    expect(directResourceKey('admin/directory/v1/users/ana@example.com', 'users')).toBe('ana@example.com');
    expect(directResourceKey('admin/directory/v1/users/113423699759092746019/', 'users')).toBe('113423699759092746019');
    expect(directResourceKey('admin/directory/v1/users/ana%40example.com?fields=id', 'users')).toBe('ana@example.com');
    expect(directResourceKey('admin/directory/v1/groups/team%40example.com', 'groups')).toBe('team@example.com');
  });

  it('is null for something beneath a user, so removing an alias is not read as removing the user', () => {
    expect(directResourceKey('admin/directory/v1/users/ana%40example.com/aliases/a%40example.com', 'users')).toBeNull();
    expect(directResourceKey('admin/directory/v1/users/ana%40example.com/undelete', 'users')).toBeNull();
    expect(directResourceKey('admin/directory/v1/users/ana%40example.com/photos/thumbnail', 'users')).toBeNull();
  });

  it('is null for something beneath a group, so removing a member is not read as removing the group', () => {
    expect(directResourceKey('admin/directory/v1/groups/team%40example.com/members/ana%40example.com', 'groups')).toBeNull();
    expect(directResourceKey('admin/directory/v1/groups/team%40example.com/aliases/t%40example.com', 'groups')).toBeNull();
  });

  it('is null for the collection itself', () => {
    expect(directResourceKey('admin/directory/v1/users', 'users')).toBeNull();
    expect(directResourceKey('admin/directory/v1/users?customer=my_customer', 'users')).toBeNull();
  });

  it('leaves a key that is not valid encoding as it is', () => {
    expect(directResourceKey('admin/directory/v1/users/100%done', 'users')).toBe('100%done');
  });
});

describe('isDeletedListing', () => {
  it('is true only for an entry Google marks with a deletion time', () => {
    expect(isDeletedListing({ deletionTime: '2026-11-26T19:52:00.000Z' })).toBe(true);
    expect(isDeletedListing({})).toBe(false);
    expect(isDeletedListing({ deletionTime: null })).toBe(false);
    expect(isDeletedListing(undefined)).toBe(false);
  });
});

describe('proxyPathTarget', () => {
  it('a change to a Google user, under the user, names the user', () => {
    expect(proxyPathTarget('google', 'PUT', 'admin/directory/v1/users/ana%40example.com')).toBe('ana@example.com');
    expect(proxyPathTarget('google', 'POST', 'admin/directory/v1/users/ana@example.com/makeAdmin')).toBe('ana@example.com');
    expect(proxyPathTarget('google', 'DELETE', 'admin/directory/v1/users/113423699759092746019/aliases/a@x.com')).toBe('113423699759092746019');
  });

  it('a read of the directory and a new user name nobody', () => {
    expect(proxyPathTarget('google', 'GET', 'admin/directory/v1/users/ana@example.com')).toBeNull();
    expect(proxyPathTarget('google', 'POST', 'admin/directory/v1/users')).toBeNull();
  });

  it('a Gmail path names its user, read or change, except "me"', () => {
    expect(proxyPathTarget('google', 'GET', 'gmail/v1/users/ana@example.com/settings/forwardingAddresses')).toBe('ana@example.com');
    expect(proxyPathTarget('google', 'PUT', 'gmail/v1/users/me/settings/vacation')).toBeNull();
  });

  it('a change to a Microsoft 365 user names the user', () => {
    expect(proxyPathTarget('microsoft', 'PATCH', 'v1.0/users/ana@example.com')).toBe('ana@example.com');
    expect(proxyPathTarget('microsoft', 'POST', 'beta/users/0f1e/assignLicense')).toBe('0f1e');
    expect(proxyPathTarget('microsoft', 'GET', 'v1.0/users/ana@example.com')).toBeNull();
    expect(proxyPathTarget('microsoft', 'PATCH', 'v1.0/me')).toBeNull();
  });
});

describe('proxyPathTarget: group members', () => {
  it('a change to a Google group member names the member', () => {
    expect(proxyPathTarget('google', 'DELETE', 'admin/directory/v1/groups/team%40example.com/members/ana%40example.com')).toBe('ana@example.com');
    expect(proxyPathTarget('google', 'PATCH', 'admin/directory/v1/groups/team@example.com/members/ana@example.com')).toBe('ana@example.com');
    expect(proxyPathTarget('google', 'POST', 'admin/directory/v1/groups/team@example.com/members', { email: 'ana@example.com', role: 'OWNER' })).toBe('ana@example.com');
    expect(proxyPathTarget('google', 'GET', 'admin/directory/v1/groups/team@example.com/members/ana@example.com')).toBeNull();
  });

  it('a change to a Microsoft 365 group member names the member', () => {
    expect(proxyPathTarget('microsoft', 'DELETE', 'v1.0/groups/g1/members/0f1e/$ref')).toBe('0f1e');
    expect(proxyPathTarget('microsoft', 'POST', 'v1.0/groups/g1/members/$ref',
      { '@odata.id': 'https://graph.microsoft.com/v1.0/directoryObjects/0f1e' })).toBe('0f1e');
    expect(proxyPathTarget('microsoft', 'GET', 'v1.0/groups/g1/members')).toBeNull();
  });
});

describe('proxyRefusedShape: calls Helios does not pass on', () => {
  it('Microsoft Graph $batch and member binds on a group are refused', () => {
    expect(proxyRefusedShape('microsoft', 'POST', 'v1.0/$batch', { requests: [] })).toMatch(/\$batch/);
    expect(proxyRefusedShape('microsoft', 'POST', 'v1.0/groups',
      { displayName: 'X', 'members@odata.bind': ['https://graph.microsoft.com/v1.0/users/0f1e'] })).toMatch(/members@odata\.bind/);
    expect(proxyRefusedShape('microsoft', 'PATCH', 'v1.0/groups/g1',
      { 'Owners@odata.bind': ['https://graph.microsoft.com/v1.0/users/0f1e'] })).toMatch(/odata\.bind/i);
    expect(proxyRefusedShape('microsoft', 'DELETE', "v1.0/groups('g1')/members/0f1e/$ref")).toMatch(/parentheses/);
    expect(proxyRefusedShape('microsoft', 'DELETE', 'v1.0/groups/g1/members/$ref?$id=https://graph.microsoft.com/v1.0/directoryObjects/0f1e')).toBeTruthy();
  });

  it('ordinary calls pass', () => {
    expect(proxyRefusedShape('microsoft', 'POST', 'v1.0/groups', { displayName: 'X' })).toBeNull();
    expect(proxyRefusedShape('microsoft', 'PATCH', 'v1.0/groups/g1', { description: 'x' })).toBeNull();
    expect(proxyRefusedShape('microsoft', 'DELETE', 'v1.0/groups/g1/members/0f1e/$ref')).toBeNull();
    expect(proxyRefusedShape('microsoft', 'GET', "v1.0/groups('g1')")).toBeNull();
    expect(proxyRefusedShape('google', 'POST', 'admin/directory/v1/groups/team%40example.com/members', { email: 'a@example.com' })).toBeNull();
  });

  it('dot segments and encoded slashes are refused on either provider', () => {
    expect(proxyRefusedShape('google', 'DELETE', 'admin/directory/v1/groups/x/../users/a%40example.com')).toBeTruthy();
    expect(proxyRefusedShape('google', 'DELETE', 'admin/directory/v1/groups/x%2Fmembers/a')).toBeTruthy();
    expect(proxyRefusedShape('microsoft', 'PATCH', 'v1.0/users/./0f1e')).toBeTruthy();
  });
});
