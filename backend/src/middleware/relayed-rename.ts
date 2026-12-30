/**
 * A relayed call that changes the address of a person's Google Workspace or
 * Microsoft 365 account is not passed on: the address changes through the
 * person (PUT /organization/users/{person_id}/email), which changes their
 * other account and everything Helios keeps with it. An account that is
 * nobody's in Helios passes, and so does a call that repeats the address the
 * account has.
 */
import { db } from '../database/connection.js';
import { directResourceKey } from './proxy-paths.js';

/** The body fields that name an account, in lower case (Microsoft reads them in any case). */
const NAME_FIELDS = {
  google: ['primaryemail'],
  microsoft: ['userprincipalname', 'mail'],
} as const;

export const RELAYED_RENAME = 'This account belongs to a person in Helios. Change their email address on the person instead '
  + '(PUT /organization/users/{person_id}/email): it changes the account and everything that uses the address.';

/** Why this call is not passed on, or null. */
export async function refusedRename(
  provider: 'google' | 'microsoft', organizationId: string | undefined, method: string, path: string, body: unknown,
): Promise<string | null> {
  if (!['PUT', 'PATCH'].includes(method.toUpperCase()) || !body || typeof body !== 'object') return null;
  const key = directResourceKey(path, 'users');
  if (!key || !organizationId) return null;
  const fields: readonly string[] = NAME_FIELDS[provider];
  const names = Object.entries(body).filter(([name]) => fields.includes(name.toLowerCase())).map(([, value]) => String(value ?? '').trim().toLowerCase());
  if (names.length === 0) return null;
  const found = await db.query(
    `SELECT lower(pa.email) AS email, lower(m.email) AS mail FROM platform_accounts pa
       LEFT JOIN ms_synced_users m ON pa.source = 'microsoft_365' AND m.organization_id = pa.organization_id AND m.ms_id = pa.external_id
       LEFT JOIN gw_synced_users g ON pa.source = 'google_workspace' AND g.organization_id = pa.organization_id AND g.google_id = pa.external_id
      WHERE pa.organization_id = $1 AND pa.source = $2 AND pa.person_id IS NOT NULL AND pa.platform_state <> 'deleted'
        AND lower($3) IN (lower(pa.external_id), lower(pa.email), lower(m.upn), lower(m.email), lower(g.email))`,
    [organizationId, provider === 'google' ? 'google_workspace' : 'microsoft_365', key],
  );
  const account = found.rows[0] as { email: string | null; mail: string | null } | undefined;
  if (!account) return null;
  return names.every((name) => name === account.email || name === account.mail) ? null : RELAYED_RENAME;
}
