/**
 * Which row-menu actions apply to a person on the Users page.
 */

/**
 * Offboarding is a run of steps in Google (transfer files, cancel events,
 * remove from groups, suspend), and its wizard lists people who have a Google
 * account. The menu offered it for people who exist only in Helios, and the
 * wizard then opened with nobody selected. Those people are suspended or
 * deleted from the same menu. Only staff are offboarded: a contact (a guest
 * among them) is not.
 */
export function canOffboard(user: { status?: string; googleWorkspaceId?: string | null; personType?: 'staff' | 'contact' }): boolean {
  return user.personType === 'staff' && user.status === 'active' && Boolean(user.googleWorkspaceId);
}
