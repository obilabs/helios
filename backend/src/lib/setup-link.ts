/**
 * Password setup links: the parts shared by the service that issues and checks
 * them (services/password-setup.service.ts) and the routes that cancel them.
 *
 * Helios keeps only the SHA-256 of a link's token (password_setup_tokens.
 * token_hash, migration 126). The token itself exists only in the link that
 * was sent, so reading the table does not give anyone a working link.
 */
import { createHash } from 'crypto';
import { db } from '../database/connection.js';

/** SHA-256 of the token, lower-case hex: what is stored and looked up. */
export function hashSetupToken(token: string): string {
  return createHash('sha256').update(String(token), 'utf8').digest('hex');
}

/**
 * The link for a token. The token is in the fragment, which a browser never
 * sends to a server, so it is not written to a web server or proxy log. The
 * setup page reads it there and sends it in the body of its requests.
 */
export function setupLinkFor(baseUrl: string, token: string): string {
  return `${baseUrl}/setup-password#token=${token}`;
}

/**
 * Cancel the links a person has not used: when they are deleted, and when a
 * new link has been sent to them (keepTokenHash names the new one). A used
 * link stays as the record of when the password was chosen.
 */
export async function cancelUnusedSetupLinks(userId: string, keepTokenHash?: string): Promise<number> {
  const r = await db.query(
    `DELETE FROM password_setup_tokens
      WHERE account_id = $1 AND used IS NOT TRUE
        AND ($2::text IS NULL OR token_hash IS DISTINCT FROM $2)`,
    [userId, keepTokenHash ?? null],
  );
  return r.rowCount ?? 0;
}
