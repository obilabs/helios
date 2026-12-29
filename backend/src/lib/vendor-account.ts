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

/** The external id of the person's live account on one platform (one at most: platform_accounts_one_live_per_person). */
async function linkedId(organizationId: string, personId: string, source: PlatformSource, q: Queryable): Promise<string | null> {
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

/** What `readGoogleAccount` needs of a Directory client. */
export interface GoogleAccountReader {
  users: {
    get: (params: { userKey: string; projection?: string }) => Promise<{ data: { id?: string | null; primaryEmail?: string | null } }>;
  };
}

export type GoogleAccountAnswer =
  | { ok: true; account: GoogleAccount }
  | { ok: false; code: 'account_gone' | 'lookup_failed'; message: string };

/**
 * Asks Google for the account with this id. `account_gone`: Google has no such
 * account. `lookup_failed`: Google did not answer, or answered with another
 * account; the caller changes nothing at Google in either case.
 */
export async function readGoogleAccount(directory: GoogleAccountReader, id: GoogleAccountId): Promise<GoogleAccountAnswer> {
  const failed = (why: string): GoogleAccountAnswer => ({
    ok: false, code: 'lookup_failed',
    message: `Helios could not read this person's account from Google Workspace, so nothing was done (${why}). Try again.`,
  });
  try {
    const { data } = await directory.users.get({ userKey: id, projection: 'basic' });
    if (data?.id !== id) return failed('Google answered with a different account');
    if (!data.primaryEmail) return failed('Google gave no primary address');
    return { ok: true, account: { id, primaryEmail: data.primaryEmail as GooglePrimaryAddress } };
  } catch (error: any) {
    if (Number(error?.code ?? error?.status ?? error?.response?.status) === 404) {
      return {
        ok: false, code: 'account_gone',
        message: 'The Google Workspace account Helios has on record for this person no longer exists in Google, so nothing was done in Google. Run a sync.',
      };
    }
    return failed(error?.message || 'unknown error');
  }
}

/** The account after Google accepted a rename: the same id, at its new primary address. */
export function renamedGoogleAccount(account: GoogleAccount, acceptedAddress: string): GoogleAccount {
  return { id: account.id, primaryEmail: acceptedAddress as GooglePrimaryAddress };
}
