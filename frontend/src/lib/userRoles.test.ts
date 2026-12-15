import { describe, it, expect } from 'vitest';
import { BUILT_IN_ROLES, CREATABLE_ROLES, roleOptionsFor, roleBadge, highestRole } from './userRoles';

describe('CREATABLE_ROLES', () => {
  it('starts everyone as a member', () => {
    expect(CREATABLE_ROLES.map((r) => r.value)).toEqual(['user']);
  });
});

describe('BUILT_IN_ROLES', () => {
  it('lists the core built-in roles, lowest first, without manager', () => {
    expect(BUILT_IN_ROLES.map((r) => r.value)).toEqual(['member', 'reader', 'technician', 'admin', 'owner']);
  });
});

describe('roleOptionsFor', () => {
  it('keeps an existing administrator role so the select shows it', () => {
    expect(roleOptionsFor('admin')).toEqual([
      { value: 'user', label: 'Member' },
      { value: 'admin', label: 'Administrator' },
    ]);
  });
});

describe('highestRole', () => {
  it('picks the highest built-in role held', () => {
    expect(highestRole(['member', 'reader'])).toBe('reader');
    expect(highestRole(['member', 'admin', 'technician'])).toBe('admin');
    expect(highestRole([])).toBe('member');
    expect(highestRole(null)).toBe('member');
  });
});

describe('roleBadge', () => {
  it('shows owners and administrators as Admin', () => {
    expect(roleBadge('admin')).toEqual({ label: 'Admin', isAdmin: true });
    expect(roleBadge('owner')).toEqual({ label: 'Admin', isAdmin: true });
  });

  it('shows anything else as User', () => {
    expect(roleBadge('user').label).toBe('User');
    expect(roleBadge('manager').label).toBe('User');
    expect(roleBadge(undefined).label).toBe('User');
  });
});
