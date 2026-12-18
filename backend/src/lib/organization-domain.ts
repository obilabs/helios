/**
 * The organization's domain (`organizations.domain`), as Settings edits it.
 *
 * Google sign-in reads it (lib/google-first-sign-in.ts: the ID token's hosted
 * domain must equal it), and the Google sign-in rule is seeded for it
 * (`helios_ensure_google_provider` in init.sql). The seed only inserts, so a
 * change here also removes the old domain's rule and seeds the new one, in the
 * same transaction as the update: sign-in then matches the current domain only.
 */
import { PERSONAL_EMAIL_DOMAINS } from '@obilabs/core';
import { db } from '../database/connection.js';

/**
 * A lower-case DNS name with at least two labels, within the format core's
 * sign-in rules accept (a label, the last one included, never ends in a hyphen).
 */
const DOMAIN_FORMAT = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_DOMAIN_LENGTH = 253;

export type DomainCheck = { domain: string; message?: undefined } | { message: string; domain?: undefined };

/**
 * Trim and lower-case a domain typed in Settings, or say why it is not one:
 * an address, a link (scheme or path) and anything else that is not a plain
 * domain name are refused.
 */
export function checkOrganizationDomain(value: unknown): DomainCheck {
  if (typeof value !== 'string') return { message: 'The domain must be text, for example example.com.' };
  const domain = value.trim().toLowerCase();
  if (!domain) return { message: 'Enter the organization\'s domain, for example example.com.' };
  if (domain.includes('@')) return { message: 'Enter the domain only, without a name and @ (example.com, not name@example.com).' };
  if (domain.includes('/') || domain.includes(':')) {
    return { message: 'Enter the domain only, without http:// or a path (example.com).' };
  }
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(domain)) {
    return { message: 'Enter a name with accents or non-Latin letters in its xn-- form (for example xn--bcher-kva.example), as your DNS provider shows it.' };
  }
  if (domain.length > MAX_DOMAIN_LENGTH || !DOMAIN_FORMAT.test(domain)) {
    return { message: 'Enter a domain name such as example.com.' };
  }
  if ((PERSONAL_EMAIL_DOMAINS as readonly string[]).includes(domain)) {
    return { message: `${domain} is a personal email service, not an organization's domain. Enter your organization's own domain (example.com).` };
  }
  return { domain };
}

/**
 * Inside the caller's transaction: drop the Google sign-in rule of the old
 * domain and seed the rule for the organization's current domain. Only the
 * rule the seed makes is removed: the organization's Google provider,
 * internal audience, and no administrator as `updated_by` (core requires one
 * on every rule an administrator makes or edits, and the seed leaves it empty). The new rule is seeded when the organization has the Google
 * provider (Sign in with Google was set up); otherwise the start-up seed adds
 * it once Sign in with Google is turned on.
 */
export async function replaceGoogleDomainRule(organizationId: string, oldDomain: string | null): Promise<void> {
  if (oldDomain) {
    await db.query(
      `DELETE FROM sign_in_domains d
        USING sign_in_providers p
        WHERE d.organization_id = $1
          AND d.domain = lower($2)
          AND d.audience = 'internal'
          AND d.updated_by IS NULL
          AND p.id = d.provider_id
          AND p.organization_id = $1
          AND p.provider_key = 'google'`,
      [organizationId, oldDomain],
    );
  }
  const google = await db.query(
    `SELECT 1 FROM sign_in_providers WHERE organization_id = $1 AND provider_key = 'google'`,
    [organizationId],
  );
  if (google.rows.length) {
    await db.query('SELECT helios_ensure_google_provider($1)', [organizationId]);
  }
}

/**
 * Inside the caller's transaction: how many owners and administrators could
 * still sign in if the organization's domain were `domain`. An account counts
 * when it is active, its person is not deleted, and either
 *   - it signs in with a password (or a passkey), and has one, or
 *   - it signs in with Google, and the person's Google Workspace account
 *     (active, a person's own) has an address on `domain`: Google sign-in
 *     admits only the organization's domain (lib/google-first-sign-in.ts), or
 *   - it signs in another way, which the domain does not decide.
 */
export async function administratorsAbleToSignIn(organizationId: string, domain: string): Promise<number> {
  const r = await db.query(
    `SELECT count(*)::int AS able
       FROM accounts a
       JOIN people pe ON pe.id = a.person_id AND pe.deleted_at IS NULL
       JOIN sign_in_providers sp ON sp.id = a.sign_in_provider_id
      WHERE a.organization_id = $1
        AND a.status = 'active'
        AND core_account_holds_admin(a.id) -- owner, admin, or a role with admin:full
        AND CASE
              WHEN sp.kind = 'password' THEN
                EXISTS (SELECT 1 FROM auth_accounts c
                         WHERE c.account_id = a.id AND c.provider_id = 'credential' AND c.password IS NOT NULL)
                OR EXISTS (SELECT 1 FROM passkeys k WHERE k.account_id = a.id)
              WHEN sp.provider_key = 'google' THEN
                EXISTS (SELECT 1 FROM platform_accounts pa
                         WHERE pa.organization_id = $1 AND pa.person_id = a.person_id
                           AND pa.source = 'google_workspace' AND pa.account_purpose = 'person'
                           AND pa.platform_state = 'active'
                           AND lower(split_part(pa.email, '@', 2)) = lower($2))
              ELSE true
            END`,
    [organizationId, domain],
  );
  return Number(r.rows[0]?.able ?? 0);
}

/** Why a domain change is refused when nobody who runs Helios could sign in afterwards. */
export const LOCKOUT_REFUSAL =
  'Not changed: no owner or administrator could sign in with this domain. Owners and administrators who sign in '
  + 'with Google can do so only with an address on the organization\'s domain. Check the domain is right, or give '
  + 'an owner or administrator a password first, then try again.';
