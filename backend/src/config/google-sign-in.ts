/**
 * Sign in with Google (D-084). On when the install has an OAuth client for it:
 * GOOGLE_SIGNIN_CLIENT_ID and GOOGLE_SIGNIN_CLIENT_SECRET, from a "Web
 * application" OAuth client in the organisation's own Google Cloud project,
 * with this redirect URI registered:
 *
 *   <the address people use for Helios>/api/auth/callback/google
 *
 * Off (no Google button, no Google sign-in route) when either is missing.
 */
type Env = Record<string, string | undefined>;

export interface GoogleSignInConfig {
  clientId: string;
  clientSecret: string;
}

export function googleSignInConfig(env: Env = process.env): GoogleSignInConfig | null {
  const clientId = (env['GOOGLE_SIGNIN_CLIENT_ID'] || '').trim();
  const clientSecret = (env['GOOGLE_SIGNIN_CLIENT_SECRET'] || '').trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/** The redirect URI to register in Google, from the address Helios is reached on. */
export function googleSignInRedirectUri(base: string | undefined): string | null {
  if (!base) return null;
  return `${base.replace(/\/+$/, '')}/api/auth/callback/google`;
}
