import crypto from 'crypto';
import net from 'net';
import {
  PERMISSIONS,
  hasPermission as coreHasPermission,
  isPermission,
  type HeliosPermission,
} from '@obilabs/core';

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

/**
 * Storage: core `api_keys.key_type` is 'personal' | 'service' | 'vendor' |
 * 'mtp_pairing'. Helios issues service, vendor and MTP pairing keys and keeps
 * its own names in the API ('helios-mtp-pairing'), so the names are mapped at
 * the database boundary only. Helios has never issued personal keys.
 */
export type StoredKeyType = 'service' | 'vendor' | 'mtp_pairing';

export function toStoredKeyType(type: ApiKeyType): StoredKeyType {
  if (type === MTP_PAIRING_KEY_TYPE) return 'mtp_pairing';
  return type === 'vendor' ? 'vendor' : 'service';
}

/**
 * One API key as Helios reads it: core `api_keys` with its
 * helios_api_key_details, under the column names Helios used before core
 * (type, permissions, is_active, ip_whitelist, *_config). Use as a table:
 * `SELECT ... FROM ${API_KEY_ROWS} ak WHERE ...`. Never write through it.
 *
 * - permissions = core scopes followed by the relay match patterns
 * - is_active   = not revoked
 * - ip_whitelist = allowed_ips, a single address shown without its /32 or /128
 */
export const API_KEY_ROWS = `(
  SELECT k.id,
         k.organization_id,
         k.name,
         k.description,
         CASE k.key_type WHEN 'mtp_pairing' THEN '${MTP_PAIRING_KEY_TYPE}' ELSE k.key_type END AS type,
         k.key_type,
         k.key_hash,
         k.key_prefix,
         k.scopes || COALESCE(hd.relay_patterns, '{}'::text[]) AS permissions,
         k.scopes,
         COALESCE(hd.relay_patterns, '{}'::text[]) AS relay_patterns,
         (k.revoked_at IS NULL) AS is_active,
         CASE WHEN k.allowed_ips IS NULL THEN NULL ELSE ARRAY(
           SELECT CASE WHEN masklen(c) = CASE family(c) WHEN 4 THEN 32 ELSE 128 END
                       THEN host(c) ELSE c::text END
             FROM unnest(k.allowed_ips) AS c
         ) END AS ip_whitelist,
         k.rate_limit_per_minute,
         k.expires_at,
         k.last_used_at,
         k.pairing_window_expires_at,
         k.paired_at,
         k.created_at,
         k.created_by,
         k.revoked_at,
         k.revoked_by,
         k.revoked_reason,
         hd.service_config,
         hd.vendor_config,
         hd.rate_limit_config
    FROM api_keys k
    LEFT JOIN helios_api_key_details hd ON hd.api_key_id = k.id
)`;

/**
 * Splits a key's requested permissions into core scopes (permission names)
 * and relay match patterns (kept in helios_api_key_details). Entries that are
 * neither are dropped: callers validate with invalidKeyPermissions first.
 */
export function splitKeyPermissions(permissions: unknown): { scopes: string[]; relayPatterns: string[] } {
  const list = Array.isArray(permissions) ? permissions.filter((p): p is string => typeof p === 'string') : [];
  return {
    scopes: [...new Set(list.filter((p) => isValidScope(p)))],
    relayPatterns: [...new Set(list.filter((p) => isRelayPattern(p)))],
  };
}

/** An IPv4 address written as IPv4-mapped IPv6 (::ffff:1.2.3.4) as plain IPv4. */
function plainIp(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return mapped ? mapped[1] : ip;
}

/**
 * True when `clientIp` is inside one of the allowed addresses or CIDR ranges.
 * An empty or missing list allows every address; an unreadable client
 * address or list entry never matches.
 */
