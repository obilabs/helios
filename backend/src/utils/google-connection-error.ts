/**
 * The message shown when testing a Google Workspace connection fails.
 *
 * Known causes get a plain explanation. Anything else keeps Google's own text
 * after a short lead-in, so the admin still sees what went wrong.
 */
export const GOOGLE_CONNECTION_FAILED = 'Failed to connect to Google Workspace';

export function googleConnectionErrorMessage(raw: string | undefined | null): string {
  const text = raw ?? '';
  if (text.includes('invalid_grant')) {
    return 'Domain-wide delegation not properly configured. Please ensure the service account has been granted domain-wide delegation in Google Workspace Admin.';
  }
  if (text.includes('unauthorized_client')) {
    return 'Service account not authorized. Please add the required scopes in Google Workspace Admin > Security > API Controls.';
  }
  if (text.includes('Not Authorized')) {
    return 'Admin email is not a super admin or domain is incorrect.';
  }
  // An unreadable or altered private key: OpenSSL reports DECODER / PEM / asn1.
  if (/DECODER routines|\bPEM\b|asn1|private key|no start line|bad base64/i.test(text)) {
    return 'The service account key could not be read. Upload the JSON key file Google gave you, unchanged.';
  }
  return text ? `${GOOGLE_CONNECTION_FAILED}: ${text}` : GOOGLE_CONNECTION_FAILED;
}
