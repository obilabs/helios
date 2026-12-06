import { describe, it, expect } from 'vitest';
import { placeMenu } from './menuPlacement';

const viewport = { width: 1280, height: 720 };

describe('row menu placement', () => {
  it('opens below the button when it fits', () => {
    expect(placeMenu({ top: 100, bottom: 132, right: 1200 }, 300, viewport)).toEqual({ top: 136, right: 80 });
  });

  it('opens above the button near the bottom of the window, fully on screen', () => {
    const p = placeMenu({ top: 650, bottom: 682, right: 1200 }, 300, viewport);
    expect(p.top).toBe(346);
    expect(p.top + 300).toBeLessThanOrEqual(viewport.height - 8);
    expect(p.maxHeight).toBeUndefined();
  });

  it('never runs past the window: limits the height and scrolls when neither side fits', () => {
    const small = { width: 800, height: 300 };
    const p = placeMenu({ top: 120, bottom: 152, right: 700 }, 400, small);
    expect(p.top).toBeGreaterThanOrEqual(8);
    expect(p.top + (p.maxHeight ?? 400)).toBeLessThanOrEqual(small.height - 8);
  });

  it('keeps a margin from the right edge', () => {
    expect(placeMenu({ top: 100, bottom: 132, right: 1279 }, 200, viewport).right).toBe(8);
  });
});
