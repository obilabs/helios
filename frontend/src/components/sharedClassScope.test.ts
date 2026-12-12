import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Vite bundles every stylesheet into one file, so a bare `.info-item` rule in
 * one panel's CSS also styles every other panel that uses the same class name.
 * The user, group and person panels each style `.info-grid` / `.info-item`
 * differently, and the signatures page once clipped the template editor's live
 * preview with a bare `.template-preview` rule, and an old 8px `.status-indicator`
 * dot in App.css squeezed the user panel's status badge to one letter per line. Each of these files must keep
 * those shared class names under its own root class.
 */
const FILES: Array<{ file: string; root: string; classes: string[] }> = [
  { file: './UserSlideOut.css', root: '.user-slideout', classes: ['info-grid', 'info-item', 'status-indicator'] },
  // An old 8px dot rule here shrank the user panel's status badge.
  { file: '../App.css', root: '.user-slideout', classes: ['status-indicator'] },
  { file: './GroupSlideOut.css', root: '.group-slideout', classes: ['info-grid', 'info-item'] },
  { file: './PersonSlideOut.css', root: '.person-slideout', classes: ['info-grid', 'info-item'] },
  { file: '../pages/Signatures.css', root: '.signatures-container', classes: ['template-preview'] },
];

/** Every selector in the stylesheet, comments and declarations removed. */
function selectors(css: string): string[] {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
  const re = /([^{}]+)\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noComments))) {
    const head = m[1].trim();
    if (head.startsWith('@')) continue; // @media, @keyframes
    for (const s of head.split(',')) out.push(s.trim());
  }
  return out;
}

describe('shared class names stay scoped to their own panel', () => {
  for (const { file, root, classes } of FILES) {
    it(`${file} scopes ${classes.join(', ')} under ${root}`, () => {
      const css = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
      const unscoped = selectors(css).filter((sel) =>
        classes.some((c) => new RegExp(`\\.${c}(?![\\w-])`).test(sel)) && !sel.startsWith(`${root} `)
      );
      expect(unscoped).toEqual([]);
    });
  }
});
