/**
 * readAllPages (lib/list-paging.ts): every page, or an error. Never part of a list.
 */
import { jest, describe, it, expect } from '@jest/globals';
import { readAllPages, MAX_LIST_PAGES } from '../lib/list-paging.js';

describe('readAllPages', () => {
  it('follows the cursor to the last page', async () => {
    const fetchPage = jest.fn(async (cursor?: string) =>
      cursor === undefined ? { items: [1, 2], next: 'p2' } : cursor === 'p2' ? { items: [3], next: 'p3' } : { items: null });
    await expect(readAllPages(fetchPage)).resolves.toEqual([1, 2, 3]);
    expect(fetchPage.mock.calls.map((c) => c[0])).toEqual([undefined, 'p2', 'p3']);
  });

  it('a failed page fails the read', async () => {
    const fetchPage = jest.fn(async (cursor?: string) => {
      if (cursor) throw new Error('page 2 failed');
      return { items: [1], next: 'p2' };
    });
    await expect(readAllPages(fetchPage)).rejects.toThrow('page 2 failed');
  });

  it('a list that never ends fails rather than loop', async () => {
    const fetchPage = jest.fn(async () => ({ items: [1], next: 'again' }));
    await expect(readAllPages(fetchPage, 'groups', 3)).rejects.toThrow(/groups went past 3 pages/);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(MAX_LIST_PAGES).toBe(1000);
  });
});
