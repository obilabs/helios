/**
 * The target rule's query stays cheap to plan in a large organization
 * (lib/account-guard.ts, FACTS_SQL). It is asked by every guarded route and
 * every proxied change. When the planner expects it to cost more than
 * `jit_above_cost`, Postgres compiles it on every call, which takes longer
 * than running it. The planner's estimate depends on the size of the tables,
 * not on how busy the machine is, so that is what is held here. The estimate
 * does not see what a function costs to call, so the calls are counted too.
 *
 * Real database (CI "Seed Schema Contract" job); skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database. The 5,000 people are written
 * in a transaction that is rolled back.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(180_000);

const { db } = await import('../../database/connection.js');
const { FACTS_SQL, LINKED_SQL, checkTarget, linkedAccounts } = await import('../../lib/account-guard.js');

const PEOPLE = 5000;
const BY_ORGANIZATION = ['people', 'accounts', 'platform_accounts', 'gw_synced_users', 'ms_synced_users'];
const TABLES = [...BY_ORGANIZATION, 'account_roles'].join(', ');
const org = randomUUID();
const domain = `cost-${org.slice(0, 8)}.example`;

run('The target rule in an organization of 5,000 people (real database)', () => {
  let client: PoolClient;
  const idOf = async (n: number): Promise<string> =>
    (await client.query('SELECT id FROM people WHERE organization_id = $1 AND email = $2', [org, `person${n}@${domain}`])).rows[0].id;

  beforeAll(async () => {
    client = await db.getClient();
    await client.query('BEGIN');
    await client.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Cost', $2)`, [org, domain]);
    await client.query('SELECT core_create_built_in_roles($1)', [org]);
    // Written as a restore writes them: no triggers, for speed.
    await client.query(`SET LOCAL session_replication_role = replica`);
    await client.query(
      `CREATE TEMP TABLE seed ON COMMIT DROP AS
         SELECT gen_random_uuid() AS id, n, 'person' || n || '@' || $1::text AS email, $1::text AS domain,
                (100000000000000000000::numeric + n)::text AS google_id, gen_random_uuid()::text AS microsoft_id
           FROM generate_series(1, ${PEOPLE}) n`, [domain]);
    const seed = (sql: string) => client.query(sql.replaceAll(':org', `'${org}'::uuid`));
    await seed(`INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
                SELECT id, :org, 'staff', 'Person', n::text, email FROM seed`);
    await seed(`INSERT INTO accounts (id, organization_id, person_id, email, name, status, sign_in_provider_id)
                SELECT s.id, :org, s.id, s.email, 'Person ' || n, 'active', p.id
                  FROM seed s JOIN sign_in_providers p ON p.organization_id = :org AND p.kind = 'password'`);
    await seed(`INSERT INTO account_roles (account_id, role_id)
                SELECT s.id, r.id FROM seed s JOIN roles r ON r.organization_id = :org AND r.is_built_in
                   AND r.name = CASE WHEN s.n = 1 THEN 'owner' WHEN s.n = 2 THEN 'admin' ELSE 'member' END`);
    await seed(`INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email)
                SELECT :org, id, 'google_workspace', google_id, email FROM seed
                UNION ALL SELECT :org, id, 'microsoft_365', microsoft_id, email FROM seed WHERE n % 2 = 0`);
    await seed(`INSERT INTO gw_synced_users (organization_id, google_id, email, raw_data)
                SELECT :org, google_id, email, jsonb_build_object('aliases', jsonb_build_array('alias' || n || '@' || domain)) FROM seed`);
    await seed(`INSERT INTO ms_synced_users (organization_id, ms_id, upn, email, raw_data)
                SELECT :org, microsoft_id, 'upn' || n || '@' || domain, email,
                       jsonb_build_object('proxyAddresses', jsonb_build_array('smtp:proxy' || n || '@' || domain)) FROM seed WHERE n % 2 = 0`);
    // A server has one organization, and it owns every row. This database may
    // hold other suites' small ones, which would make the planner expect less.
    for (const table of BY_ORGANIZATION) {
      await client.query(`ALTER TABLE ${table} ALTER COLUMN organization_id SET (n_distinct = 1)`);
    }
    await client.query(`ANALYZE ${TABLES}`);
  });

  afterAll(async () => {
    await client.query('ROLLBACK');
    // The row counts ANALYZE noted are not rolled back with the rows.
    await client.query(`ANALYZE ${TABLES}`);
    client.release();
    await db.close();
  });

  it('is expected to cost less than the point where Postgres compiles a query on every call', async () => {
    // Postgres 16's own default, whatever this server is set to.
    const compiledAbove = Number((await client.query(`SELECT boot_val FROM pg_settings WHERE name = 'jit_above_cost'`)).rows[0].boot_val);
    const actor = await idOf(2);
    const member = await idOf(4000);
    for (const [key, id] of [[`person4000@${domain}`, null], [`alias4000@${domain}`, null], ['nobody@elsewhere.example', null], [member, member]]) {
      const plan = await client.query(`EXPLAIN (FORMAT JSON) ${FACTS_SQL}`, [actor, key, id]);
      expect(plan.rows[0]['QUERY PLAN'][0].Plan['Total Cost']).toBeLessThan(compiledAbove / 2);
    }
  });

  it('asks about the roles of a few accounts, not of every one', async () => {
    const [admin, member] = [await idOf(2), await idOf(4000)];
    await client.query(`SET LOCAL track_functions = 'all'`);
    const calls = async (): Promise<number> => Number(
      (await client.query('SELECT COALESCE(sum(calls), 0) AS calls FROM pg_stat_xact_user_functions')).rows[0].calls);
    for (const key of [`person4000@${domain}`, `alias4000@${domain}`, 'nobody@elsewhere.example', member]) {
      const earlier = await calls();
      await checkTarget(admin, key, { removesAccess: true }, client);
      expect((await calls()) - earlier).toBeLessThan(PEOPLE / 50);
    }
    expect(await calls()).toBeGreaterThan(0); // they are being counted
  });

  it('answers as it does in a small one', async () => {
    const [owner, admin, member] = [await idOf(1), await idOf(2), await idOf(4000)];
    for (const name of ['person', 'alias', 'upn', 'proxy']) {
      expect(await checkTarget(admin, `${name}4000@${domain}`, { removesAccess: true }, client)).toEqual({ ok: true, personId: member });
    }
    expect(await checkTarget(admin, `alias1@${domain}`, {}, client)).toMatchObject({ code: 'owner_only', personId: owner });
    expect(await checkTarget(owner, owner, { removesAccess: true }, client)).toMatchObject({ code: 'last_owner' });
    expect(await checkTarget(owner, admin, { removesAccess: true }, client)).toMatchObject({ ok: true });
    expect(await checkTarget(admin, 'nobody@elsewhere.example', {}, client)).toMatchObject({ code: 'not_found', personId: null });
  });

  it('finding the linked account a name is for is held to the same, for two hundred names too', async () => {
    const compiledAbove = Number((await client.query(`SELECT boot_val FROM pg_settings WHERE name = 'jit_above_cost'`)).rows[0].boot_val);
    const others = Array.from({ length: 200 }, (_, i) => `nobody${i}@elsewhere.example`);
    for (const [source, names] of [['google_workspace', ['person4000', 'alias4000']], ['microsoft_365', ['upn4000']]] as const) {
      const id = (await client.query('SELECT external_id FROM platform_accounts WHERE organization_id = $1 AND source = $2 AND person_id = $3', [org, source, await idOf(4000)])).rows[0].external_id;
      const keys = [id, ...names.map((name) => `${name}@${domain}`)];
      expect(await linkedAccounts(org, source, [...others, ...keys.map((key) => key.toUpperCase())], client)).toEqual(new Map(keys.map((key) => [key, [id]])));
      for (const [asked, most] of [[[keys.at(-1)], compiledAbove / 2], [others, compiledAbove]]) {
        const plan = await client.query(`EXPLAIN (FORMAT JSON) ${LINKED_SQL}`, [org, source, asked]);
        expect(plan.rows[0]['QUERY PLAN'][0].Plan['Total Cost']).toBeLessThan(Number(most));
      }
    }
    // Microsoft finds an account by its sign-in name, not by another address.
    expect(await linkedAccounts(org, 'microsoft_365', [`proxy4000@${domain}`, `person4000@${domain}`], client)).toEqual(new Map());
  });
});
