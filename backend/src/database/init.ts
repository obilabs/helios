import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { applyCoreSql } from '@obilabs/core/db';
import { db } from './connection.js';
import { logger } from '../utils/logger.js';
import { assertSchemaCurrent } from './schema-check.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** The record of database/init.sql in schema_migrations. */
export const INIT_VERSION = 'helios/init';

/** A migration's record in schema_migrations: helios/<file name>. */
export function migrationVersion(file: string): string {
  return `helios/${file}`;
}

/**
 * backend/database: /app/database in the Docker images (both Dockerfiles copy
 * backend/database there), else beside src/ or dist/. DATABASE_DIR overrides.
 */
export function databaseDir(): string {
  const override = process.env['DATABASE_DIR'];
  if (override && fs.existsSync(override)) return override;
  if (fs.existsSync('/app/database/init.sql')) return '/app/database';
  return path.join(__dirname, '..', '..', 'database');
}

/**
 * The schema, in order:
 *   1. the @obilabs/core SQL (organizations, people, accounts, roles, the
 *      sign-in tables, ...), recorded as core/NNN; idempotent, so it runs on
 *      every start;
 *   2. backend/database/init.sql, Helios's own tables, once (helios/init);
 *   3. each backend/database/migrations/*.sql not yet recorded, in name order.
 * Each step commits with its record, so a failure never leaves a file
 * recorded but unapplied. A failure stops start-up.
 */
export async function prepareSchema(): Promise<void> {
  const client = await db.getClient();
  try {
    const legacy = await client.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'organization_users'", // vocabulary-allow: the retired table, looked for to detect an old install
    );
    if (legacy.rowCount) {
      throw new Error(
        'This database was made by a Helios release before the move to @obilabs/core. ' +
          'Helios starts from an empty database now; see docs/UPGRADING.md.',
      );
    }

    const core = await applyCoreSql(client);
    if (core.length) logger.info('Core SQL applied', { versions: core });

    const dir = databaseDir();
    const done = new Set<string>(
      (await client.query("SELECT version FROM schema_migrations WHERE version LIKE 'helios/%'")).rows.map(
        (r: { version: string }) => r.version,
      ),
    );

    const steps: Array<{ version: string; file: string }> = [];
    if (!done.has(INIT_VERSION)) steps.push({ version: INIT_VERSION, file: path.join(dir, 'init.sql') });
    const migrationsDir = path.join(dir, 'migrations');
    if (fs.existsSync(migrationsDir)) {
      for (const file of fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
        if (!done.has(migrationVersion(file))) steps.push({ version: migrationVersion(file), file: path.join(migrationsDir, file) });
      }
    }

    for (const step of steps) {
      logger.info(`Applying ${step.version}`);
      await client.query('BEGIN');
      try {
        await client.query(fs.readFileSync(step.file, 'utf8'));
        // init.sql (a pg_dump) empties search_path for its session.
        await client.query('SET search_path TO public');
        await client.query('INSERT INTO public.schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING', [step.version]);
        await client.query('COMMIT');
      } catch (error: any) {
        await client.query('ROLLBACK');
        logger.error(`Schema step failed: ${step.version}`, { error: error?.message });
        throw error;
      }
    }

    await assertSchemaCurrent(client);
  } finally {
    // init.sql sets search_path for its own session (pg_dump's header): this
    // connection is not given back to the pool.
    client.release(true);
  }
}

export class DatabaseInitializer {
  public async isPlatformSetupComplete(): Promise<boolean> {
    try {
      const result = await db.query(
        'SELECT setup_completed_at FROM organizations ORDER BY created_at ASC LIMIT 1',
      );
      return !!result.rows[0]?.setup_completed_at;
    } catch (error) {
      logger.error('Failed to check platform setup status', error);
      return false;
    }
  }
}

export const dbInitializer = new DatabaseInitializer();
