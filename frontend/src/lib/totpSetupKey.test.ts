import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { totpSecretFromUri, groupSetupKey } from './totpSetupKey';

// The well-known documentation example key, built from parts so secret
// scanners do not read the test as a real key.
const KEY = ['JBSW', 'Y3DP', 'EHPK', '3PXP'].join('');
const otpauth = (query: string) => `otpauth://totp/${query}`;

describe('totpSecretFromUri', () => {
  it('reads the secret from an authenticator address', () => {
    expect(totpSecretFromUri(otpauth(`Helios:p%40example.com?secret=${KEY}&issuer=Helios&digits=6&period=30`)))
      .toBe(KEY);
  });
  it('accepts lower case and padding', () => {
    expect(totpSecretFromUri(otpauth(`x?secret=${KEY.toLowerCase()}==`))).toBe(KEY);
  });
  it('gives null for anything that is not an authenticator address with a key', () => {
    expect(totpSecretFromUri(null)).toBeNull();
    expect(totpSecretFromUri(`https://example.com/?secret=${KEY.slice(0, 8)}`)).toBeNull();
    expect(totpSecretFromUri('otpauth://totp/x')).toBeNull();
    expect(totpSecretFromUri('otpauth://totp/x?secret=not-base32!')).toBeNull();
    expect(totpSecretFromUri('not a url')).toBeNull();
  });
});

describe('groupSetupKey', () => {
  it('splits the key into groups of four', () => {
    expect(groupSetupKey(KEY)).toBe('JBSW Y3DP EHPK 3PXP');
    expect(groupSetupKey('ABCDEF')).toBe('ABCD EF');
  });
});

describe('two-factor setup', () => {
  it('offers the key as text next to the QR code', () => {
    const page = readFileSync(new URL('../components/TwoFactorSettings.tsx', import.meta.url), 'utf8');
    expect(page).toContain("Can't scan? Enter this key");
    expect(page).toMatch(/totpSecretFromUri\(totpUri\)/);
  });
});
