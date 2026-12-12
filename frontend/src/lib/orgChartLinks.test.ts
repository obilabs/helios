import { describe, it, expect } from 'vitest';
import { orgChartUserLink } from './orgChartLinks';
import { getPageFromPath } from '../config/navigation';

describe('orgChartUserLink', () => {
  it('opens the Users page searched for the person in the admin console', () => {
    expect(orgChartUserLink('uma.user@example.test')).toBe('/admin/users?search=uma.user%40example.test');
    expect(orgChartUserLink('uma.user@example.test', 'admin')).toBe('/admin/users?search=uma.user%40example.test');
  });

  it('opens the People directory in the employee view', () => {
    expect(orgChartUserLink('uma.user@example.test', 'user')).toBe('/people?search=uma.user%40example.test');
  });

  it('points at a page the app routes for each view', () => {
    expect(getPageFromPath(orgChartUserLink('a@b.test', 'admin').split('?')[0])).toBe('users');
    expect(getPageFromPath(orgChartUserLink('a@b.test', 'user').split('?')[0])).toBe('people');
  });
});
