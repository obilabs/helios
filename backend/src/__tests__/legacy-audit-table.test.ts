/**
 * The old `audit_logs` table (user_id, action, resource, ...) is gone.
 *
 * Every audit write goes through services/security-audit.service.ts into
 * security_audit_logs, the log the Audit log page reads. Nothing writes or
 * reads the old table, a fresh install does not create it, and migration 132
 * removes it from an existing database. The name is kept free for the shared
 * audit log from @obilabs/core.
 */
import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendSrc = path.join(here, '..');
const repo = path.join(here, '..', '..', '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(full));
    } else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

describe('the old audit_logs table', () => {
  it('no code writes or reads it', () => {
    const uses = /\b(INSERT\s+INTO|FROM|JOIN|UPDATE|DELETE\s+FROM)\s+(public\.)?audit_logs\b(?!_)/i;
    const offenders = sourceFiles(backendSrc)
      .filter((f) => uses.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(backendSrc, f));
    expect(offenders).toEqual([]);
  });

  it('a fresh install does not create it', () => {
    const seed = fs.readFileSync(path.join(repo, 'database', 'schema_organization.sql'), 'utf8');
    expect(seed).not.toMatch(/CREATE TABLE public\.audit_logs\s*\(/);
  });

  it('a migration removes it from an existing database, and only the old shape', () => {
    const dir = path.join(repo, 'backend', 'database', 'migrations');
    const drop = fs.readdirSync(dir).find((f) => /^\d+_drop_legacy_audit_logs\.sql$/.test(f));
    expect(drop).toBeDefined();
    const sql = fs.readFileSync(path.join(dir, drop!), 'utf8');
    expect(sql).toMatch(/DROP TABLE public\.audit_logs/);
    expect(sql).toMatch(/column_name = 'user_id'/);
  });

  it('the start-up health check no longer asks for it', () => {
    const init = fs.readFileSync(path.join(backendSrc, 'database', 'init.ts'), 'utf8');
    const required = /requiredTables = \[([^\]]*)\]/.exec(init);
    expect(required).not.toBeNull();
    expect(required![1]).not.toMatch(/'audit_logs'/);
    expect(required![1]).toMatch(/'security_audit_logs'/);
  });
});
