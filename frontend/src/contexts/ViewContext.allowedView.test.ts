import { describe, it, expect } from 'vitest';
import { allowedView } from './ViewContext';

describe('allowedView', () => {
  it('never shows the admin view to a person without admin access', () => {
    expect(allowedView('admin', { isAdmin: false, isEmployee: true })).toBe('user');
    expect(allowedView('user', { isAdmin: false, isEmployee: true })).toBe('user');
  });
  it('leaves an admin\'s choice alone, and keeps an external admin in the admin view', () => {
    expect(allowedView('admin', { isAdmin: true, isEmployee: true })).toBe('admin');
    expect(allowedView('user', { isAdmin: true, isEmployee: true })).toBe('user');
    expect(allowedView('user', { isAdmin: true, isEmployee: false })).toBe('admin');
  });
});
