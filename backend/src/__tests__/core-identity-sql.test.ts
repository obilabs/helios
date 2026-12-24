/**
 * People, accounts and sign-in live in the @obilabs/core tables. The tables
 * they replaced are gone, so no backend SQL may name them again:
 *   - organization_users (people + accounts, read through person_directory); vocabulary-allow: the retired table, quoted to check it is gone
 *   - contacts (people with person_type 'contact');
 *   - user_id on the sign-in tables (core names it account_id).
 * Nor may the backend hard-delete a person or an account, or sign someone
 * out by deleting session rows: core keeps them, and ends sessions itself.
 */
import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|js|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
  }
  return out;
}

/** Lines of the backend that match, as "file:line". Comments are skipped. */
function findings(pattern: RegExp): string[] {
  const hits: string[] = [];
  for (const file of sourceFiles(src)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const code = line.trim();
      if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;
      if (pattern.test(line)) hits.push(`${path.relative(src, file)}:${i + 1}`);
    });
  }
  return hits;
}

describe('backend SQL uses the core identity tables', () => {
  it('never names organization_users', () => { // vocabulary-allow: the retired table, quoted to check it is gone
    // database/init.ts names it once: start-up refuses a database made before
    // the move to @obilabs/core.
    expect(findings(/\borganization_users\b/).filter((hit) => !/^database[\\/]init\.ts:/.test(hit))).toEqual([]);
  });

  it('never reads or writes a contacts table', () => {
    expect(findings(/\b(FROM|JOIN|INTO|UPDATE|TABLE)\s+contacts\b/i)).toEqual([]);
  });

  it('names the sign-in tables\' owner account_id, never user_id', () => {
    expect(findings(/\b(auth_sessions|auth_accounts|two_factor|passkeys)\b.*\buser_id\b/)).toEqual([]);
    // Training progress is not a sign-in table: its column is user_id, and the route names its old field to refuse it.
    expect(findings(/\buserId:\s*'user_id'/).filter((hit) => !/^routes[\\/]training\.routes\.ts:/.test(hit))).toEqual([]);
  });

  it('never hard-deletes a person or an account', () => {
    expect(findings(/DELETE\s+FROM\s+(people|accounts)\b/i)).toEqual([]);
  });

  it('ends sessions through core instead of deleting them', () => {
    expect(findings(/DELETE\s+FROM\s+auth_sessions\b/i)).toEqual([]);
  });
});
