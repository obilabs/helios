import { describe, it, expect } from 'vitest';
import { reconcileStoredCopies, capabilitiesFromSession } from './sessionCopies';

const admin = { id: 'a', email: 'admin@example.com', role: 'admin', organizationId: 'org-1' };
const person = { id: 'p', email: 'new.hire@example.com', role: 'user', organizationId: 'org-1' };

describe('reconcileStoredCopies', () => {
  it('replaces a previous admin\'s copy with the signed-in person, so no admin menus show', () => {
    const r = reconcileStoredCopies(person, JSON.stringify({ organizationId: 'org-1', organizationName: 'Gridworx', domain: 'example.com' }));
    const user = JSON.parse(r.user);
    expect(user.id).toBe('p');
    expect(user.role).toBe('user');
    expect(JSON.parse(r.user).email).not.toBe(admin.email);
  });

  it('keeps the stored organization only when it is the session\'s own', () => {
    const own = JSON.stringify({ organizationId: 'org-1', organizationName: 'Gridworx', domain: 'example.com' });
    expect(reconcileStoredCopies(person, own).org).toBe(own);
    const other = JSON.stringify({ organizationId: 'org-2', organizationName: 'Other', domain: 'other.com' });
    expect(JSON.parse(reconcileStoredCopies(person, other).org!).organizationId).toBe('org-1');
    expect(JSON.parse(reconcileStoredCopies(person, null).org!).domain).toBe('example.com');
    expect(JSON.parse(reconcileStoredCopies(person, '{not json').org!).organizationId).toBe('org-1');
  });

  it('stores no organization when the session has none', () => {
    expect(reconcileStoredCopies({ id: 'x', role: 'user' }, null).org).toBeNull();
  });
});

describe('capabilitiesFromSession', () => {
  it('takes the view from the signed-in person, not from a stored copy', () => {
    expect(capabilitiesFromSession({ ...person, permissions: ['ai:write'] })).toEqual({ isAdmin: false, isEmployee: true });
    expect(capabilitiesFromSession({ ...admin, permissions: ['admin:full'] })).toEqual({ isAdmin: true, isEmployee: true });
    expect(capabilitiesFromSession({ role: 'admin', isExternalAdmin: true, permissions: ['admin:full'] })).toEqual({ isAdmin: true, isEmployee: false });
  });

  it('opens the admin console from permissions, not from the role name', () => {
    // A role name alone opens nothing: the session's permissions decide.
    expect(capabilitiesFromSession({ role: 'admin' }).isAdmin).toBe(false);
    expect(capabilitiesFromSession({ role: 'user', permissions: ['people:read'] }).isAdmin).toBe(true);
  });
});
