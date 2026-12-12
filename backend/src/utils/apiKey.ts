import crypto from 'crypto';
import {
  API_SCOPES,
  hasScope,
  isValidScope as isPackageScope,
  type ApiScope as PackageScope,
} from '@obilabs/api-scopes';

/**
 * API Key Utilities
 *
 * Generates and hashes API keys following the format:
 * helios_{env}_{random}
 *
 * Keys are hashed using SHA-256 before storage. Plaintext keys
 * are shown only once on creation and never retrievable.
 */

export interface GeneratedApiKey {
  /** Full plaintext key - SHOW ONCE, never store */
  key: string;
  /** SHA-256 hash for database storage */
  hash: string;
  /** Prefix for UI display (e.g., "helios_prod_a9k3...") */
  prefix: string;
  /** Environment identifier */
  env: string;
}

/**
 * Generate a new API key with cryptographically secure randomness
 *
 * Format: helios_{env}_{random}
 * - env: "prod" in production, "dev" otherwise
 * - random: 32 bytes of crypto-random data, base64url encoded
 *
 * @returns GeneratedApiKey object with key, hash, and prefix
 */
export function generateApiKey(): GeneratedApiKey {
  // Determine environment
  const env = process.env['NODE_ENV'] === 'production' ? 'prod' : 'dev';

  // Generate 32 bytes of cryptographically secure random data
  // base64url encoding: URL-safe, no padding, 43 characters
  const random = crypto.randomBytes(32).toString('base64url');

  // Construct full key: helios_prod_a9k3f8ds7fg2h5j1k4l9m3n8p2q7r5t6w9x2...
  const key = `helios_${env}_${random}`;

  // Hash for storage (never store plaintext)
  const hash = hashApiKey(key);

  // Create prefix for UI display
  const prefix = `${key.substring(0, 20)}...`;

  return {
    key,
    hash,
    prefix,
    env,
  };
}

/**
 * Hash an API key using SHA-256
 *
 * Used for:
 * 1. Storing key hashes in database
 * 2. Looking up keys during authentication
 *
 * @param key - Plaintext API key
 * @returns SHA-256 hash as hex string
 */
export function hashApiKey(key: string): string {
  return crypto
    .createHash('sha256')
    .update(key)
    .digest('hex');
}

/**
 * Validate API key format
 *
 * Checks that key matches expected format: helios_{env}_{random}
 * Note: The random part uses base64url encoding which can include underscores,
 * so we split into exactly 3 parts: first two are separated, rest is the random part.
 *
 * @param key - API key to validate
 * @returns true if valid format, false otherwise
 */
export function validateApiKeyFormat(key: string): boolean {
  // Must start with helios_
  if (!key.startsWith('helios_')) {
    return false;
  }

  // Split into exactly 3 parts: prefix, env, and everything else (random)
  // Using split with limit doesn't work well with multiple underscores,
  // so we extract manually
  const firstUnderscore = key.indexOf('_');
  const secondUnderscore = key.indexOf('_', firstUnderscore + 1);

  if (firstUnderscore === -1 || secondUnderscore === -1) {
    return false;
  }

  const prefix = key.substring(0, firstUnderscore);
  const env = key.substring(firstUnderscore + 1, secondUnderscore);
  const random = key.substring(secondUnderscore + 1);

  // Validate prefix
  if (prefix !== 'helios') {
    return false;
  }

  // Validate environment (prod or dev)
  if (env !== 'prod' && env !== 'dev') {
    return false;
  }

  // Validate random part (base64url is alphanumeric + - and _)
  // Should be 43 characters for 32 bytes
  const base64urlPattern = /^[A-Za-z0-9_-]{43}$/;
  if (!base64urlPattern.test(random)) {
    return false;
  }

  return true;
}

/**
 * Extract environment from API key
 *
 * @param key - API key
 * @returns Environment ('prod' or 'dev') or null if invalid
 */
export function extractEnvironment(key: string): 'prod' | 'dev' | null {
  if (!validateApiKeyFormat(key)) {
    return null;
  }

  const parts = key.split('_');
  return parts[1] as 'prod' | 'dev';
}

