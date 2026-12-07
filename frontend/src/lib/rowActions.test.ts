import { describe, it, expect } from 'vitest';
import { canOffboard } from './rowActions';

describe('row menu: Offboard', () => {
  it('is offered for an active member of staff with a Google account', () => {
    expect(canOffboard({ status: 'active', googleWorkspaceId: 'g-1' }, 'staff')).toBe(true);
  });

  it('is not offered for a person who exists only in Helios', () => {
    expect(canOffboard({ status: 'active' }, 'staff')).toBe(false);
    expect(canOffboard({ status: 'active', googleWorkspaceId: null }, 'staff')).toBe(false);
    expect(canOffboard({ status: 'active', googleWorkspaceId: '' }, 'staff')).toBe(false);
  });

  it('is not offered for suspended or deleted people, guests or contacts', () => {
    expect(canOffboard({ status: 'suspended', googleWorkspaceId: 'g-1' }, 'staff')).toBe(false);
    expect(canOffboard({ status: 'deleted', googleWorkspaceId: 'g-1' }, 'staff')).toBe(false);
    expect(canOffboard({ status: 'active', googleWorkspaceId: 'g-1' }, 'guests')).toBe(false);
    expect(canOffboard({ status: 'active', googleWorkspaceId: 'g-1' }, 'contacts')).toBe(false);
  });
});
