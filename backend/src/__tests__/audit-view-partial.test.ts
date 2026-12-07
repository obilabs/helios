/**
 * The newest definition of the audit view keeps "partial" as its own result.
 *
 * The view folded partial into success, so the Audit log page listed a run
 * with failed steps as Success. This reads the migration files: the last one
 * that defines the view must not map partial to success, and must keep the
 * column list the page's queries depend on.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'database', 'migrations');

function definitions(): { file: string; sql: string }[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((file) => ({ file, sql: readFileSync(join(dir, file), 'utf8') }))
    .filter(({ sql }) => /CREATE OR REPLACE VIEW audit_logs_unified\b/.test(sql));
}

/** The CREATE VIEW statement itself, without comments. */
const statement = (sql: string): string =>
  sql.slice(sql.search(/CREATE OR REPLACE VIEW audit_logs_unified\b/)).replace(/--.*$/gm, '');

/** The view's column names: the first SELECT lists them bare. */
const columns = (sql: string): string[] => {
  const first = statement(sql).match(/SELECT([\s\S]*?)FROM activity_logs/i);
  return first ? first[1].split(',').map((c) => c.trim()).filter(Boolean) : [];
};

describe('audit_logs_unified', () => {
  it('has a newer definition than the one that folded partial into success', () => {
    const defs = definitions();
    expect(defs.length).toBeGreaterThanOrEqual(2);
    expect(statement(defs[0].sql)).toMatch(/WHEN 'partial' THEN 'success'/);
  });

  it('the newest definition does not turn partial into success', () => {
    const newest = definitions().at(-1)!;
    expect(statement(newest.sql)).not.toMatch(/WHEN 'partial'/);
    expect(statement(newest.sql)).toMatch(/WHEN 'blocked' THEN 'denied'/);
  });

  it('the newest definition keeps the same columns in the same order', () => {
    const defs = definitions();
    const first = columns(defs[0].sql);
    expect(first.length).toBeGreaterThan(5);
    expect(columns(defs.at(-1)!.sql)).toEqual(first);
  });
});
