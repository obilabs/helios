/**
 * Whether Google Workspace reports an account as a guest (lib/google-classification.ts).
 * Built from Google's documentation of the Directory API user resource; the
 * member case is a recorded users.get reply, the guest case is that reply with
 * the documented guest fields set. Not yet checked against a tenant that has a
 * Workspace guest.
 */
import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { googleGuestFact, isGoogleGuest } from '../lib/google-classification.js';

const recorded = JSON.parse(readFileSync(
  fileURLToPath(new URL('./fixtures/google/admin.directory/users.get.json', import.meta.url)), 'utf8',
)).response.data as Record<string, unknown>;

describe('Google guest accounts', () => {
  it('a recorded member account is not a guest', () => {
    expect(recorded.isGuestUser).toBe(false);
    expect(googleGuestFact(recorded)).toBe(false);
    expect(isGoogleGuest(recorded)).toBe(false);
  });

  it('isGuestUser true is a guest', () => {
    const guest = { ...recorded, isGuestUser: true, guestAccountInfo: { primaryGuestEmail: 'pat@partner.example' } };
    expect(googleGuestFact(guest)).toBe(true);
    expect(isGoogleGuest(guest)).toBe(true);
  });

  it('an absent field says nothing (a partial reply never clears the fact); the full sync reads it as not a guest', () => {
    const { isGuestUser: _dropped, ...partial } = recorded;
    expect(googleGuestFact(partial)).toBeUndefined();
    expect(isGoogleGuest(partial)).toBe(false);
    expect(googleGuestFact(null)).toBeUndefined();
  });

  it('only the boolean true counts', () => {
    expect(googleGuestFact({ isGuestUser: 'true' })).toBeUndefined();
    expect(isGoogleGuest({ isGuestUser: 1 })).toBe(false);
  });
});