export function ipAllowed(clientIp: string | undefined | null, allowed: readonly string[] | null | undefined): boolean {
  if (!allowed || allowed.length === 0) return true;
  const ip = plainIp(String(clientIp ?? '').trim());
  const family = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
  if (!family) return false;
  const list = new net.BlockList();
  for (const entry of allowed) {
    const [rawAddress, rawPrefix] = String(entry).trim().split('/');
    const address = plainIp(rawAddress);
    const type = net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : null;
    if (!type) continue;
    const max = type === 'ipv4' ? 32 : 128;
    const prefix = rawPrefix === undefined ? max : Number(rawPrefix);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) continue;
    list.addSubnet(address, prefix, type);
  }
  return list.check(ip, family);
}

// API key scopes
//
// A key's scopes are Helios permission names from @obilabs/core
// (`<thing>:<verb>`, `admin:full` is the one wildcard), the same list sessions
// and roles use. Never define a permission name in Helios: a new name is added
// to core. __tests__/permission-names.test.ts fails on any other name.
//
// A key's `permissions` may also hold relay match patterns such as
// `admin.directory.users:GET` (see services/relay); those are not scopes.

/** Helios's permission names and what each allows, from @obilabs/core. */
export const API_SCOPES = PERMISSIONS.helios;

export type ApiScope = HeliosPermission;

/** True for a Helios permission name. */
export function isValidScope(scope: string): scope is ApiScope {
  return isPermission('helios', scope);
}

/**
 * A relay match pattern: a dotted Google API resource (optionally ending in
 * `.*`), a colon, and an upper-case HTTP method or `*`. Permission names are
 * lower-case on both sides, so the two never overlap.
 */
const RELAY_PATTERN = /^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9]+)*(\.\*)?:(GET|POST|PUT|PATCH|DELETE|\*)$/;

export function isRelayPattern(entry: string): boolean {
  return RELAY_PATTERN.test(entry);
}

/**
 * The entries of a key's requested permissions that are neither a Helios
 * permission name nor a relay match pattern. Empty means the list is
 * acceptable. A non-array is reported as a single invalid entry.
 */
export function invalidKeyPermissions(permissions: unknown): string[] {
  if (!Array.isArray(permissions)) return [String(permissions)];
  return permissions
    .filter((p) => typeof p !== 'string' || !(isValidScope(p) || isRelayPattern(p)))
    .map((p) => String(p));
}

/**
 * The names a stored key holds that Helios no longer has (for example a name
 * from before the move to @obilabs/core). A key holding any of them is
 * refused at authentication and must be re-issued. Nothing stored counts as
 * an empty list; a stored value that is not a list is reported as outdated.
 */
export function outdatedKeyPermissions(stored: unknown): string[] {
  if (stored === null || stored === undefined) return [];
  return invalidKeyPermissions(stored);
}

/**
 * The same for an MTP pairing, whose scopes are permission names only
 * (relay patterns have no meaning on a pairing).
 */
export function outdatedPairingScopes(stored: unknown): string[] {
  if (stored === null || stored === undefined) return [];
  if (!Array.isArray(stored)) return [String(stored)];
  return stored.filter((p) => typeof p !== 'string' || !isValidScope(p)).map((p) => String(p));
}

/**
 * What a stored key may use: its scopes that are Helios permission names and
 * its relay match patterns, and nothing else. A stored scope that is not a
 * permission name (a name from before the move to @obilabs/core) is left out,
 * so it can never match a route's permission; the key holding one is also
 * refused at sign-in (outdatedKeyPermissions). No old name is mapped to a new
 * one: such a key is re-created.
 */
export function grantedKeyPermissions(scopes: unknown, relayPatterns: unknown): string[] {
  const names = Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === 'string' && isValidScope(s)) : [];
  const patterns = Array.isArray(relayPatterns)
    ? relayPatterns.filter((p): p is string => typeof p === 'string' && isRelayPattern(p))
    : [];
  return [...names, ...patterns];
}

/** What a stored MTP pairing may use: its scopes that are Helios permission names. */
export function grantedPairingScopes(scopes: unknown): string[] {
  return Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === 'string' && isValidScope(s)) : [];
}

/**
 * True if a key's permissions grant the required scope, directly or through
 * `admin:full`. The wildcard is resolved by core's hasPermission only.
 */
export function hasPermission(permissions: readonly string[], requiredScope: ApiScope): boolean {
  return coreHasPermission(permissions, requiredScope);
}
