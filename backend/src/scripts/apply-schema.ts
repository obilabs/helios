/**
 * Applies the Helios schema to the database in DB_HOST/DB_NAME/...: the
 * @obilabs/core SQL, then backend/database/init.sql, then any newer migration.
 * The same steps the backend runs at start-up (database/init.ts); CI uses
 * this to build the schema it checks.
 *
 *   npx tsx src/scripts/apply-schema.ts
 */
import { prepareSchema } from '../database/init.js';
import { db } from '../database/connection.js';

try {
  await prepareSchema();
  console.log('Schema applied');
} catch (error) {
  console.error('Schema failed:', (error as Error).message);
  process.exitCode = 1;
} finally {
  await db.close();
}
