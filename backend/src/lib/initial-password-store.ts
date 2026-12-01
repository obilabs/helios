/**
 * The one place a person's initial password is encrypted, stored and read.
 * Used by the initial-passwords routes (Add User, Reveal Initial Password) and
 * by onboarding, so an admin can hand the first sign-in to a new person while
 * Helios cannot send email.
 *
 * Encrypted at rest with INITIAL_PASSWORD_KEY when set, otherwise ENCRYPTION_KEY.
 * sha256 normalises any key length to the 32 bytes AES-256 needs.
 */
import crypto from 'crypto';
import { db } from '../database/connection.js';
import { resolveEncryptionKey } from '../config/encryption-key.js';

const IV_LENGTH = 16;
let cachedKey: Buffer | null = null;

function key(): Buffer {
  if (!cachedKey) {
    cachedKey = crypto
      .createHash('sha256')
      .update(resolveEncryptionKey('INITIAL_PASSWORD_KEY', { fallbackEnv: 'ENCRYPTION_KEY' }))
      .digest();
  }
  return cachedKey;
}

export function encryptInitialPassword(text: string): string {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-cbc', key(), iv);
  const encrypted = Buffer.concat([cipher.update(text), cipher.final()]);
  return iv.toString('hex') + ':' + encrypted.toString('hex');
}

export function decryptInitialPassword(text: string): string {
  const parts = text.split(':');
  const iv = Buffer.from(parts.shift()!, 'hex');
  const encryptedText = Buffer.from(parts.join(':'), 'hex');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key(), iv);
  return Buffer.concat([decipher.update(encryptedText), decipher.final()]).toString();
}

/** Store (or replace) a person's initial password, encrypted. */
export async function storeInitialPassword(
  organizationId: string,
  email: string,
  password: string,
  createdBy: string | null
): Promise<void> {
  await db.query(
    `INSERT INTO user_initial_passwords (organization_id, user_email, encrypted_password, created_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (organization_id, user_email)
     DO UPDATE SET
       encrypted_password = EXCLUDED.encrypted_password,
       created_by = EXCLUDED.created_by,
       created_at = NOW(),
       revealed_at = NULL,
       revealed_by = NULL,
       cleared_at = NULL,
       cleared_by = NULL`,
    [organizationId, email.toLowerCase(), encryptInitialPassword(password), createdBy]
  );
}
