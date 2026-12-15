import { execFileSync } from 'node:child_process';

/**
 * Reset the Helios database to a *fresh-install* state (no organization, no
 * admin) so the first-run setup wizard is served.
 *
 * Why `docker exec` and not a `pg` client?
 *   Postgres is deliberately NOT published to the host in the Helios compose
 *   stack (see docker-compose.yml: "NO ports exposed - internal only"). The
 *   only reliable way to drive SQL from a host-side test process is to run
 *   psql *inside* the postgres container.
 *
 * Safety:
 *   The default container name is the ISOLATED e2e stack's postgres
 *   (`helios_e2e_postgres`, created by e2e/docker-compose.e2e.yml), never the
 *   dev stack's `helios_postgres`. This helper drops the schema, so
 *   defaulting to the throwaway container keeps a developer's real dev/live DB
 *   safe. Override with HELIOS_E2E_PG_CONTAINER only if you know what you are
 *   dropping.
 */

const CONTAINER = process.env.HELIOS_E2E_PG_CONTAINER || 'helios_e2e_postgres';
const DB_NAME = process.env.HELIOS_E2E_DB_NAME || 'helios';
const DB_USER = process.env.HELIOS_E2E_DB_USER || 'postgres';

const BACKEND = process.env.HELIOS_E2E_BACKEND_CONTAINER || 'helios_e2e_backend';

// The schema comes from @obilabs/core plus Helios's init.sql, applied by the
// backend at start-up. Core keeps an append-only audit log and never lets a
// person be hard-deleted, so the data cannot be truncated away: a reset drops
// the schema and restarts the backend, which builds it again, exactly as on a
// fresh `docker compose up`.
const RESET_SQL = 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;';

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function restartBackend(): void {
  execFileSync('docker', ['restart', BACKEND], { stdio: 'ignore' });
  for (let i = 0; i < 120; i++) {
    const status = execFileSync('docker', ['inspect', '--format', '{{.State.Health.Status}}', BACKEND], {
      encoding: 'utf-8',
    }).trim();
    if (status === 'healthy') return;
    sleep(1000);
  }
  throw new Error(`The backend (${BACKEND}) did not become healthy after the reset.`);
}

function runPsql(sql: string, tuplesOnly = false): string {
  const args = ['exec', '-i', CONTAINER, 'psql', '-U', DB_USER, '-d', DB_NAME, '-v', 'ON_ERROR_STOP=1'];
  if (tuplesOnly) args.push('-tA');
  args.push('-c', sql);

  try {
    return execFileSync('docker', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    const stderr = (err as { stderr?: Buffer | string })?.stderr?.toString?.() ?? '';
    throw new Error(
      `Failed to reset the Helios DB via \`docker exec ${CONTAINER} psql\`.\n` +
        `Is the e2e stack up? Start it with:  npm run e2e:up\n` +
        `container=${CONTAINER} db=${DB_NAME} user=${DB_USER}\n` +
        (stderr ? `psql stderr:\n${stderr}` : String(err)),
    );
  }
}

/**
 * Truncate org/admin/auth data and assert it actually happened. Throws loudly
 * rather than letting the first-run tests flake against a populated DB.
 */
export function resetHeliosDatabase(): void {
  // A freshly started stack is already in that state.
  if (runPsql('SELECT COUNT(*) FROM organizations;', true).trim() !== '0') {
    runPsql(RESET_SQL);
    restartBackend();
  }

  const orgCount = runPsql('SELECT COUNT(*) FROM organizations;', true).trim();
  if (orgCount !== '0') {
    throw new Error(
      `DB reset ran but organizations count is "${orgCount}", expected "0". ` +
        `Refusing to run first-run/setup-wizard tests against a non-empty DB.`,
    );
  }
}
