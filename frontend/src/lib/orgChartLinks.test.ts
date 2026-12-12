import { describe, it, expect } from 'vitest';
import { orgChartUserLink } from './orgChartLinks';
import { getPageFromPath } from '../config/navigation';

describe('orgChartUserLink', () => {
  it('opens the Users page searched for the person', () => {
    expect(orgChartUserLink('uma.user@example.test')).toBe('/admin/users?search=uma.user%40example.test');
  });

  it('points at a page the app routes', () => {
    const path = orgChartUserLink('a@b.test').split('?')[0];
    expect(getPageFromPath(path)).toBe('users');
  });
});
