/**
 * The start-up check that the database is this build's (database/init.ts
 * runs it after the schema steps). Kept apart from init.ts so a test can
 * load it without the core SQL loader.
 */

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * Objects Helios cannot run without, checked after the schema steps. A
 * database made by an earlier build records helios/init without them, and
 * Helios would then answer every audited change with a refusal. Before 1.0.0
 * there is no migration for that: start-up stops and says so.
 */
export const REQUIRED_OBJECTS: ReadonlyArray<{ kind: 'table' | 'view' | 'function'; name: string }> = [
  { kind: 'function', name: 'helios_audit_write' },
  { kind: 'function', name: 'helios_audit_review' },
  { kind: 'view', name: 'helios_audit_entries' },
  { kind: 'view', name: 'helios_audit_review_state' },
  { kind: 'table', name: 'helios_audit_reviews' },
  { kind: 'table', name: 'helios_erased_people' },
  { kind: 'table', name: 'helios_erased_names' },
  { kind: 'table', name: 'helios_erased_files' },
  { kind: 'table', name: 'helios_person_holds' },
];

/** Tables of an earlier audit design that this build does not use. */
export const RETIRED_TABLES = ['security_audit_logs']; // vocabulary-allow: the retired table, quoted to check it is gone

/** What the database lacks or still holds from an earlier build, or an empty list. */
export async function schemaProblems(client: Queryable): Promise<string[]> {
  const result = await client.query(
    `SELECT n.name, n.kind,
            CASE n.kind WHEN 'function' THEN EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
                                                     WHERE s.nspname = 'public' AND p.proname = n.name)
                        ELSE to_regclass('public.' || n.name) IS NOT NULL END AS present
       FROM jsonb_to_recordset($1::jsonb) AS n(name text, kind text)`,
    [JSON.stringify([
      ...REQUIRED_OBJECTS.map((o) => ({ name: o.name, kind: o.kind })),
      ...RETIRED_TABLES.map((name) => ({ name, kind: 'retired' })),
    ])],
  );
  return result.rows
    .filter((r) => (r.kind === 'retired' ? r.present : !r.present))
    .map((r) => (r.kind === 'retired' ? `${r.name} (from an earlier build)` : `${r.kind} ${r.name} missing`));
}

/** Stop start-up, saying why, when the database is not this build's. */
export async function assertSchemaCurrent(client: Queryable): Promise<void> {
  const problems = await schemaProblems(client);
  if (problems.length) {
    throw new Error(
      `This database was made by an earlier Helios build and lacks what this build needs (${problems.join('; ')}). ` +
        'Helios starts from an empty database before 1.0.0; see docs/UPGRADING.md.',
    );
  }
}
