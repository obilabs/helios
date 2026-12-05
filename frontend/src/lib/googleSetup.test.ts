import { describe, it, expect } from 'vitest';
import { googleSetupUntil, googleSetupSecondsLeft } from './googleSetup';

describe('Setting up in Google pause', () => {
  it('turns the time the server reports into a time on this clock', () => {
    expect(googleSetupUntil(12_000, 1_000_000)).toBe(1_012_000);
  });

  it('has no pause when the server reports none', () => {
    expect(googleSetupUntil(undefined, 1_000_000)).toBeUndefined();
    expect(googleSetupUntil(0, 1_000_000)).toBeUndefined();
  });

  it('counts whole seconds down to zero', () => {
    const until = googleSetupUntil(12_000, 0);
    expect(googleSetupSecondsLeft(until, 0)).toBe(12);
    expect(googleSetupSecondsLeft(until, 11_500)).toBe(1);
    expect(googleSetupSecondsLeft(until, 12_000)).toBe(0);
    expect(googleSetupSecondsLeft(undefined, 0)).toBe(0);
  });
});
