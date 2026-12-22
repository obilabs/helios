/**
 * One writer for the audit log.
 *
 * Helios's audit trail is @obilabs/core's `audit_logs` (append-only,
 * hash-chained). Every row Helios writes goes through the database function
 * `helios_audit_write()`, called from services/security-audit.service.ts or
 * from the database functions that audit their own changes (group members,
 * through helios_group_audit). Review state is helios_audit_reviews.
 *
 * This test reads the source: nothing else inserts into audit_logs or calls
 * helios_audit_write, nothing updates or deletes audit rows, and the tables
 * the log replaced (activity_logs, security_audit_logs, the vocabulary-allow: the retired table, quoted to check it is gone
 * audit_logs_unified view, bulk_operation_audit, signature_permission_audit) vocabulary-allow: the retired table, quoted to check it is gone
 * are gone from the schema and from the code.
 */
import { describe, it, expect } from '@jest/globals';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, dirname, relative, sep } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..');
const INIT_SQL = readFileSync(join(SRC, '..', 'database', 'init.sql'), 'utf8');
const HELPER = ['services', 'security-audit.service.ts'].join(sep);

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

const SOURCES = tsFiles(SRC).map((f) => ({ file: relative(SRC, f), text: readFileSync(f, 'utf8') }));

/** Each CREATE FUNCTION in init.sql: its name and body. */
function sqlFunctions(): Array<{ name: string; body: string }> {
  const out: Array<{ name: string; body: string }> = [];
  const re = /CREATE FUNCTION public\.(\w+)\([\s\S]*?AS (\$\w*\$)([\s\S]*?)\2/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(INIT_SQL))) out.push({ name: m[1]!, body: m[3]! });
  return out;
}

const INSERTS_AUDIT = /INSERT\s+INTO\s+(?:public\.)?audit_logs\b/i;
const CHANGES_AUDIT = /\b(?:UPDATE\s+(?:public\.)?audit_logs\b|DELETE\s+FROM\s+(?:public\.)?audit_logs\b|TRUNCATE\s+(?:TABLE\s+)?(?:public\.)?audit_logs\b)/i;
const CALLS_WRITER = /helios_audit_write\s*\(/;
const REPLACED = /\b(?:activity_logs|security_audit_logs|audit_logs_unified|bulk_operation_audit|signature_permission_audit|verify_security_audit_chain|log_activity|calculate_audit_hash)\b/; // vocabulary-allow: the retired table, quoted to check it is gone

describe('The audit log has one writer', () => {
  it('no TypeScript inserts into audit_logs', () => {
    expect(SOURCES.filter((s) => INSERTS_AUDIT.test(s.text)).map((s) => s.file)).toEqual([]);
  });

  it('only the audit service calls helios_audit_write', () => {
    expect(SOURCES.filter((s) => CALLS_WRITER.test(s.text)).map((s) => s.file)).toEqual([HELPER]);
  });

  it('only helios_audit_write inserts into audit_logs in init.sql', () => {
    const inserting = sqlFunctions().filter((f) => INSERTS_AUDIT.test(f.body)).map((f) => f.name);
    expect(inserting).toEqual(['helios_audit_write']);
    // Outside any function body there is no insert either.
    const outside = INIT_SQL.replace(/AS (\$\w*\$)[\s\S]*?\1/g, '');
    expect(outside).not.toMatch(INSERTS_AUDIT);
  });

  it('the database functions write audit rows only through helios_group_audit', () => {
    const calling = sqlFunctions()
      .filter((f) => f.name !== 'helios_audit_write' && CALLS_WRITER.test(f.body))
      .map((f) => f.name);
    expect(calling).toEqual(['helios_group_audit']);
  });

  it('nothing updates, deletes or truncates audit rows', () => {
    expect(SOURCES.filter((s) => CHANGES_AUDIT.test(s.text)).map((s) => s.file)).toEqual([]);
    expect(sqlFunctions().filter((f) => CHANGES_AUDIT.test(f.body)).map((f) => f.name)).toEqual([]);
  });

  it('review state is written only by helios_audit_write (a flag) and helios_audit_review', () => {
    const writes = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:public\.)?helios_audit_reviews\b/i;
    expect(SOURCES.filter((s) => writes.test(s.text)).map((s) => s.file)).toEqual([]);
    expect(sqlFunctions().filter((f) => writes.test(f.body)).map((f) => f.name).sort())
      .toEqual(['helios_audit_review', 'helios_audit_write']);
  });

  it('the replaced audit tables are gone from the schema and the code', () => {
    expect(INIT_SQL).not.toMatch(REPLACED);
    // Only the start-up check names one, to refuse a database that still has it.
    expect(SOURCES.filter((s) => REPLACED.test(s.text)).map((s) => s.file))
      .toEqual([['database', 'schema-check.ts'].join(sep)]);
  });
});
