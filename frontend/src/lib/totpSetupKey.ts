/**
 * The setup key inside an authenticator app's otpauth:// address, for typing
 * into an app on the same device instead of scanning the QR code.
 */

/** The secret from an otpauth:// address, or null when there is none. */
export function totpSecretFromUri(uri: string | null | undefined): string | null {
  if (!uri) return null;
  try {
    const url = new URL(uri);
    if (url.protocol !== 'otpauth:') return null;
    const secret = url.searchParams.get('secret')?.replace(/\s+/g, '').toUpperCase();
    return secret && /^[A-Z2-7]+=*$/.test(secret) ? secret.replace(/=+$/, '') : null;
  } catch {
    return null;
  }
}

/** The key in groups of four, as authenticator apps print it. */
export function groupSetupKey(secret: string): string {
  return secret.match(/.{1,4}/g)?.join(' ') ?? secret;
}
