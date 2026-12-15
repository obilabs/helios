/**
 * Sign-in rules on @obilabs/core (core README section 6).
 *
 * Better Auth checks credentials and issues sessions; core holds the rest:
 * each account's pinned sign-in method (accounts.sign_in_provider_id) and the
 * session columns that make a session a device. This module is the one place
 * Helios talks to those.
 */
import { db } from '../database/connection.js';
import type { Queryable } from './person-store.js';

/** The product a Helios session belongs to (auth_sessions.product). */
export const PRODUCT = 'helios';

/** Every refused sign-in that is not a wrong password reads the same. */
export const SIGN_IN_REFUSED =
  'Sign-in was refused. Use the way you normally sign in, or ask your administrator.';

/**
 * The sign-in method of a session Better Auth is about to create, from the
 * auth path that creates it. Null for a path that does not sign anyone in:
 * the session is then refused (fails closed).
 *
 *   /sign-in/email, /change-password, /two-factor/*  -> credential
 *   /passkey/verify-authentication                   -> passkey
 *   /callback/:id                                    -> the provider (google)
 */
export function signInMethodFor(path: string | null | undefined, params?: { id?: string } | null): string | null {
  if (!path) return null;
  if (path === '/sign-in/email' || path === '/change-password') return 'credential';
  if (path.startsWith('/two-factor/')) return 'credential';
  if (path === '/passkey/verify-authentication') return 'passkey';
  if (path.startsWith('/callback/')) {
    const id = params?.id ?? path.slice('/callback/'.length);
    return id && !id.startsWith(':') ? id : null;
  }
  return null;
}

/** Why core refuses this sign-in, or null when it may go ahead (core_sign_in_refusal). */
export async function signInRefusal(accountId: string, method: string, q: Queryable = db): Promise<string | null> {
  const r = await q.query('SELECT core_sign_in_refusal($1::uuid, $2) AS refusal', [accountId, method]);
  return r.rows[0]?.refusal ?? null;
}

/** "Firefox on Windows", "Safari on iPhone"; null when the agent says nothing useful. */
export function deviceLabel(userAgent: string | null | undefined): string | null {
  const ua = (userAgent ?? '').trim();
  if (!ua) return null;
  const os =
    /iPhone/.test(ua) ? 'iPhone'
      : /iPad/.test(ua) ? 'iPad'
        : /Android/.test(ua) ? 'Android'
          : /Windows/.test(ua) ? 'Windows'
            : /Mac OS X|Macintosh/.test(ua) ? 'Mac'
              : /CrOS/.test(ua) ? 'ChromeOS'
                : /Linux/.test(ua) ? 'Linux'
                  : null;
  const browser =
    /Edg\//.test(ua) ? 'Edge'
      : /OPR\/|Opera/.test(ua) ? 'Opera'
        : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
          : /Chrome\/|CriOS/.test(ua) ? 'Chrome'
            : /Safari\//.test(ua) ? 'Safari'
              : null;
  if (browser && os) return `${browser} on ${os}`;
  return (browser ?? os ?? ua).slice(0, 60);
}

/** The country a proxy in front of Helios says the request came from; Helios looks nothing up. */
export function roughLocation(headers: Headers | null | undefined): string | null {
  if (!headers) return null;
  const code = (headers.get('cf-ipcountry') || headers.get('x-country-code') || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) && code !== 'XX' ? code : null;
}

/**
 * Google as a core sign-in provider, when Sign in with Google is on: the
 * `social_google` provider row (key 'google'), and for each organization
 * domain an internal rule that pins NEW accounts of that domain to Google
 * with member as the default role. A domain that has a rule keeps it; a
 * personal-email domain never gets one. Accounts that exist keep their pin
 * (a password account, the setup owner's included, stays on password).
 * Running it again changes nothing.
 */
export async function ensureGoogleProvider(organizationId: string): Promise<void> {
  await db.inTransaction(() => writeGoogleProvider(organizationId, db));
}

async function writeGoogleProvider(organizationId: string, q: Queryable): Promise<void> {
  // core_seed: core's own writes, without an administrator as updated_by.
  await q.query(`SELECT set_config('obilabs.core_seed', 'on', true)`);
  try {
    await q.query(
      `INSERT INTO sign_in_providers (organization_id, kind, name)
       VALUES ($1, 'social_google', 'Google')
       ON CONFLICT (organization_id, provider_key) DO NOTHING`,
      [organizationId],
    );
    await q.query(
      `INSERT INTO sign_in_domains (organization_id, domain, audience, provider_id, default_role_id)
       SELECT DISTINCT $1::uuid, d.domain, 'internal', p.id, core_member_role($1)
         FROM (SELECT lower(domain) AS domain FROM organizations WHERE id = $1 AND domain IS NOT NULL
               UNION
               SELECT lower(domain) FROM organization_domains WHERE organization_id = $1) d
         JOIN sign_in_providers p ON p.organization_id = $1 AND p.provider_key = 'google'
        WHERE core_member_role($1) IS NOT NULL
          AND NOT core_is_personal_email_domain(d.domain)
          AND d.domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z][a-z0-9-]{0,62}$'
       ON CONFLICT (organization_id, domain) DO NOTHING`,
      [organizationId],
    );
  } finally {
    await q.query(`SELECT set_config('obilabs.core_seed', 'off', true)`);
  }
}

/** What Google's ID token says about the person (the claims Helios reads). */
export interface GoogleClaims {
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  hd?: unknown;
  name?: unknown;
  picture?: unknown;
}

/**
 * Whether a Google sign-in is refused before anything else is looked at:
 * Google Workspace accounts only, of the email's own domain (the ID token's
 * hosted domain `hd` equals the email's domain), with a verified email.
 */
export function googleProfileRefused(claims: GoogleClaims): boolean {
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  const domain = email.split('@')[1] ?? '';
  const hd = typeof claims.hd === 'string' ? claims.hd.trim().toLowerCase() : '';
  if (!email || !domain || !hd || hd !== domain || claims.email_verified !== true) return true;
  if (domain === 'gmail.com' || domain === 'googlemail.com') return true;
  return typeof claims.sub !== 'string' || !claims.sub;
}

/** The claims of a Google ID token (already verified by the code exchange with Google). */
export function idTokenClaims(idToken: string): GoogleClaims {
  const payload = idToken.split('.')[1] ?? '';
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as GoogleClaims;
  } catch {
    return {};
  }
}
