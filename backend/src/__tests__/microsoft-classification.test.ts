/**
 * The Microsoft guest rule. Before it, guests were recognised only by "#EXT#" in the
 * sign-in name and every unlicensed account was filed as a contact, so shared
 * mailboxes and unlicensed staff vanished from the Users tab. The answer is written on
 * the Microsoft account (platform_accounts.is_guest_account); the db test
 * person-type-guest-account.db.test.ts files the person from it.
 */
import { describe, it, expect } from '@jest/globals';
import { isMicrosoftGuest } from '../lib/microsoft-classification.js';

describe('Microsoft guest accounts', () => {
  it('a Guest is a guest', () => {
    expect(isMicrosoftGuest({ userType: 'Guest', userPrincipalName: 'a_x.com#EXT#@t.onmicrosoft.com' })).toBe(true); // vocabulary-allow: Graph field
  });

  it('an invited account is a guest even when Microsoft calls it a Member', () => {
    expect(isMicrosoftGuest({ userType: 'Member', creationType: 'Invitation' })).toBe(true); // vocabulary-allow: Graph field
    expect(isMicrosoftGuest({ userType: 'Member', externalUserState: 'Accepted' })).toBe(true); // vocabulary-allow: Graph field
  });

  it('falls back to #EXT# when Graph did not say', () => {
    expect(isMicrosoftGuest({ userPrincipalName: 'b_y.com#EXT#@t.onmicrosoft.com' })).toBe(true);
  });

  it('an unlicensed member is not a guest', () => {
    expect(isMicrosoftGuest({ userType: 'Member', creationType: null, userPrincipalName: 'info@t.onmicrosoft.com' })).toBe(false); // vocabulary-allow: Graph field
  });

  it('nothing known is not a guest', () => {
    expect(isMicrosoftGuest({})).toBe(false);
  });
});
