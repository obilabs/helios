/**
 * The shared initial-password store: what the routes and onboarding both use.
 * A round trip proves a password stored by onboarding can be revealed by the
 * Reveal Initial Password route (same key, same format).
 */
import { jest, describe, it, expect } from '@jest/globals';

process.env.INITIAL_PASSWORD_KEY = 'test-initial-password-key-0123456789-abcdefghij';
const query = jest.fn<(sql: string, params?: unknown[]) => Promise<any>>(async () => ({ rows: [], rowCount: 1 }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));

const { encryptInitialPassword, decryptInitialPassword, storeInitialPassword } = await import('../lib/initial-password-store.js');

describe('initial password store', () => {
  it('round-trips, and never stores the password in clear', () => {
    const sealed = encryptInitialPassword('Tr1al-Pass!');
    expect(sealed).not.toContain('Tr1al-Pass!');
    expect(sealed).toMatch(/^[0-9a-f]{32}:[0-9a-f]+$/);
    expect(decryptInitialPassword(sealed)).toBe('Tr1al-Pass!');
  });

  it('stores under the lower-cased email and resets any earlier reveal', async () => {
    await storeInitialPassword('org-1', 'New.Person@Example.org', 'Tr1al-Pass!', 'admin-1');
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/ON CONFLICT \(organization_id, user_email\)/);
    expect(sql).toMatch(/revealed_at = NULL/);
    expect(params[1]).toBe('new.person@example.org');
    expect(decryptInitialPassword(String(params[2]))).toBe('Tr1al-Pass!');
  });
});
