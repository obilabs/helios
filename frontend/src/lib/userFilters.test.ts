import { describe, it, expect } from 'vitest';
import { applyAdvancedFilters, hasAdvancedFilters } from './userFilters';

// Wednesday 9 December 2026, 15:00 local time.
const NOW = new Date(2026, 11, 9, 15, 0, 0).getTime();
const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).toISOString();

const people = [
  { id: 'ada', role: 'admin', department: 'IT', createdAt: at(2026, 12, 9, 9), last_sign_in_at: at(2026, 12, 9, 10), googleWorkspaceId: 'g-1' },
  { id: 'ben', role: 'user', department: 'Sales', createdAt: at(2026, 12, 7), last_sign_in_at: at(2026, 12, 7), googleWorkspaceId: 'g-2' },
  { id: 'cy', role: 'user', department: 'Sales', createdAt: at(2026, 12, 2), last_sign_in_at: undefined },
  { id: 'di', role: 'manager', department: 'IT', createdAt: at(2026, 10, 1), last_sign_in_at: at(2026, 10, 20), microsoft365Id: 'm-1' },
  { id: 'ed', role: 'user', department: undefined, createdAt: undefined, last_sign_in_at: at(2026, 11, 20) },
];
const ids = (list: { id: string }[]) => list.map((p) => p.id);

describe('Users advanced filters', () => {
  it('leaves the list alone when nothing is chosen', () => {
    expect(applyAdvancedFilters(people, {}, NOW)).toBe(people);
    expect(applyAdvancedFilters(people, { department: '', integrationStatus: 'all' }, NOW)).toBe(people);
    expect(hasAdvancedFilters({ role: 'admin' })).toBe(true);
  });

  it('filters by role', () => {
    expect(ids(applyAdvancedFilters(people, { role: 'admin' }, NOW))).toEqual(['ada']);
    expect(ids(applyAdvancedFilters(people, { role: 'user' }, NOW))).toEqual(['ben', 'cy', 'ed']);
  });

  it('filters by department', () => {
    expect(ids(applyAdvancedFilters(people, { department: 'Sales' }, NOW))).toEqual(['ben', 'cy']);
  });

  it('combines choices', () => {
    expect(ids(applyAdvancedFilters(people, { department: 'IT', role: 'manager' }, NOW))).toEqual(['di']);
    expect(ids(applyAdvancedFilters(people, { department: 'Sales', role: 'admin' }, NOW))).toEqual([]);
  });

  it('filters by where the account lives', () => {
    expect(ids(applyAdvancedFilters(people, { integrationStatus: 'synced' }, NOW))).toEqual(['ada', 'ben', 'di']);
    expect(ids(applyAdvancedFilters(people, { integrationStatus: 'local' }, NOW))).toEqual(['cy', 'ed']);
  });

  it('filters by when the person was created', () => {
    expect(ids(applyAdvancedFilters(people, { dateCreated: 'today' }, NOW))).toEqual(['ada']);
    expect(ids(applyAdvancedFilters(people, { dateCreated: 'week' }, NOW))).toEqual(['ada', 'ben']);
    expect(ids(applyAdvancedFilters(people, { dateCreated: 'recently' }, NOW))).toEqual(['ada', 'ben']);
    expect(ids(applyAdvancedFilters(people, { dateCreated: 'month' }, NOW))).toEqual(['ada', 'ben', 'cy']);
  });

  it('filters by last sign-in', () => {
    expect(ids(applyAdvancedFilters(people, { last_sign_in_at: 'never' }, NOW))).toEqual(['cy']);
    expect(ids(applyAdvancedFilters(people, { last_sign_in_at: 'today' }, NOW))).toEqual(['ada']);
    expect(ids(applyAdvancedFilters(people, { last_sign_in_at: 'week' }, NOW))).toEqual(['ada', 'ben']);
    expect(ids(applyAdvancedFilters(people, { last_sign_in_at: 'inactive' }, NOW))).toEqual(['di']);
  });
});
