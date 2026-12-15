/**
 * The old `audit_logs` table (user_id, action, resource, ...) is gone.
 *
 * Every audit write goes through services/security-audit.service.ts into
 * security_audit_logs, the log the Audit log page reads. Nothing in Helios
 * writes or reads a table of that name, and Helios's schema does not create
 * one: the name belongs to the shared audit log from @obilabs/core.
 */
import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendSrc = path.join(here, '..');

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

  it('the Helios schema does not create it (core does)', () => {
    const schema = fs.readFileSync(path.join(here, '..', '..', 'database', 'init.sql'), 'utf8');
    expect(schema).not.toMatch(/CREATE TABLE (public\.)?audit_logs\s*\(/);
  });
});
