/**
 * Who may sign in to Helios with Google.
 *
 * A Google sign-in is matched to a person by the Google user id (the ID
 * token's `sub`) alone, never by email: the person's Google Workspace account
 * as Helios's directory sync recorded it (platform_accounts, source
 * google_workspace, external_id = sub). It is allowed only when that Google
 * account is
 *   - in this organization,
 *   - a person's own account (not a shared mailbox, service or resource),
 *   - active in Google Workspace (not suspended or deleted), and
 *   - the account of a person who is not deleted in Helios.
 *
 * The person must already have a Helios account, made by an administrator
 * and pinned to Google (a password account stays on password).
 */
import { db } from '../database/connection.js';
import { pinnedProviderKey } from './accounts.js';
import type { GoogleClaims } from './sign-in.js';
import { googleProfileRefused } from './sign-in.js';

export interface GoogleSignInAccount {
  accountId: string;
  email: string;
  name: string;
}

export type GoogleSignInRefusal =
  | 'profile'          // not a verified Workspace account of the email's own domain
  | 'not_in_directory' // no platform account with this Google id in this organization
  | 'not_a_person'     // a shared mailbox, service or resource account
  | 'platform_inactive' // suspended or deleted in Google Workspace
  | 'person_deleted'
  | 'no_account'       // the person has no Helios account
  | 'account_inactive'
  | 'other_method';    // the Helios account signs in another way

/**
 * The Helios account this Google sign-in reaches, or why it is refused.
 */
export async function accountForGoogleSignIn(
  organizationId: string,
  claims: GoogleClaims,
): Promise<{ account: GoogleSignInAccount } | { refused: GoogleSignInRefusal }> {
  if (googleProfileRefused(claims)) return { refused: 'profile' };
  const sub = String(claims.sub);

  return db.inTransaction(async () => {
    const found = await db.query(
      `SELECT pa.person_id, pa.account_purpose, pa.platform_state,
              p.deleted_at, p.email AS person_email, person_display_name(p.*) AS name,
              a.id AS account_id, a.status AS account_status, a.email AS account_email
         FROM platform_accounts pa
         LEFT JOIN people p ON p.id = pa.person_id
         LEFT JOIN accounts a ON a.person_id = pa.person_id
        WHERE pa.organization_id = $1 AND pa.source = 'google_workspace' AND pa.external_id = $2
        FOR UPDATE OF pa`,
      [organizationId, sub],
    );
    const row = found.rows[0];
    if (!row || !row.person_id) return { refused: 'not_in_directory' as const };
    if (row.account_purpose !== 'person') return { refused: 'not_a_person' as const };
    if (row.platform_state !== 'active') return { refused: 'platform_inactive' as const };
    if (row.deleted_at) return { refused: 'person_deleted' as const };

    const accountId: string | null = row.account_id;
    if (!accountId) return { refused: 'no_account' as const };
    if (row.account_status !== 'active') return { refused: 'account_inactive' as const };
    if ((await pinnedProviderKey(accountId)) !== 'google') return { refused: 'other_method' as const };
    const accountEmail: string = row.account_email;

    await db.query(
      `INSERT INTO auth_accounts (account_id, provider_id, provider_account_id)
       VALUES ($1, 'google', $2)
       ON CONFLICT (provider_id, provider_account_id) DO NOTHING`,
      [accountId, sub],
    );
    const link = await db.query(
      `SELECT account_id FROM auth_accounts WHERE provider_id = 'google' AND provider_account_id = $1`,
      [sub],
    );
    if (link.rows[0]?.account_id !== accountId) return { refused: 'other_method' as const };

    return { account: { accountId, email: accountEmail, name: row.name ?? '' } };
  });
}
