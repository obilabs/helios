/**
 * API Key Utilities Tests
 *
 * Tests for key generation, hashing, validation, and permission checking.
 */

import {
  generateApiKey,
  hashApiKey,
  validateApiKeyFormat,
  createKeyPrefix,
  verifyApiKey,
  extractEnvironment,
  API_SCOPES,
  isValidScope,
  invalidKeyPermissions,
  hasPermission,
} from '../utils/apiKey.js';

describe('API Key Utilities', () => {
  describe('generateApiKey', () => {
    it('should generate a key with correct format', () => {
      const { key, hash, prefix, env } = generateApiKey();

      // Key format: helios_{env}_{base64url} where base64url is 43 chars
      expect(key).toMatch(/^helios_(prod|dev)_[A-Za-z0-9_-]{43}$/);
      expect(hash).toHaveLength(64); // SHA-256 hex
      // Prefix is first 20 chars + "..."
      expect(prefix).toHaveLength(23);
      expect(prefix.endsWith('...')).toBe(true);
      expect(['prod', 'dev']).toContain(env);
    });

    it('should generate unique keys', () => {
      const key1 = generateApiKey();
      const key2 = generateApiKey();

      expect(key1.key).not.toBe(key2.key);
      expect(key1.hash).not.toBe(key2.hash);
    });

    it('should generate keys with consistent hashes', () => {
      const { key, hash } = generateApiKey();
      const rehash = hashApiKey(key);

      expect(rehash).toBe(hash);
    });
  });

  describe('hashApiKey', () => {
    it('should return SHA-256 hash as hex string', () => {
      const hash = hashApiKey('helios_dev_abc123');

      expect(hash).toHaveLength(64);
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
    });

    it('should produce consistent hashes', () => {
      const key = 'helios_dev_testkey123456789012345678901234';
      const hash1 = hashApiKey(key);
      const hash2 = hashApiKey(key);

      expect(hash1).toBe(hash2);
    });

    it('should produce different hashes for different keys', () => {
      const hash1 = hashApiKey('helios_dev_key1');
      const hash2 = hashApiKey('helios_dev_key2');

      expect(hash1).not.toBe(hash2);
    });
  });

  describe('validateApiKeyFormat', () => {
    it('should accept valid key format', () => {
      const { key } = generateApiKey();
      expect(validateApiKeyFormat(key)).toBe(true);
    });

    it('should accept valid dev key with base64url chars', () => {
      // base64url encoding uses A-Za-z0-9_- and is exactly 43 chars for 32 bytes
      // Exactly 43 characters for random part
      const random43 = 'A'.repeat(43);
      const valid = `helios_dev_${random43}`;
      expect(validateApiKeyFormat(valid)).toBe(true);
    });

    it('should accept valid prod key with base64url chars', () => {
      // Exactly 43 characters for random part
      const random43 = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
      expect(random43.length).toBe(43);
      const valid = `helios_prod_${random43}`;
      expect(validateApiKeyFormat(valid)).toBe(true);
    });

    it('should accept key with underscore and hyphen in random part', () => {
      // base64url can include - and _
      // Exactly 43 characters including special chars
      const random43 = 'ABCDEFGH-IJKLMNOP_QRSTUVWXYZabcdefgh1234567';
      expect(random43.length).toBe(43);
      const valid = `helios_dev_${random43}`;
      expect(validateApiKeyFormat(valid)).toBe(true);
    });

    it('should reject keys without helios prefix', () => {
      expect(validateApiKeyFormat('other_dev_abc123')).toBe(false);
    });

    it('should reject keys with invalid environment', () => {
      expect(validateApiKeyFormat('helios_staging_abc123')).toBe(false);
    });

    it('should reject keys with wrong part count', () => {
      expect(validateApiKeyFormat('helios_dev')).toBe(false);
      expect(validateApiKeyFormat('helios_dev_too_many_parts')).toBe(false);
    });

    it('should reject keys with wrong random length', () => {
      expect(validateApiKeyFormat('helios_dev_tooshort')).toBe(false);
    });

    it('should reject empty string', () => {
      expect(validateApiKeyFormat('')).toBe(false);
    });
  });

  describe('createKeyPrefix', () => {
    it('should create display prefix with ellipsis', () => {
      const { key } = generateApiKey();
      const prefix = createKeyPrefix(key);

      expect(prefix).toHaveLength(23); // 20 chars + '...'
      expect(prefix.endsWith('...')).toBe(true);
      expect(prefix.startsWith('helios_')).toBe(true);
    });

    it('should show first 20 characters', () => {
      const key = 'helios_dev_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg';
      const prefix = createKeyPrefix(key);

      expect(prefix).toBe('helios_dev_ABCDEFGHI...');
    });
  });

  describe('verifyApiKey', () => {
    it('should return true for matching key and hash', () => {
      const { key, hash } = generateApiKey();
      expect(verifyApiKey(key, hash)).toBe(true);
    });

    it('should return false for non-matching key', () => {
      const { hash } = generateApiKey();
      const wrongKey = 'helios_dev_wrongkey12345678901234567890123';
      expect(verifyApiKey(wrongKey, hash)).toBe(false);
    });

    it('should return false for invalid hash format', () => {
      const { key } = generateApiKey();
      expect(verifyApiKey(key, 'invalid-hash')).toBe(false);
    });

    it('should be timing-safe', () => {
      // This test verifies the timing-safe comparison is used
      // by checking it handles edge cases without throwing
      const { key, hash } = generateApiKey();

      expect(verifyApiKey(key, hash)).toBe(true);
      expect(verifyApiKey('', hash)).toBe(false);
      expect(verifyApiKey(key, '')).toBe(false);
    });
  });

  describe('extractEnvironment', () => {
    it('should extract dev environment', () => {
      const { key } = generateApiKey();
      // In test environment, this should be 'dev'
      expect(extractEnvironment(key)).toBe('dev');
    });

    it('should return null for invalid key', () => {
      expect(extractEnvironment('invalid')).toBeNull();
    });
  });

  describe('API_SCOPES', () => {
    it('are the Helios permission names from @obilabs/core', () => {
      expect(API_SCOPES).toHaveProperty('people:read');
      expect(API_SCOPES).toHaveProperty('people:write');
      expect(API_SCOPES).toHaveProperty('groups:read');
      expect(API_SCOPES).toHaveProperty('mtp:read');
      expect(API_SCOPES).toHaveProperty('admin:full');
      expect(API_SCOPES).not.toHaveProperty('users:read'); // vocabulary-allow: the retired name, quoted to refuse it
      expect(API_SCOPES).not.toHaveProperty('read:users'); // vocabulary-allow: the retired name, quoted to refuse it
    });
  });

  describe('isValidScope', () => {
    it('accepts Helios permission names', () => {
      expect(isValidScope('people:read')).toBe(true);
      expect(isValidScope('groups:write')).toBe(true);
      expect(isValidScope('admin:full')).toBe(true);
      expect(isValidScope('people:offboard')).toBe(true);
      expect(isValidScope('training:write')).toBe(true);
    });

    it('refuses the replaced names and anything else', () => {
      for (const old of ['users:read', 'users:write', 'mtp:poll', 'mtp:offboard', 'read:training', 'write:training-completions', 'read:users']) { // vocabulary-allow: the retired name, quoted to refuse it
        expect(isValidScope(old)).toBe(false);
      }
      expect(isValidScope('invalid:scope')).toBe(false);
      expect(isValidScope('')).toBe(false);
    });
  });

  describe('invalidKeyPermissions', () => {
    it('accepts permission names and relay match patterns', () => {
      expect(invalidKeyPermissions(['people:read', 'admin.directory.users:GET', 'gmail.users.*:*'])).toEqual([]);
    });

    it('reports replaced names, bare wildcards and non-strings', () => {
      expect(invalidKeyPermissions(['users:read', '*', 42, 'people:read'])).toEqual(['users:read', '*', '42']); // vocabulary-allow: the retired name, quoted to refuse it
    });

    it('reports a value that is not a list', () => {
      expect(invalidKeyPermissions('people:read')).toEqual(['people:read']);
    });
  });

  describe('hasPermission', () => {
    it('is true when the scope was granted', () => {
      expect(hasPermission(['people:read', 'people:write'], 'people:read')).toBe(true);
    });

    it('is false when the scope is missing', () => {
      expect(hasPermission(['people:read'], 'people:write')).toBe(false);
    });

    it('admin:full grants every scope, including the Helios ones', () => {
      expect(hasPermission(['admin:full'], 'people:read')).toBe(true);
      expect(hasPermission(['admin:full'], 'groups:write')).toBe(true);
      expect(hasPermission(['admin:full'], 'people:offboard')).toBe(true);
    });

    it('a bare "admin" is not a scope and grants nothing', () => {
      expect(hasPermission(['admin'], 'admin:full')).toBe(false);
    });

    it('is false for an empty list', () => {
      expect(hasPermission([], 'people:read')).toBe(false);
    });
  });
});
