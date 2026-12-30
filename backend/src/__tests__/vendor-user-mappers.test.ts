/**
 * The two mappers between a provider's field names and Helios's:
 * lib/microsoft-graph-user.ts and lib/google-user.ts.
 */
import { describe, it, expect } from '@jest/globals';
import { fromGraphAccountNames, fromGraphLicense, fromGraphUser, GRAPH_USER_SELECT, toGraphNewUser, toGraphUserChanges } from '../lib/microsoft-graph-user.js';
import { fromGoogleAccount, fromGoogleUser, googleOwnedValues, toGoogleManager, toGoogleOrganizations } from '../lib/google-user.js';

describe('Microsoft Graph users and licences', () => {
  it('reads a user into the columns of the synced copy; what Graph left out stays undefined', () => {
    const user = { id: 'm1', jobTitle: 'Analyst', mobilePhone: '5', accountEnabled: false }; // vocabulary-allow: Microsoft Graph user fields
    expect(fromGraphUser(user)).toMatchObject({
      ms_id: 'm1', job_title_name: 'Analyst', mobile_phone: '5', is_account_enabled: false, business_phones: [], assigned_licenses: [],
    });
    expect(fromGraphUser({ id: 'm1' })).toMatchObject({ job_title_name: undefined, is_account_enabled: undefined });
  });

  it('a sync asks for every address of an account: the target rule knows it by them', () => {
    expect(GRAPH_USER_SELECT.split(',')).toEqual(expect.arrayContaining(['userPrincipalName', 'mail', 'proxyAddresses']));
  });

  it('reads the names of an account, its proxy addresses without their kind', () => {
    expect(fromGraphAccountNames({ id: 'm1', userPrincipalName: 'ab@x.test', mail: 'a.b@x.test', displayName: 'A B', proxyAddresses: ['SMTP:a.b@x.test', 'smtp:old@x.test'] }))
      .toEqual({ id: 'm1', sign_in_name: 'ab@x.test', email: 'a.b@x.test', display_name: 'A B', proxy_addresses: ['a.b@x.test', 'old@x.test'] });
    expect(fromGraphAccountNames({ id: 'm1' })).toMatchObject({ sign_in_name: undefined, proxy_addresses: [] });
  });

  it('writes only the fields given, and null clears one', () => {
    expect(toGraphUserChanges({ job_title_name: 'Lead', mobile_phone: null, department: undefined }))
      .toEqual({ jobTitle: 'Lead', mobilePhone: null }); // vocabulary-allow: Microsoft Graph user fields
    expect(toGraphUserChanges({ usage_location: 'CA' })).toEqual({ usageLocation: 'CA' });
  });

  it('writes a new user, enabled unless told otherwise, with a password to change', () => {
    expect(toGraphNewUser({ display_name: 'A B', mail_nickname: 'ab', upn: 'ab@x.test', password: 'p', job_title_name: 'Lead' })).toEqual({
      displayName: 'A B', mailNickname: 'ab', userPrincipalName: 'ab@x.test', accountEnabled: true, department: undefined,
      jobTitle: 'Lead', // vocabulary-allow: Microsoft Graph user field
      passwordProfile: { forceChangePasswordNextSignIn: true, password: 'p' },
    });
  });

  it('counts the seats of a licence', () => {
    const sku = { skuId: 's', skuPartNumber: 'P', consumedUnits: 12, prepaidUnits: { enabled: 10, suspended: 0, warning: 2 } }; // vocabulary-allow: Microsoft Graph subscribedSku field
    expect(fromGraphLicense(sku, null)).toMatchObject({ external_id: 's', name: 'P', seat_count: 10, seats_assigned: 12, seats_available: 0 });
  });
});

describe('Google users', () => {
  const user = {
    organizations: [{ title: 'Second', department: 'B' }, { title: 'Main', department: 'A', primary: true }],
    relations: [{ type: 'assistant', value: 'x@x.test' }, { type: 'manager', value: 'boss@x.test' }],
    phones: [{ type: 'work', value: '1' }, { type: 'mobile', value: '2' }],
    locations: [{ area: 'Toronto' }],
  };

  it('reads an account into the columns of the synced copy; what Google left out stays undefined', () => {
    expect(fromGoogleAccount({
      id: 'g1', primaryEmail: 'pat@x.test', name: { givenName: 'Pat', familyName: 'Lee', fullName: 'Pat Lee' }, isAdmin: true, isDelegatedAdmin: false, suspended: false,
      orgUnitPath: '/Sales', creationTime: 't1', lastLoginTime: 't2', isEnrolledIn2Sv: true, isEnforcedIn2Sv: false,
    })).toEqual({
      google_id: 'g1', email: 'pat@x.test', given_name: 'Pat', family_name: 'Lee', full_name: 'Pat Lee', is_admin: true, is_delegated_admin: false, is_suspended: false,
      org_unit_path: '/Sales', creation_time: 't1', last_login_time: 't2', is_enrolled_2sv: true, is_enforced_2sv: false,
    });
    expect(fromGoogleAccount({ id: 'g1' })).toMatchObject({ google_id: 'g1', email: undefined, is_suspended: undefined });
  });

  it('the synced copy shows the first organization Google lists', () => {
    expect(fromGoogleUser(user)).toEqual({ job_title_name: 'Second', department: 'B', manager_email: 'boss@x.test' });
    expect(fromGoogleUser({})).toEqual({ job_title_name: '', department: '', manager_email: '' });
  });

  it('field ownership compares the primary organization, the one Helios writes', () => {
    expect(googleOwnedValues(user)).toEqual({
      job_title_name: 'Main', department: 'A', manager_email: 'boss@x.test', mobile_phone: '2', work_phone: '1', location: 'Toronto',
    });
    expect(googleOwnedValues(null).job_title_name).toBeUndefined();
  });

  it('writes the primary organization and keeps the rest as Google has it', () => {
    expect(toGoogleOrganizations({ job_title_name: 'New' }, user.organizations)).toEqual([
      { title: 'Second', department: 'B' }, { title: 'New', department: 'A', primary: true },
    ]);
    expect(toGoogleOrganizations({ department: 'A' })).toEqual([{ department: 'A', primary: true }]);
  });

  it('writes the manager, and an empty one clears it', () => {
    expect(toGoogleManager('boss@x.test')).toEqual([{ type: 'manager', value: 'boss@x.test' }]);
    expect(toGoogleManager(null)).toEqual([]);
  });
});
