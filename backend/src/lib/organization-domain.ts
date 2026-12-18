/**
 * The organization's domain (`organizations.domain`), as Settings edits it.
 *
 * Google sign-in reads it (lib/google-first-sign-in.ts: the ID token's hosted
 * domain must equal it), and the Google sign-in rule is seeded for it
 * (`helios_ensure_google_provider` in init.sql). The seed only inserts, so a
 * change here also removes the old domain's rule and seeds the new one, in the
 * same transaction as the update: sign-in then matches the current domain only.
 */
import { db } from '../database/connection.js';

/** A lower-case DNS name with at least two labels: the format core's sign-in rules accept. */
const DOMAIN_FORMAT = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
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
  if (domain.length > MAX_DOMAIN_LENGTH || !DOMAIN_FORMAT.test(domain)) {
    return { message: 'Enter a domain name such as example.com.' };
  }
  return { domain };
}

/**
 * Inside the caller's transaction: drop the Google sign-in rule of the old
 * domain and seed the rule for the organization's current domain. Only the
 * rule the seed makes (the organization's Google provider, internal audience)
 * is removed. The new rule is seeded when the organization has the Google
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
