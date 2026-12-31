/**
 * The two mappers between a provider's field names and Helios's:
 * lib/microsoft-graph-user.ts and lib/google-user.ts.
 */
import { describe, it, expect } from '@jest/globals';
import {
  fromGraphAccountNames, fromGraphLicense, fromGraphUser, GRAPH_ACCOUNT_NAMES_SELECT, GRAPH_USER_SELECT, graphAddressFilter, toGraphNewUser, toGraphUserChanges, withGraphNames,
} from '../lib/microsoft-graph-user.js';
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
      .toEqual({
        id: 'm1', sign_in_name: 'ab@x.test', email: 'a.b@x.test', display_name: 'A B', proxy_addresses: ['a.b@x.test', 'old@x.test'],
        is_guest_account: false, is_directory_synced: false, has_federation_id: false,
      });
    expect(fromGraphAccountNames({ id: 'm1' })).toMatchObject({ sign_in_name: undefined, proxy_addresses: [] });
  });

  it('knows an account Microsoft does not rename: from an on-premises directory, or a guest', () => {
    expect(fromGraphAccountNames({ id: 'm1', onPremisesSyncEnabled: true, onPremisesImmutableId: 'x' })) // vocabulary-allow: Microsoft Graph user fields
      .toMatchObject({ is_directory_synced: true, has_federation_id: true });
    expect(fromGraphAccountNames({ id: 'm1', userType: 'Guest' })).toMatchObject({ is_guest_account: true }); // vocabulary-allow: Microsoft Graph user field
    expect(GRAPH_ACCOUNT_NAMES_SELECT.split(',')).toEqual(expect.arrayContaining(['userType', 'onPremisesSyncEnabled', 'onPremisesImmutableId', 'proxyAddresses'])); // vocabulary-allow: Microsoft Graph user fields
  });

  it('writes a new sign-in name and mail address', () => {
    expect(toGraphUserChanges({ sign_in_name: 'new@x.test', email: 'new@x.test' }))
      .toEqual({ userPrincipalName: 'new@x.test', mail: 'new@x.test' }); // vocabulary-allow: Microsoft Graph user fields
    expect(toGraphUserChanges({ email: 'new@x.test' })).toEqual({ mail: 'new@x.test' });
  });

  it('looks for an address as a sign-in name, a mail address and another address, with a quote doubled', () => {
    expect(graphAddressFilter('user', "o'neil@x.test")).toBe([
      "userPrincipalName eq 'o''neil@x.test'", "mail eq 'o''neil@x.test'", // vocabulary-allow: Microsoft Graph user fields
      "proxyAddresses/any(a:a eq 'SMTP:o''neil@x.test')", "proxyAddresses/any(a:a eq 'smtp:o''neil@x.test')",
    ].join(' or '));
    expect(graphAddressFilter('group', 'a@x.test')).not.toContain('userPrincipalName'); // vocabulary-allow: Microsoft Graph user field
  });

  it('stores the names an account has now in its synced record; one without a mail address keeps none', () => {
    const record = { id: 'm1', displayName: 'A', mail: 'old@x.test' };
    expect(withGraphNames(record, { sign_in_name: 'new@x.test', email: 'new@x.test', addresses: ['new@x.test', 'old@x.test'] })).toEqual({
      id: 'm1', displayName: 'A', userPrincipalName: 'new@x.test', mail: 'new@x.test', proxyAddresses: ['SMTP:new@x.test', 'smtp:old@x.test'], // vocabulary-allow: Microsoft Graph user fields
    });
    expect(withGraphNames({ id: 'm2' }, { sign_in_name: 'new@x.test', email: null, addresses: [] })).not.toHaveProperty('mail');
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
