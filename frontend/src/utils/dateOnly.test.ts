import { describe, it, expect } from 'vitest';
import { dateOnly, todayDateOnly, formatDateOnly, isPastDateOnly, daysUntilDateOnly } from './dateOnly';

describe('date-only values', () => {
  it('reads both shapes the API sends as the same calendar day', () => {
    expect(dateOnly('2026-12-01')).toBe('2026-12-01');
    expect(dateOnly('2026-12-01T00:00:00.000Z')).toBe('2026-12-01');
    expect(dateOnly(null)).toBeNull();
    expect(dateOnly('not a date')).toBeNull();
  });

  it('formats the named day, not the day before (the trial showed 12/7 for 12/08)', () => {
    const shown = formatDateOnly('2026-12-08T00:00:00.000Z', { year: 'numeric', month: 'numeric', day: 'numeric' });
    expect(shown).toBe(new Date(2026, 11, 8).toLocaleDateString(undefined, { year: 'numeric', month: 'numeric', day: 'numeric' }));
  });

  it('uses the fallback when there is no date', () => {
    expect(formatDateOnly(undefined, undefined, 'Not set')).toBe('Not set');
  });

  it('today is in the viewer’s time zone', () => {
    expect(todayDateOnly(new Date(2026, 11, 1, 23, 30))).toBe('2026-12-01');
  });

  it('a task due today is not overdue; one due yesterday is', () => {
    const evening = new Date(2026, 11, 1, 20, 0);
    expect(isPastDateOnly('2026-12-01T00:00:00.000Z', evening)).toBe(false);
    expect(isPastDateOnly('2026-11-30', evening)).toBe(true);
  });

  it('counts whole days', () => {
    const now = new Date(2026, 11, 1, 9, 0);
    expect(daysUntilDateOnly('2026-12-01', now)).toBe(0);
    expect(daysUntilDateOnly('2026-12-08', now)).toBe(7);
    expect(daysUntilDateOnly('2026-11-30', now)).toBe(-1);
  });
});
