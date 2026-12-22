/**
 * Group membership changes in one place. A member is added, removed or
 * re-evaluated only through the database functions in init.sql
 * (helios_add_group_member, helios_remove_group_member and the functions
 * built on them), called from backend/src/lib/group-members.ts. Each writes
 * its audit row; a removal keeps the old row in the audit log.
 *
 * This test reads the source: only helios_remove_group_member deletes from
 * group_members in init.sql, only helios_add_group_member inserts into it,
 * and no TypeScript outside lib/group-members.ts writes to it.
 */
import { describe, it, expect } from '@jest/globals';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, dirname, relative, sep } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..');
const INIT_SQL = readFileSync(join(SRC, '..', 'database', 'init.sql'), 'utf8');

/** Each CREATE FUNCTION in init.sql: its name and body. */
function sqlFunctions(): Array<{ name: string; body: string }> {
  const out: Array<{ name: string; body: string }> = [];
  const re = /CREATE FUNCTION public\.(\w+)\([\s\S]*?AS (\$\w*\$)([\s\S]*?)\2/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(INIT_SQL))) out.push({ name: m[1]!, body: m[3]! });
  return out;
}

function tsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      files.push(...tsFiles(path));
    } else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) {
      files.push(path);
    }
  }
  return files;
}

const WRITES = /\b(?:DELETE\s+FROM|INSERT\s+INTO|UPDATE)\s+(?:public\.)?group_members\b/i;

describe('Group membership changes go through one place', () => {
  it('only helios_remove_group_member deletes from group_members', () => {
    const deleting = sqlFunctions()
      .filter((f) => /DELETE\s+FROM\s+(?:public\.)?group_members\b/i.test(f.body))
      .map((f) => f.name);
    expect(deleting).toEqual(['helios_remove_group_member']);
  });

  it('only helios_add_group_member inserts into group_members', () => {
    const inserting = sqlFunctions()
      .filter((f) => /INSERT\s+INTO\s+(?:public\.)?group_members\b/i.test(f.body))
      .map((f) => f.name);
    expect(inserting).toEqual(['helios_add_group_member']);
  });

  it('the removal writes group_member.remove with the old row', () => {
    const remove = sqlFunctions().find((f) => f.name === 'helios_remove_group_member');
    expect(remove).toBeDefined();
    expect(remove!.body).toMatch(/RETURNING/i);
    expect(remove!.body).toContain("'group_member.remove'");
  });

  it('no backend code outside lib/group-members.ts writes group_members', () => {
    const offenders = tsFiles(SRC)
      .filter((file) => !file.endsWith(`${sep}lib${sep}group-members.ts`))
      .filter((file) => WRITES.test(readFileSync(file, 'utf8')))
      .map((file) => relative(SRC, file));
    expect(offenders).toEqual([]);
  });

  it('lib/group-members.ts itself only calls the functions', () => {
    const lib = readFileSync(join(SRC, 'lib', 'group-members.ts'), 'utf8');
    expect(WRITES.test(lib)).toBe(false);
    for (const fn of ['helios_add_group_member', 'helios_remove_group_member', 'helios_sync_group_members',
      'helios_evaluate_group', 'helios_delete_group']) {
      expect(lib).toContain(fn);
    }
  });

  it('the old group tables are gone', () => {
    for (const table of ['access_groups', 'access_group_members', 'dynamic_group_rules']) { // vocabulary-allow: the retired table, quoted to check it is gone
      expect(INIT_SQL).not.toMatch(new RegExp(`CREATE TABLE public\\.${table}\\b`));
    }
    const code = tsFiles(SRC).filter((file) =>
      /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:public\.)?(?:access_groups|access_group_members|dynamic_group_rules)\b/i // vocabulary-allow: the retired table, quoted to check it is gone
        .test(readFileSync(file, 'utf8')));
    expect(code.map((f) => relative(SRC, f))).toEqual([]);
  });
});
