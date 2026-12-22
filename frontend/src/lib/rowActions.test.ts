import { describe, it, expect } from 'vitest';
import { canOffboard } from './rowActions';

describe('row menu: Offboard', () => {
  it('is offered for an active member of staff with a Google account', () => {
    expect(canOffboard({ status: 'active', googleWorkspaceId: 'g-1', personType: 'staff' })).toBe(true);
  });

  it('is not offered for a person who exists only in Helios', () => {
    expect(canOffboard({ status: 'active', personType: 'staff' })).toBe(false);
    expect(canOffboard({ status: 'active', googleWorkspaceId: null, personType: 'staff' })).toBe(false);
    expect(canOffboard({ status: 'active', googleWorkspaceId: '', personType: 'staff' })).toBe(false);
  });

  it('is not offered for suspended or deleted people, guests or contacts', () => {
    expect(canOffboard({ status: 'suspended', googleWorkspaceId: 'g-1', personType: 'staff' })).toBe(false);
    expect(canOffboard({ status: 'deleted', googleWorkspaceId: 'g-1', personType: 'staff' })).toBe(false);
    // A guest: a contact whose Google account is a Workspace guest.
    expect(canOffboard({ status: 'active', googleWorkspaceId: 'g-1', personType: 'contact' })).toBe(false);
    expect(canOffboard({ status: 'active', googleWorkspaceId: 'g-1' })).toBe(false);
  });
});
