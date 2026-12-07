import { describe, it, expect } from '@jest/globals';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findLeaks } from '../testing/cassette-anonymizer.js';
import type { Cassette } from '../testing/google-cassette.js';

// Every committed cassette must hold nothing outside the allow-list. This is
// the guard that keeps tenant data out of a public repository.
const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', '..', '..', 'e2e', 'cassettes');
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : [];

describe('committed Google API cassettes', () => {
  it('has a cassettes directory', () => {
    expect(existsSync(dir)).toBe(true);
  });

  it.each(files.length ? files : ['(none)'])('%s holds no tenant data', (file) => {
    if (file === '(none)') return;
    const cassette = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Cassette;
    expect(cassette.name).toBe(file.replace(/\.json$/, ''));
    expect(findLeaks(cassette.entries)).toEqual([]);
    for (const e of cassette.entries) expect(e.t).toBe('');
  });
});

describe('the test-only cassette route', () => {
  it('is mounted only when the replay directory is set', () => {
    const index = readFileSync(join(here, '..', 'index.ts'), 'utf8');
    const at = index.indexOf("apiRouter.use('/__test'");
    expect(at).toBeGreaterThan(0);
    const before = index.slice(Math.max(0, at - 300), at);
    expect(before).toContain("if (process.env['HELIOS_GOOGLE_CASSETTE_DIR'])");
  });
});
