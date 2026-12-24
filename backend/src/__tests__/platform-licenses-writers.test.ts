/**
 * `platform_licenses` is filled by sync only (VOCABULARY.md, "Platform
 * license (Helios)"). The database refuses any other writer
 * (platform-licenses-sync-rule.db.test.ts proves that on a real schema); this
 * keeps the code honest too, with no database:
 *
 *   - the only SQL in backend/src that writes the table is in
 *     lib/platform-licenses.ts, run as a sync (asLicenseSync);
 *   - that file is used to write only by the sync services;
 *   - the sources in the TS list are the sources the table's CHECK allows;
 *   - the per-vendor licence table it replaced is gone from the schema and the code.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join, relative } from 'path';
import { fileURLToPath } from 'url';
import { PLATFORM_LICENSE_SOURCES } from '../lib/platform-licenses.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..');
const INIT_SQL = readFileSync(join(SRC, '..', 'database', 'init.sql'), 'utf8');

/** Every .ts file under backend/src except tests. */
function sources(dir: string = SRC): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__') continue;
      out.push(...sources(path));
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
      out.push(path);
    }
  }
  return out;
}

const rel = (path: string) => relative(SRC, path).replace(/\\/g, '/');
const WRITE = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(\s+TABLE)?)\s+(public\.)?platform_licenses\b/i;

describe('platform_licenses is written by sync only', () => {
  it('only lib/platform-licenses.ts has SQL that writes the table', () => {
    const writers = sources().filter((f) => WRITE.test(readFileSync(f, 'utf8'))).map(rel);
    expect(writers).toEqual(['lib/platform-licenses.ts']);
  });

  it('only the sync services call the writers', () => {
    const callers = sources()
      .filter((f) => rel(f) !== 'lib/platform-licenses.ts')
      .filter((f) => /\b(replaceReportedLicenses|asLicenseSync)\b/.test(readFileSync(f, 'utf8')))
      .map(rel);
    expect(callers).toEqual(['services/google-license-sync.service.ts', 'services/microsoft-sync.service.ts']);
  });

  it('each sync service writes its own source and no other', () => {
    const sourcesOf = (file: string) =>
      [...readFileSync(join(SRC, 'services', file), 'utf8').matchAll(/replaceReportedLicenses\(\w+, '(\w+)'/g)].map((m) => m[1]);
    expect(new Set(sourcesOf('google-license-sync.service.ts'))).toEqual(new Set(['google_workspace']));
    expect(new Set(sourcesOf('microsoft-sync.service.ts'))).toEqual(new Set(['microsoft_365']));
  });

  it('the writes run as a sync, inside asLicenseSync', () => {
    const lib = readFileSync(join(SRC, 'lib', 'platform-licenses.ts'), 'utf8');
    const replace = /export async function replaceReportedLicenses[\s\S]*?\n}\n/.exec(lib)?.[0] ?? '';
    expect(replace).toMatch(/return asLicenseSync\(source, async \(\) => \{/);
    expect(lib).toMatch(/set_config\('helios\.sync_source', \$1, true\)/);
  });

  it("the sources are the table's CHECK, and the trigger guards every write", () => {
    const check = /CONSTRAINT platform_licenses_source_check CHECK \(\(source = ANY \(ARRAY\[([^\]]+)\]\)\)\)/.exec(INIT_SQL)?.[1];
    expect(check).toBeTruthy();
    const allowed = [...check!.matchAll(/'([a-z0-9_]+)'::text/g)].map((m) => m[1]).sort();
    expect(allowed).toEqual([...PLATFORM_LICENSE_SOURCES].sort());
    expect(INIT_SQL).toMatch(
      /CREATE TRIGGER platform_licenses_sync_rule BEFORE INSERT OR DELETE OR UPDATE ON public\.platform_licenses FOR EACH ROW EXECUTE FUNCTION public\.platform_licenses_sync_rule\(\);/,
    );
  });

  it('the table it replaced is gone from the schema and the code', () => {
    const RETIRED = /\bms_licenses\b/; // vocabulary-allow: the retired table, named to prove it is gone
    expect(INIT_SQL).not.toMatch(RETIRED);
    expect(sources().filter((f) => RETIRED.test(readFileSync(f, 'utf8'))).map(rel)).toEqual([]);
  });
});
