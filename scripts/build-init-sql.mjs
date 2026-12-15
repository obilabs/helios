#!/usr/bin/env node
/**
 * Rebuilds backend/database/init.sql from a schema-only dump of a database that has
 * the @obilabs/core SQL and Helios's own schema applied.
 *
 *   pg_dump --schema-only --no-owner --no-privileges --exclude-schema=pgboss "$DB" \
 *     | node scripts/build-init-sql.mjs
 *
 * init.sql holds Helios's tables only. The core tables, functions and triggers
 * are applied first by the backend at start-up (backend/src/database/init.ts, applyCoreSql), so this drops
 * every dump object that belongs to core: the core tables (with their
 * indexes, constraints and triggers) and the functions and sequences the core
 * SQL files create. A foreign key from a Helios table to a core table stays.
 *
 * Everything in init.sql above the "BEGIN DUMP" marker and below the
 * "END DUMP" marker (header, seed rows) is kept as it is.
 *
 * The output depends only on the schema: the lines pg_dump writes that
 * change from run to run or between pg_dump builds (the \restrict /
 * \unrestrict key, "Dumped from/by" versions) are left out.
 *
 *   ... | node scripts/build-init-sql.mjs --check
 * writes nothing and exits 1 if init.sql differs from what it would write
 * (CI: the committed init.sql is exactly the regenerated one).
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const initPath = join(root, 'backend', 'database', 'init.sql')
const BEGIN = '-- ======== BEGIN DUMP (scripts/build-init-sql.mjs) ========'
const END = '-- ======== END DUMP ========'

const require = createRequire(join(root, 'backend', 'package.json'))
const coreSqlDir = join(dirname(require.resolve('@obilabs/core/package.json')), 'sql', 'core')
const coreSql = readdirSync(coreSqlDir).filter(f => f.endsWith('.sql')).sort()
  .map(f => readFileSync(join(coreSqlDir, f), 'utf8')).join('\n')

const coreTables = new Set([...coreSql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)].map(m => m[1]))
const coreFunctions = new Set([...coreSql.matchAll(/CREATE OR REPLACE FUNCTION (\w+)/g)].map(m => m[1]))
const coreSequences = new Set([...coreSql.matchAll(/CREATE SEQUENCE IF NOT EXISTS (\w+)/g)].map(m => m[1]))

const check = process.argv.includes('--check')
const dump = readFileSync(0, 'utf8').replace(/\r\n/g, '\n')
  .split('\n')
  .filter(l => !/^\\(un)?restrict /.test(l) && !/^-- Dumped (from database|by pg_dump) version /.test(l))
  .join('\n')

// pg_dump writes each object as a block that starts with
//   --
//   -- Name: <name>; Type: <TYPE>; Schema: public; Owner: -
//   --
const parts = dump.split(/\n(?=--\n-- (?:Name|Data for Name): )/)
const kept = []
const dropped = []
for (const part of parts) {
  const head = part.match(/^--\n-- Name: (.+?); Type: ([A-Z ]+); Schema: /)
  if (!head) {
    kept.push(part)
    continue
  }
  const [, name, type] = head
  const first = name.split(/[ (]/)[0].replace(/"/g, '')
  let core = false
  if (type === 'FUNCTION') core = coreFunctions.has(first)
  else if (type === 'SEQUENCE' || type === 'SEQUENCE OWNED BY' || type === 'SEQUENCE SET') core = coreSequences.has(first)
  else if (type === 'INDEX') {
    // Named by the index; the table is in the statement.
    const on = part.match(/ ON (?:ONLY )?public\.("?)(\w+)\1/)
    core = !!on && coreTables.has(on[2])
  } else if (['TABLE', 'CONSTRAINT', 'TRIGGER', 'DEFAULT', 'COMMENT'].includes(type)) {
    // "<table> <object>" for indexes, constraints, triggers and defaults.
    core = coreTables.has(first)
    if (type === 'COMMENT') core = core || coreFunctions.has(first)
  } else if (type === 'FK CONSTRAINT' || type === 'CHECK CONSTRAINT') {
    // pg_dump writes a NOT VALID check (core's accounts_email_format) as
    // its own "CHECK CONSTRAINT" block after the tables.
    core = coreTables.has(first)
  }
  if (core) dropped.push(`${type} ${name}`)
  else kept.push(part)
}

const body = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
const current = readFileSync(initPath, 'utf8').replace(/\r\n/g, '\n')
const b = current.indexOf(BEGIN)
const e = current.indexOf(END)
if (b < 0 || e < 0 || e < b) {
  console.error(`backend/database/init.sql has no "${BEGIN}" ... "${END}" markers`)
  process.exit(1)
}
const next = `${current.slice(0, b + BEGIN.length)}\n\n${body}\n\n${current.slice(e)}`
if (check) {
  if (next !== current) {
    const a = current.split('\n')
    const n = next.split('\n')
    let i = 0
    while (i < a.length && a[i] === n[i]) i++
    console.error(`backend/database/init.sql is not what the schema regenerates (first difference at line ${i + 1}):`)
    console.error(`  committed:   ${a[i] ?? '(end of file)'}`)
    console.error(`  regenerated: ${n[i] ?? '(end of file)'}`)
    console.error('Rebuild it: see database/README.md.')
    process.exit(1)
  }
  console.error('init.sql matches the regenerated schema')
  process.exit(0)
}
writeFileSync(initPath, next)
console.error(`init.sql rebuilt: kept ${kept.length} dump blocks, dropped ${dropped.length} core objects`)
