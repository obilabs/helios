/**
 * Permission names have one source: the Helios list in @obilabs/core.
 *
 * Every name Helios checks, grants or offers (route guards, API key scopes,
 * the MTP pairing default, the API key form) must be one of Helios's
 * permission names in core. The names core replaced (`users:*`, `mtp:poll`, vocabulary-allow: the retired name, quoted to refuse it
 * `mtp:offboard`, the training names, the verb-first names) appear nowhere. vocabulary-allow: the retired name, quoted to refuse it
 *
 * There is one permission guard, middleware/require-permission.ts. It is the
 * only export named requirePermission, every route imports it from there, and
 * it refuses a name core does not have when the route is defined.
 */
import { jest, describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { isPermission } from '@obilabs/core';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: { api: { getSession: async (): Promise<null> => null } },
}));

const { requirePermission } = await import('../middleware/require-permission.js');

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

const backendFiles = sourceFiles(backendSrc);
const read = (file: string) => fs.readFileSync(file, 'utf8');
const rel = (file: string) => path.relative(backendSrc, file).replace(/\\/g, '/');

/** Permission names the backend checks or grants, with where they were found. */
function backendNames(): Array<{ name: string; where: string }> {
  const found: Array<{ name: string; where: string }> = [];
  for (const file of backendFiles) {
    const text = read(file);
    for (const re of [/requirePermission\(\s*'([^']+)'/g, /hasPermission\([^,()]+,\s*'([^']+)'/g]) {
      for (const m of text.matchAll(re)) found.push({ name: m[1], where: rel(file) });
    }
    const defaults = text.match(/DEFAULT_PAIRING_SCOPES\s*=\s*\[([^\]]*)\]/);
    if (defaults) {
      for (const m of defaults[1].matchAll(/'([^']+)'/g)) found.push({ name: m[1], where: rel(file) });
    }
  }
  return found;
}

/** The names core replaced; none may appear in Helios source. */
const REPLACED = [
  'users:read', 'users:write', 'users:delete', // vocabulary-allow: the retired name, quoted to refuse it
  'mtp:poll', 'mtp:offboard', // vocabulary-allow: the retired name, quoted to refuse it
  'read:training', 'write:training', 'write:training-completions', // vocabulary-allow: the retired name, quoted to refuse it
  'read:users', 'write:users', 'read:groups', 'write:groups', // vocabulary-allow: the retired name, quoted to refuse it
  'read:organization', 'write:organization', 'read:audit', // vocabulary-allow: the retired name, quoted to refuse it
];

describe('permission names come from @obilabs/core', () => {
  it('finds the checks it is meant to guard', () => {
    const names = backendNames().map((n) => n.name);
    expect(names).toEqual(
      expect.arrayContaining(['admin:full', 'people:offboard', 'mtp:read', 'training:read', 'training:write']),
    );
  });

  it('every name the backend checks or grants is a Helios permission', () => {
    expect(backendNames().filter((n) => !isPermission('helios', n.name))).toEqual([]);
  });

  it('every scope the API key form offers is a Helios permission', () => {
    const wizard = read(path.join(frontendSrc, 'components', 'integrations', 'ApiKeyWizard.tsx'));
    const block = wizard.match(/AVAILABLE_SCOPES[^=]*=\s*\[([\s\S]*?)\]\s*(?:as const\s*)?(?:satisfies[^;]*)?;/);
    expect(block).not.toBeNull();
    const offered = [...block![1].matchAll(/scope:\s*'([^']+)'/g)].map((m) => m[1]);
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.filter((s) => !isPermission('helios', s))).toEqual([]);
  });

  it('no source file uses a replaced name', () => {
    const offenders: string[] = [];
    for (const file of [...backendFiles, ...sourceFiles(frontendSrc)]) {
      const text = read(file);
      for (const old of REPLACED) {
        if (text.includes(`'${old}'`) || text.includes(`\`${old}\``) || text.includes(`"${old}"`)) {
          offenders.push(`${path.basename(file)}: ${old}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('no source file imports the retired @obilabs/api-scopes package', () => {
    const offenders = [...backendFiles, ...sourceFiles(frontendSrc)].filter((f) => read(f).includes('@obilabs/api-scopes'));
    expect(offenders).toEqual([]);
  });
});

describe('one permission guard, and it fails closed', () => {
  it('requirePermission is exported from middleware/require-permission.ts only', () => {
    const exporters = backendFiles
      .filter((f) => /export\s+(const|function|async function)\s+requirePermission\b/.test(read(f)))
      .map(rel);
    expect(exporters).toEqual(['middleware/require-permission.ts']);
  });

  it('no other guard checks permissions or scopes by name', () => {
    const offenders = backendFiles
      .filter((f) => /export\s+(const|function)\s+(requireMtpScope|requireScope|requireCapability|require\w*Permission\w*)\b/.test(read(f))) // vocabulary-allow: the retired name, quoted to refuse it
      .map(rel)
      .filter((f) => f !== 'middleware/require-permission.ts');
    expect(offenders).toEqual([]);
  });

  it('every route that calls requirePermission imports it from the one guard', () => {
    const offenders: string[] = [];
    for (const file of backendFiles) {
      const text = read(file);
      if (!/\brequirePermission\(/.test(text) || rel(file) === 'middleware/require-permission.ts') continue;
      const imported = /import\s*\{[^}]*\brequirePermission\b[^}]*\}\s*from\s*'\.\.\/middleware\/require-permission\.js'/.test(text);
      if (!imported) offenders.push(rel(file));
    }
    expect(offenders).toEqual([]);
  });

  it('a name core does not have is refused when the route is defined', () => {
    for (const bad of ['admin', 'users:read', 'mtp:poll', '', 'people:Read']) { // vocabulary-allow: the retired name, quoted to refuse it
      expect(() => requirePermission(bad as never)).toThrow(/not a Helios permission/);
    }
  });

  it('an unknown caller kind is refused when the route is defined', () => {
    expect(() => requirePermission('admin:full', { from: 'anyone' as never })).toThrow(/unknown caller kind/);
  });
});