/**
 * Create display prefix from full key
 *
 * Shows first ~20 characters + ellipsis for UI
 *
 * @param key - Full API key
 * @returns Display prefix (e.g., "helios_prod_a9k3...")
 */
export function createKeyPrefix(key: string): string {
  return `${key.substring(0, 20)}...`;
}

/**
 * Compare a plaintext API key with a stored hash using timing-safe comparison.
 *
 * @param plaintext - The plaintext API key from request header
 * @param storedHash - The stored SHA-256 hash from database
 * @returns true if the key matches
 */
export function verifyApiKey(plaintext: string, storedHash: string): boolean {
  const hashedInput = hashApiKey(plaintext);
  try {
    return crypto.timingSafeEqual(
      Buffer.from(hashedInput, 'hex'),
      Buffer.from(storedHash, 'hex')
    );
  } catch {
    return false;
  }
}

// API key types
//
// - service:            long-lived automation keys (no actor required)
// - vendor:             long-lived keys for human operators (actor asserted)
// - helios-mtp-pairing: single-use, time-bounded MTP pairing keys.
//   Issuance opens a 15-minute pairing window; the first successful
//   POST /api/v1/mtp/handshake atomically and permanently binds the key
//   (paired_at / paired_from_ip / paired_user_agent). Pairing keys are ONLY
//   valid on the /api/v1/mtp/* surface — never as general API keys.
//   (OpenSpec: mtp-integration, design D1/D2)
export const API_KEY_TYPES = ['service', 'vendor', 'helios-mtp-pairing'] as const;
export type ApiKeyType = (typeof API_KEY_TYPES)[number];

export const MTP_PAIRING_KEY_TYPE: ApiKeyType = 'helios-mtp-pairing';

/** Minutes an unbound MTP pairing key stays claimable after issuance. */
export const MTP_PAIRING_WINDOW_MINUTES = 15;

export function isValidKeyType(type: string): type is ApiKeyType {
  return (API_KEY_TYPES as readonly string[]).includes(type);
}

// API key scopes
//
// The scope names come from the shared @obilabs/api-scopes package, the one
// list Aegis uses too (`resource:action`, `admin:full` is the one wildcard).
// Do not define scope names here. A scope Helios checks that the package does
// not have yet goes in SCOPES_NOT_IN_PACKAGE until the package adds it; the
// test in __tests__/api-scopes-shared.test.ts fails on any other name, and on
// an entry here that the package has since added.
//
// A key's `permissions` may also hold relay match patterns such as
// `admin.directory.users:GET` (see services/relay); those are not scopes.

export { API_SCOPES };

/**
 * Scopes Helios checks that @obilabs/api-scopes 0.2.0 does not define. Each
 * is part of a contract another system already uses (the MTP pairing, the
 * training contract v1), so its name stays as it is until the package has it.
 */
export const SCOPES_NOT_IN_PACKAGE = {
  'mtp:poll': 'Read the MTP directory/security poll aggregate',
  'mtp:offboard': 'Offboard (suspend/transfer/delete) a Workspace user via an MTP action',
  'write:training-completions': 'Report training completions for this organization',
  'read:training': 'Read training requirements and completion status',
} as const;

export type ApiScope = PackageScope | keyof typeof SCOPES_NOT_IN_PACKAGE;

/** True for a scope name Helios knows (the package's, or one listed above). */
export function isValidScope(scope: string): scope is ApiScope {
  return isPackageScope(scope) || scope in SCOPES_NOT_IN_PACKAGE;
}

/**
 * True if a key's permissions grant the required scope, directly or through
 * `admin:full`. The wildcard is resolved by the package's hasScope only.
 */
export function hasPermission(permissions: string[], requiredScope: ApiScope): boolean {
  // hasScope compares strings; the cast lets the listed Helios-only scopes
  // through the same check (and the same wildcard) as the package's own.
  return hasScope(permissions as PackageScope[], requiredScope as PackageScope);
}
