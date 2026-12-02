/**
 * A task due today is not overdue (trial, 2026-12-01: the HR dashboard marked
 * an onboarding "Overdue" for a task due that day while the Overdue Tasks count,
 * computed in SQL by calendar date, said 0).
 */
import { describe, it, expect } from '@jest/globals';
import { toDateOnly, isBeforeToday } from '../lib/date-only.js';

const NOW = new Date('2026-12-01T23:46:43Z');

describe('date-only comparisons', () => {
  it('reads a DATE value as node-postgres returns it', () => {
    expect(toDateOnly(new Date('2026-12-01T00:00:00Z'))).toBe('2026-12-01');
    expect(toDateOnly('2026-12-01')).toBe('2026-12-01');
    expect(toDateOnly(null)).toBeNull();
  });
  it('due today is not overdue, due yesterday is', () => {
    expect(isBeforeToday(new Date('2026-12-01T00:00:00Z'), NOW)).toBe(false);
    expect(isBeforeToday(new Date('2026-11-30T00:00:00Z'), NOW)).toBe(true);
    expect(isBeforeToday(null, NOW)).toBe(false);
  });
});
