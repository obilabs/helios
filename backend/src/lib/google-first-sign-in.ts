/**
 * Who may sign in to Helios with Google, and the account made at a person's
 * first Google sign-in.
 *
 * A Google sign-in is matched to a person by the Google user id (the ID
 * token's `sub`) alone, never by email: the person's Google Workspace account
 * as Helios's directory sync recorded it (platform_accounts, source
 * google_workspace, external_id = sub). It is allowed only when that Google
 * account is
 *   - in this organization, and the ID token's hosted domain is one of the
 *     organization's domains,
 *   - a person's own account (not a shared mailbox, service or resource),
 *   - active in Google Workspace (not suspended or deleted), and
 *   - the account of a person who is not deleted in Helios.
 *
 * The first time, the person's Helios account is made here, pinned to
 * Google, with the member role and nothing else; an administrator grants any
 * other role. A person who already has an account signs in to it only when
 * it is pinned to Google (a password account stays on password); an invited
 * account pinned to Google is activated by its first Google sign-in.
 */
import { db } from '../database/connection.js';
import { activateAccount, createAccount, pinnedProviderKey } from './accounts.js';
import type { GoogleClaims } from './sign-in.js';
import { googleProfileRefused } from './sign-in.js';
import { logger } from '../utils/logger.js';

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
  | 'account_inactive'
  | 'other_method';    // the Helios account signs in another way

/**
 * The Helios account this Google sign-in reaches, made if this is the
 * person's first Google sign-in; or why it is refused.
 */
export async function accountForGoogleSignIn(
  organizationId: string,
  claims: GoogleClaims,
): Promise<{ account: GoogleSignInAccount } | { refused: GoogleSignInRefusal }> {
  if (googleProfileRefused(claims)) return { refused: 'profile' };
  const sub = String(claims.sub);
  const email = String(claims.email).trim().toLowerCase();

  const hostedDomain = String(claims.hd).trim().toLowerCase();

  return db.inTransaction(async () => {
    // The ID token's hosted domain is one of this organization's domains.
    const ours = await db.query(
      `SELECT 1 FROM organizations WHERE id = $1 AND lower(domain) = $2
       UNION ALL
       SELECT 1 FROM organization_domains WHERE organization_id = $1 AND lower(domain) = $2
       LIMIT 1`,
      [organizationId, hostedDomain],
    );
    if (!ours.rows.length) return { refused: 'profile' as const };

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

    let accountId: string = row.account_id;
    let accountEmail: string = row.account_email;
    if (accountId) {
      if (row.account_status !== 'active' && row.account_status !== 'invited') return { refused: 'account_inactive' as const };
      if ((await pinnedProviderKey(accountId)) !== 'google') return { refused: 'other_method' as const };
      // An administrator made this Google account's Helios account and it has
      // not been used yet: Google is its invitation, so the first Google
      // sign-in activates it.
      if (row.account_status === 'invited') await activateAccount(accountId);
    } else {
      accountEmail = email;
      accountId = await createAccount({
        personId: row.person_id,
        organizationId,
        email,
        status: 'active',
        emailVerified: true,
      });
      // Core pins a new account to its email domain's method: Google only
      // when the domain has a Google rule (lib/sign-in.ts ensureGoogleProvider).
      if ((await pinnedProviderKey(accountId)) !== 'google') {
        throw new GoogleFirstSignInRollback();
      }
      logger.info('Helios account made at first Google sign-in', { accountId });
    }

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
  }).catch((error) => {
    if (error instanceof GoogleFirstSignInRollback) return { refused: 'other_method' as const };
    throw error;
  });
}

/** Thrown to undo an account that core did not pin to Google. */
class GoogleFirstSignInRollback extends Error {}
