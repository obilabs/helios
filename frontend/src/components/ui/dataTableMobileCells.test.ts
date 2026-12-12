import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * At phone width each DataTable row becomes a card and each cell a
 * "LABEL  value" line laid out by `.data-table-td { display: flex }`. A
 * `.data-table td { display: block }` rule in the same block is more specific
 * and wins, which runs the label and the value together ("FIRST NAMEAda").
 */
/** The phone-width @media block that lays out the cells. */
function mobileBlock(css: string): string {
  let from = 0;
  for (;;) {
    const start = css.indexOf('@media (max-width: 768px)', from);
    if (start < 0) throw new Error('no phone-width block styles .data-table-td');
    let depth = 0;
    let end = -1;
    for (let i = css.indexOf('{', start); i < css.length; i++) {
      if (css[i] === '{') depth++;
      if (css[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    const block = css.slice(start, end);
    if (block.includes('.data-table-td')) return block;
    from = end;
  }
}

describe('DataTable phone layout', () => {
  const css = readFileSync(fileURLToPath(new URL('./DataTable.css', import.meta.url)), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const block = mobileBlock(css);

  it('lays each cell out as a flex label/value row', () => {
    expect(block).toMatch(/\.data-table-td\s*\{[^}]*display:\s*flex\s*!important/);
  });

  it('has no more specific rule that sets display on the cells', () => {
    const rules = [...block.slice(block.indexOf('{') + 1).matchAll(/([^{}]+)\{([^}]*)\}/g)];
    const offending = rules
      .filter(([, , body]) => /display\s*:/.test(body))
      .flatMap(([, head]) => head.split(',').map((s) => s.trim()))
      .filter((sel) => /(^|\s)td(?![\w-])/.test(sel) && !/td\.data-table-td/.test(sel));
    expect(offending).toEqual([]);
  });
});
