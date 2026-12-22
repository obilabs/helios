/**
 * Whether Google Workspace reports an account as a guest. The directory sync
 * writes the answer on the account's platform_accounts row (is_guest_account),
 * and the person is filed from all their accounts (filePersonByPlatformAccounts
 * in lib/person-store.ts).
 *
 * Google's Directory API user resource has `isGuestUser` ("Indicates if the
 * inserted user is a guest") and `guestAccountInfo.primaryGuestEmail`. Built
 * from Google's documentation only: not yet checked against a tenant that has
 * a Workspace guest. A recorded `users.get` of a member account carries
 * `isGuestUser: false`.
 *
 * Read defensively: only the boolean `true` is a guest.
 */

/** The Google user fields this reads. */
export interface GoogleGuestFacts {
  isGuestUser?: unknown;
}

/**
 * True or false when Google's reply says; undefined when the field is absent
 * (a caller asked Google for only some fields), so a partial listing never
 * clears a recorded guest account.
 */
export function googleGuestFact(user: GoogleGuestFacts | null | undefined): boolean | undefined {
  const value = user?.isGuestUser;
  if (value === true) return true;
  if (value === false) return false;
  return undefined;
}

/**
 * For the full directory sync, which asks for every field: an absent field
 * means the account is not a guest.
 */
export function isGoogleGuest(user: GoogleGuestFacts | null | undefined): boolean {
  return googleGuestFact(user) === true;
}
