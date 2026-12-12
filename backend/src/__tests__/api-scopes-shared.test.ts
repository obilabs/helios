/**
 * API key scopes have one source: the shared @obilabs/api-scopes package.
 *
 * Every scope string Helios checks or offers must be a package scope, or be
 * listed in SCOPES_NOT_IN_PACKAGE (scopes the package does not have yet). An
 * entry in that list that the package has since added fails too, so the list
 * can only shrink.
 */
import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { API_SCOPES as PACKAGE_SCOPES } from '@obilabs/api-scopes';
import { SCOPES_NOT_IN_PACKAGE } from '../utils/apiKey.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendSrc = path.join(here, '..');
const frontendSrc = path.join(here, '..', '..', '..', 'frontend', 'src');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

const known = (scope: string) => scope in PACKAGE_SCOPES || scope in SCOPES_NOT_IN_PACKAGE;

/** Scope strings the backend checks or grants, with where they were found. */
function backendScopes(): Array<{ scope: string; where: string }> {
  const found: Array<{ scope: string; where: string }> = [];
  for (const file of sourceFiles(backendSrc)) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(backendSrc, file);
    const patterns: RegExp[] = [
      /requireMtpScope\(\s*'([^']+)'/g,
      /hasPermission\([^,()]+,\s*'([^']+)'/g,
    ];
    // requirePermission also exists in middleware/auth.ts, where it takes a
    // role ('admin'). Only the API-key one takes a scope.
    if (/from '\.\.\/middleware\/api-key-auth\.js'/.test(text) && /\brequirePermission\b/.test(text)) {
      patterns.push(/requirePermission\(\s*'([^']+)'/g);
    }
    for (const re of patterns) {
      for (const m of text.matchAll(re)) found.push({ scope: m[1], where: rel });
    }
    const defaults = text.match(/DEFAULT_PAIRING_SCOPES\s*=\s*\[([^\]]*)\]/);
    if (defaults) {
      for (const m of defaults[1].matchAll(/'([^']+)'/g)) found.push({ scope: m[1], where: rel });
    }
  }
  return found;
}

describe('API key scopes come from @obilabs/api-scopes', () => {
  it('finds the scope checks it is meant to guard', () => {
    const scopes = backendScopes().map((s) => s.scope);
    expect(scopes).toEqual(expect.arrayContaining(['admin:full', 'mtp:offboard', 'mtp:poll', 'read:training']));
  });

  it('every scope the backend checks or grants is a package scope or listed as not in it yet', () => {
    const unknown = backendScopes().filter((s) => !known(s.scope));
    expect(unknown).toEqual([]);
  });

  it('every scope the API key form offers is a package scope', () => {
    const wizard = fs.readFileSync(path.join(frontendSrc, 'components', 'integrations', 'ApiKeyWizard.tsx'), 'utf8');
    const block = wizard.match(/AVAILABLE_SCOPES[^=]*=\s*\[([\s\S]*?)\]\s*(?:as const\s*)?(?:satisfies[^;]*)?;/);
    expect(block).not.toBeNull();
    const offered = [...block![1].matchAll(/scope:\s*'([^']+)'/g)].map((m) => m[1]);
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.filter((s) => !(s in PACKAGE_SCOPES))).toEqual([]);
  });

  it('a scope listed as not in the package is really not in it', () => {
    const nowInPackage = Object.keys(SCOPES_NOT_IN_PACKAGE).filter((s) => s in PACKAGE_SCOPES);
    expect(nowInPackage).toEqual([]);
  });

  it('no source file keeps its own list of scope names', () => {
    const offenders: string[] = [];
    for (const file of [...sourceFiles(backendSrc), ...sourceFiles(frontendSrc)]) {
      const text = fs.readFileSync(file, 'utf8');
      // The old verb-first names, e.g. 'read:users', 'write:groups'.
      if (/'(read|write|delete):(users|groups|organization)'/.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
