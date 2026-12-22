/**
 * Whether Microsoft 365 reports an account as a guest. The single rule; the Microsoft
 * reconcile into the directory writes the answer on the account's platform_accounts
 * row (is_guest_account), and the person is filed from all their accounts
 * (filePersonByPlatformAccounts in lib/person-store.ts).
 *
 * Before (proven on the obilabs.dev trial, 2026-09-11): guests were recognised only by
 * "#EXT#" in the sign-in name, and every unlicensed account was filed as a contact.
 * Graph states the answer directly, and a contact in Helios means someone outside the
 * organization with no account at all (an address-book entry), so an unlicensed member
 * account is not one.
 *
 *   guest      Graph's member type is Guest, or created by invitation, or has an
 *              external-user state, or (fallback) #EXT# in the sign-in name
 *   not guest  every other account. What it is FOR (person, shared mailbox, room) is
 *              the account purpose, read from the mailbox where permitted.
 */

export interface MicrosoftAccountFacts {
  userType?: string | null; // vocabulary-allow: Microsoft Graph's field (Member or Guest)
  creationType?: string | null;
  externalUserState?: string | null;
  userPrincipalName?: string | null;
}

export function isMicrosoftGuest(u: MicrosoftAccountFacts): boolean {
  if (u.userType === 'Guest') return true; // vocabulary-allow: Microsoft Graph's field
  if (u.creationType === 'Invitation') return true;
  if (u.externalUserState) return true;
  return String(u.userPrincipalName || '').includes('#EXT#');
}
