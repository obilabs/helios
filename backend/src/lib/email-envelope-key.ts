import crypto from 'crypto';
import type { EnvelopeKeys } from '@obilabs/email';
import { resolveEncryptionKey } from '../config/encryption-key.js';

/**
 * Key for the email provider settings envelope (email_settings.config_envelope).
 *
 * The envelope format and AES-256-GCM cipher come from @obilabs/email
 * (encryptConfig / decryptConfig), the same helpers Aegis and Web use. Helios
 * keeps its own key variable, EMAIL_ENCRYPTION_KEY, rather than adding a new
 * required secret: a 64-hex-character value is used as the raw 32-byte key,
 * anything else is hashed with SHA-256 to 32 bytes.
 *
 * rotate-encryption-keys.ts uses envelopeKeysFrom() too, so the script and the
 * app always derive the key the same way.
 */
export function envelopeKeysFrom(key: string): EnvelopeKeys {
  const trimmed = key.trim();
  const current = /^[0-9a-f]{64}$/i.test(trimmed)
    ? Buffer.from(trimmed, 'hex')
    : crypto.createHash('sha256').update(trimmed, 'utf8').digest();
  return { current, previous: null };
}

let cached: EnvelopeKeys | null = null;

/** Keys for this process. Fails fast in production when the key is missing or weak. */
export function emailEnvelopeKeys(): EnvelopeKeys {
  if (!cached) cached = envelopeKeysFrom(resolveEncryptionKey('EMAIL_ENCRYPTION_KEY'));
  return cached;
}
