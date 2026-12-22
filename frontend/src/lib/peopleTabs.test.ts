import { describe, expect, it } from 'vitest';
import { guestAccountLabel, PEOPLE_TABS, peopleTabOf, peopleTabQuery } from './peopleTabs';

describe('Users tabs', () => {
  it('each tab sends person_type, and Guests / Contacts split the contacts on has_guest_account', () => {
    expect(peopleTabQuery('staff')).toEqual({ person_type: 'staff' });
    expect(peopleTabQuery('guests')).toEqual({ person_type: 'contact', has_guest_account: 'true' });
    expect(peopleTabQuery('contacts')).toEqual({ person_type: 'contact', has_guest_account: 'false' });
    // No tab sends a retired name or value.
    for (const tab of PEOPLE_TABS) {
      const sent = new URLSearchParams(peopleTabQuery(tab)).toString();
      expect(sent).not.toMatch(/userType|guestOnly|=guest\b|=local\b/); // vocabulary-allow: the retired names, checked absent
    }
  });

  it('a person is listed under exactly one tab', () => {
    expect(peopleTabOf({ personType: 'staff' })).toBe('staff');
    // Staff with a guest account elsewhere stay staff.
    expect(peopleTabOf({ personType: 'staff', hasGuestAccount: true })).toBe('staff');
    expect(peopleTabOf({ personType: 'contact', hasGuestAccount: true })).toBe('guests');
    expect(peopleTabOf({ personType: 'contact', hasGuestAccount: false })).toBe('contacts');
    expect(peopleTabOf({ personType: 'contact' })).toBe('contacts');
  });

  it('says which vendor reports the guest account, and nothing when none does', () => {
    expect(guestAccountLabel({ microsoft365IsGuestAccount: true })).toBe('Microsoft 365');
    expect(guestAccountLabel({ googleWorkspaceIsGuestAccount: true })).toBe('Google Workspace');
    expect(guestAccountLabel({ googleWorkspaceIsGuestAccount: true, microsoft365IsGuestAccount: true })).toBe('Google Workspace, Microsoft 365');
    expect(guestAccountLabel({})).toBe('');
  });
});
