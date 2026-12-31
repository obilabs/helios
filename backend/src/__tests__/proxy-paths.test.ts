import { describe, it, expect } from '@jest/globals';
import { isDeletedListing } from '../middleware/proxy-paths.js';

describe('isDeletedListing', () => {
  it('is true only for an entry Google marks with a deletion time', () => {
    expect(isDeletedListing({ deletionTime: '2026-11-26T19:52:00.000Z' })).toBe(true);
    expect(isDeletedListing({})).toBe(false);
    expect(isDeletedListing({ deletionTime: null })).toBe(false);
    expect(isDeletedListing(undefined)).toBe(false);
  });
});
