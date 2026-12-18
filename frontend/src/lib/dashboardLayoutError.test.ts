import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// When the saved dashboard layout cannot be read, Home falls back to the
// default widgets. The notice must sit beside the grid, never replace it:
// replacing it left an admin with an empty Home and no widgets at all.
const app = readFileSync(fileURLToPath(new URL('../App.tsx', import.meta.url)), 'utf8');

describe('a failed dashboard layout read keeps the widgets on screen', () => {
  it('draws the layout notice outside the widget grid, with Retry', () => {
    const grid = app.indexOf('<div className="dashboard-widget-grid">');
    expect(grid).toBeGreaterThan(-1);
    const notice = app.lastIndexOf('{widgetsError && !widgetsLoading && (', grid);
    expect(notice).toBeGreaterThan(-1);
    expect(app.slice(notice, grid)).toContain('onClick={() => loadUserPreferences()}');
  });

  it('the grid itself never swaps its widgets for the layout error', () => {
    const grid = app.indexOf('<div className="dashboard-widget-grid">');
    const gridBlock = app.slice(grid, grid + 6000);
    expect(gridBlock).not.toMatch(/\)\s*:\s*widgetsError\s*\?/);
  });
});
