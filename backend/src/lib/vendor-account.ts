/**
 * The outside account a call for a person acts on: the one place a Google
 * Workspace or Microsoft 365 key for a person is made.
 *
 *   person -> their live linked account (platform_accounts) -> its unique id
 *
 * The unique id never changes at the vendor, whatever the account is renamed
 * to, so it is the key every call sends. The ids are branded types: an
 * address, or text from a request, does not compile where one is asked for.
 *
 * Some Google APIs take only an address (acting as the person in Gmail and
 * Calendar, adding a group member, a Vault hold). They get the account's
 * primary address as Google gave it for that id in the same run
 * (`readGoogleAccount`), never the address Helios has on file.
 */
import { db } from '../database/connection.js';
import type { MicrosoftAccountNames } from './microsoft-graph-user.js';
import type { PlatformSource, Queryable } from './person-store.js';

export type GoogleAccountId = string & { readonly __brand: 'GoogleAccountId' };
export type GooglePrimaryAddress = string & { readonly __brand: 'GooglePrimaryAddress' };
export type MicrosoftAccountId = string & { readonly __brand: 'MicrosoftAccountId' };

/** A person's Google Workspace account, as Google answered for its id. */
export interface GoogleAccount {
  readonly id: GoogleAccountId;
  readonly primaryEmail: GooglePrimaryAddress;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `value` as a Google account id (digits), or null when it is not one. */
export function asGoogleAccountId(value: unknown): GoogleAccountId | null {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^\d{1,32}$/.test(text) ? (text as GoogleAccountId) : null;
}

/** `value` as a Microsoft object id (a GUID, lower case), or null when it is not one. */
export function asMicrosoftAccountId(value: unknown): MicrosoftAccountId | null {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return UUID.test(text) ? (text as MicrosoftAccountId) : null;
}

/** Said when a link on record is not the vendor's id for an account: nothing is sent to the vendor. */
export const NOT_AN_ACCOUNT_ID = 'The account Helios has on record for this person is not an account id. Link the account again.';

/** The external id of the person's live account on one platform (one at most: platform_accounts_one_live_per_person). */
export async function linkedId(organizationId: string, personId: string, source: PlatformSource, q: Queryable): Promise<string | null> {
  if (!UUID.test(personId ?? '')) return null;
  const r = await q.query(
    `SELECT external_id FROM platform_accounts
      WHERE organization_id = $1 AND person_id = $2 AND source = $3 AND platform_state <> 'deleted'`,
    [organizationId, personId, source],
  );
  return (r.rows[0]?.external_id as string | undefined) ?? null;
}

/** The id of the person's linked Google Workspace account; null when none is linked. */
export async function googleAccountIdOf(organizationId: string, personId: string, q: Queryable = db): Promise<GoogleAccountId | null> {
  return asGoogleAccountId(await linkedId(organizationId, personId, 'google_workspace', q));
}

/** The id of the person's linked Microsoft 365 account; null when none is linked. */
export async function microsoftAccountIdOf(organizationId: string, personId: string, q: Queryable = db): Promise<MicrosoftAccountId | null> {
  return asMicrosoftAccountId(await linkedId(organizationId, personId, 'microsoft_365', q));
}

/** The user fields `readGoogleAccount` reads (part of Google's basic projection). */
interface GoogleUserFields {
  id?: string | null;
  primaryEmail?: string | null;
  aliases?: string[] | null;
  nonEditableAliases?: string[] | null;
  suspended?: boolean | null;
  name?: { fullName?: string | null } | null;
}

/** What `readGoogleAccount` needs of a Directory client. */
export interface GoogleAccountReader {
  users: { get: (params: { userKey: string; projection?: string }) => Promise<{ data: GoogleUserFields }> };
}

export type GoogleAccountAnswer =
  /** `addresses`: every address the account answers to, the primary one first. */
  | { ok: true; account: GoogleAccount; addresses: string[]; displayName: string | null; suspended: boolean }
  | { ok: false; code: 'account_gone' | 'lookup_failed'; message: string };

/**
 * Asks Google for the account with this id. `account_gone`: Google has no such
 * account. `lookup_failed`: Google did not answer, or answered with another
 * account; the caller changes nothing at Google in either case.
 */
export async function readGoogleAccount(directory: GoogleAccountReader, id: GoogleAccountId): Promise<GoogleAccountAnswer> {
  return readGoogleUser(directory, id, (account) => account.id === id, "this person's account",
    'The Google Workspace account Helios has on record for this person no longer exists in Google, so nothing was done in Google. Run a sync.');
}

/**
 * Asks Google for the account that has this address now, as its primary one
 * or an alias. For a mailbox or a delegate that was named by its address: the
 * account's id is what the caller compares with the people Helios knows.
 */
export async function readGoogleAccountAt(directory: GoogleAccountReader, address: string): Promise<GoogleAccountAnswer> {
  const asked = address.trim().toLowerCase();
  return readGoogleUser(directory, asked, (_account, addresses) => addresses.includes(asked), 'this account',
    'Google Workspace has no account with this address.');
}

async function readGoogleUser(
  directory: GoogleAccountReader, userKey: string, asked: (account: GoogleAccount, addresses: string[]) => boolean,
  what: string, gone: string,
): Promise<GoogleAccountAnswer> {
  const failed = (why: string): GoogleAccountAnswer => ({
    ok: false, code: 'lookup_failed',
    message: `Helios could not read ${what} from Google Workspace, so nothing was done (${why}). Try again.`,
  });
  try {
    const { data } = await directory.users.get({ userKey, projection: 'basic' });
    const id = asGoogleAccountId(data?.id);
    const addresses = distinctAddresses([data?.primaryEmail, ...(data?.aliases ?? []), ...(data?.nonEditableAliases ?? [])]);
    const account = { id: id!, primaryEmail: data?.primaryEmail as GooglePrimaryAddress };
    if (!id || !asked(account, addresses)) return failed('Google answered with a different account');
    if (!data.primaryEmail) return failed('Google gave no primary address');
    return { ok: true, account, addresses, displayName: data.name?.fullName || null, suspended: data.suspended === true };
  } catch (error: any) {
    if (Number(error?.code ?? error?.status ?? error?.response?.status) === 404) {
      return { ok: false, code: 'account_gone', message: gone };
    }
    return failed(error?.message || 'unknown error');
  }
}

/** A Microsoft 365 account as Microsoft answered for its id. */
export interface MicrosoftAccount {
  readonly id: MicrosoftAccountId;
  /** The name the person signs in with (the user principal name). */
  readonly signInName: string;
}

/** What `readMicrosoftAccount` needs of the Graph service: the account with this id, or null when there is none. */
export type MicrosoftAccountReader = (id: MicrosoftAccountId) => Promise<MicrosoftAccountNames | null>;

export type MicrosoftAccountAnswer =
  /** `addresses`: the sign-in name first, then the mail and proxy addresses. */
  | {
    ok: true; account: MicrosoftAccount; addresses: string[]; displayName: string | null; suspended: boolean;
    /** Its main mail address; null without one. */
    email: string | null;
    guest: boolean;
    /** Made in an on-premises Active Directory, where its names are changed. */
    directorySynced: boolean;
    hasFederationId: boolean;
  }
  | { ok: false; code: 'account_gone' | 'lookup_failed'; message: string };

/** Asks Microsoft for the account with this id. The codes are those of `readGoogleAccount`. */
export async function readMicrosoftAccount(read: MicrosoftAccountReader, id: MicrosoftAccountId): Promise<MicrosoftAccountAnswer> {
  const failed = (why: string): MicrosoftAccountAnswer => ({
    ok: false, code: 'lookup_failed',
    message: `Helios could not read this account from Microsoft 365, so nothing was done (${why}). Try again.`,
  });
  try {
    const found = await read(id);
    if (!found) return { ok: false, code: 'account_gone', message: 'Microsoft 365 has no account with this id.' };
    if (asMicrosoftAccountId(found.id) !== id) return failed('Microsoft answered with a different account');
    if (!found.sign_in_name) return failed('Microsoft gave no sign-in name');
    return {
      ok: true,
      account: { id, signInName: found.sign_in_name },
      addresses: distinctAddresses([found.sign_in_name, found.email, ...found.proxy_addresses]),
      displayName: found.display_name || null,
      suspended: found.is_account_enabled === false,
      email: found.email?.trim().toLowerCase() || null,
      guest: found.is_guest_account === true,
      directorySynced: found.is_directory_synced === true,
      hasFederationId: found.has_federation_id === true,
    };
  } catch (error: any) {
    return failed(error?.message || 'unknown error');
  }
}

/** The addresses in lower case, each once, in the order given. */
function distinctAddresses(addresses: Array<string | null | undefined>): string[] {
  return [...new Set(addresses.map((a) => String(a ?? '').trim().toLowerCase()).filter(Boolean))];
}

/** The account Google has just created, under the id it answered and the address it was asked for; null without an id. */
export function createdGoogleAccount(id: unknown, acceptedAddress: string): GoogleAccount | null {
  const account = asGoogleAccountId(id);
  return account && { id: account, primaryEmail: acceptedAddress as GooglePrimaryAddress };
}

/** The account after Google accepted a rename: the same id, at its new primary address. */
export function renamedGoogleAccount(account: GoogleAccount, acceptedAddress: string): GoogleAccount {
  return { id: account.id, primaryEmail: acceptedAddress as GooglePrimaryAddress };
}
