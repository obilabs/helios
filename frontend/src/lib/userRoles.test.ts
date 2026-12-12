import { describe, it, expect } from 'vitest';
import { CREATABLE_ROLES, roleOptionsFor, roleBadge } from './userRoles';

describe('CREATABLE_ROLES', () => {
  it('does not offer an administrator role', () => {
    expect(CREATABLE_ROLES.map((r) => r.value)).toEqual(['user', 'manager']);
  });
});

describe('roleOptionsFor', () => {
  it('offers user and manager for a new user', () => {
    expect(roleOptionsFor().map((r) => r.value)).toEqual(['user', 'manager']);
    expect(roleOptionsFor('user').map((r) => r.value)).toEqual(['user', 'manager']);
  });

  it('keeps an existing administrator role so the select shows it', () => {
    expect(roleOptionsFor('admin')).toEqual([
      { value: 'user', label: 'User' },
      { value: 'manager', label: 'Manager' },
      { value: 'admin', label: 'Admin' },
    ]);
    expect(roleOptionsFor('super_admin').at(-1)).toEqual({ value: 'super_admin', label: 'Super Admin' });
  });
});

describe('roleBadge', () => {
  it('shows a manager as Manager, not User', () => {
    expect(roleBadge('manager')).toEqual({ label: 'Manager', isAdmin: false });
  });

  it('shows every administrator role as Admin', () => {
    for (const role of ['admin', 'super_admin', 'platform_owner', 'tenant_admin']) {
      expect(roleBadge(role)).toEqual({ label: 'Admin', isAdmin: true });
    }
  });

  it('shows anything else as User', () => {
    expect(roleBadge('user').label).toBe('User');
    expect(roleBadge(undefined).label).toBe('User');
  });
});
