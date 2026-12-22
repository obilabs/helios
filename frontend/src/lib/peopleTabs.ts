/**
 * The Users screen's tabs and the list filters each one sends. Everyone who
 * is not staff is a contact; a Guest is a contact whose Google Workspace or
 * Microsoft 365 account the vendor reports as a guest (backend: person_type and
 * has_guest_account on GET /organization/users, /details, /count, /export).
 * The three tabs do not overlap: Contacts lists the contacts with no guest account.
 */
export type PeopleTab = 'staff' | 'guests' | 'contacts';

export const PEOPLE_TABS: readonly PeopleTab[] = ['staff', 'guests', 'contacts'];

/** The query parameters that select a tab's people. */
export function peopleTabQuery(tab: PeopleTab): Record<string, string> {
  switch (tab) {
    case 'guests': return { person_type: 'contact', has_guest_account: 'true' };
    case 'contacts': return { person_type: 'contact', has_guest_account: 'false' };
    default: return { person_type: 'staff' };
  }
}

/** The tab a person is listed under. */
export function peopleTabOf(person: { personType?: 'staff' | 'contact'; hasGuestAccount?: boolean }): PeopleTab {
  if (person.personType !== 'contact') return 'staff';
  return person.hasGuestAccount ? 'guests' : 'contacts';
}

/** Which of a person's accounts the vendor reports as a guest, in words ('' when none). */
export function guestAccountLabel(person: { googleWorkspaceIsGuestAccount?: boolean; microsoft365IsGuestAccount?: boolean }): string {
  const where: string[] = [];
  if (person.googleWorkspaceIsGuestAccount) where.push('Google Workspace');
  if (person.microsoft365IsGuestAccount) where.push('Microsoft 365');
  return where.join(', ');
}
