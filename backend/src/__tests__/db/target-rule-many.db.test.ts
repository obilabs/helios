/**
 * The target rule asked about many identifiers at once (targetFactsOfEach and
 * peopleNamedByEach in lib/account-guard.ts) answers for each exactly what it
 * answers when asked about that one alone: the same people, in the same order,
 * with the same facts.
 *
 * The directories are random, made so that people share addresses and ids in
 * every place Helios reads one: a Helios address, a Google Workspace or
 * Microsoft 365 account, its aliases and proxy addresses. The seed is fixed.
 *
 * Real database (CI "Seed Schema Contract" job); skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database. Every directory is written in
 * a transaction that is rolled back.
 */
import { afterAll, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(180_000);

const { db } = await import('../../database/connection.js');
const { decideTarget, peopleNamed, peopleNamedByEach, targetFacts, targetFactsOfEach } = await import('../../lib/account-guard.js');

let seed = 20261230;
const below = (n: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor((seed / 2147483648) * n);
};
const pick = <T>(from: T[]): T => from[below(from.length)]!;
const chance = (percent: number): boolean => below(100) < percent;

/** An organization of `size` people who share about `shared` addresses. Returns its accounts and every name to ask about. */
async function directory(client: PoolClient, size: number, shared: number): Promise<{ accounts: string[]; names: string[] }> {
  const org = randomUUID();
  const domain = `many-${org.slice(0, 8)}.example`;
  await client.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Many', $2)`, [org, domain]);
  await client.query('SELECT core_create_built_in_roles($1)', [org]);
  const provider = (await client.query(`SELECT id FROM sign_in_providers WHERE organization_id = $1 AND kind = 'password'`, [org])).rows[0].id;
  const lead = (await client.query(`INSERT INTO roles (organization_id, name) VALUES ($1, 'Site lead') RETURNING id`, [org])).rows[0].id;
  await client.query(`INSERT INTO role_permissions (role_id, permission) VALUES ($1, 'admin:full')`, [lead]);
  const roles = new Map((await client.query('SELECT name, id FROM roles WHERE organization_id = $1', [org])).rows.map((r) => [r.name, r.id]));
  // Written as a restore writes them: also what the checks on a change would not let through.
  await client.query('SET LOCAL session_replication_role = replica');

  const names = new Set(['', ' ', '7', '%', 'nobody@elsewhere.example', "o'neill@elsewhere.example", randomUUID()]);
  const known = <T extends string | null>(name: T): T => { if (name) names.add(name); return name; };
  const address = (): string => { const a = `n${below(shared)}@${domain}`; return known(chance(30) ? a.toUpperCase() : a); };
  const taken = new Set<string>();
  /** An address no one else of the same kind has. */
  const own = (kind: string, i: number): string => {
    const a = address();
    const free = !taken.has(kind + a.toLowerCase());
    taken.add(kind + a.toLowerCase());
    return free ? a : known(`${kind}${i}@${domain}`);
  };
  const list = (): unknown => pick<unknown>([undefined, null, 'text', [], [address()], [address(), address(), null], [address(), 7]]);

  const accounts: string[] = [];
  for (let i = 0; i < size; i++) {
    const id = known(randomUUID());
    const deleted = chance(10) ? new Date() : null;
    await client.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email, deleted_at) VALUES ($1, $2, 'staff', 'P', 'T', $3, $4)`,
      [id, org, chance(5) ? null : own('person', i), deleted]);
    if (chance(80)) {
      const account = randomUUID();
      const status = deleted ? 'deleted' : pick(['active', 'active', 'active', 'suspended', 'locked']);
      await client.query(
        `INSERT INTO accounts (id, organization_id, person_id, email, name, status, sign_in_provider_id, deleted_at, suspended_at, suspended_reason, locked_at)
         VALUES ($1, $2, $3, $4, 'P', $5::text, $6, CASE WHEN $5 = 'deleted' THEN now() END, CASE WHEN $5 = 'suspended' THEN now() END,
                 CASE WHEN $5 = 'suspended' THEN 'test' END, CASE WHEN $5 = 'locked' THEN now() END)`,
        [account, org, id, own('account', i), status, provider]);
      accounts.push(account);
      const held = new Set([roles.get(pick(['owner', 'admin', 'member', 'member', 'technician', 'recovery', 'Site lead', 'none'])), chance(10) ? lead : undefined]);
      for (const role of held) if (role) await client.query('INSERT INTO account_roles (account_id, role_id) VALUES ($1, $2)', [account, role]);
    }
    for (const google of [true, false]) {
      if (chance(30)) continue;
      const externalId = known(google ? `1${String(below(1e9)).padStart(20, '0')}` : chance(10) ? own('microsoft', i) : randomUUID());
      await client.query(
        `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, $3, $4, $5)`,
        [org, chance(5) ? null : id, google ? 'google_workspace' : 'microsoft_365', externalId, chance(10) ? null : address()]);
      if (chance(15)) continue;
      const row = google
        ? await client.query(`INSERT INTO gw_synced_users (organization_id, google_id, email, raw_data) VALUES ($1, $2, $3, $4) RETURNING id`,
          [org, externalId, address(), JSON.stringify({ aliases: list(), nonEditableAliases: list() })])
        : await client.query(`INSERT INTO ms_synced_users (organization_id, ms_id, upn, email, raw_data) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [org, chance(30) ? externalId.toUpperCase() : externalId, address(), chance(20) ? null : address(),
            JSON.stringify({ proxyAddresses: pick<unknown>([undefined, 'text', [`SMTP:${address()}`, `smtp:${address()}`], [address(), null]]) })]);
      known(row.rows[0].id);
    }
  }
  // The same id written in the other ways it is read, and an address with space around it.
  for (const name of [...names]) {
    if (/^[0-9a-f-]{36}$/.test(name)) names.add(`{${name.toUpperCase()}}`).add(name.replaceAll('-', ''));
    else if (chance(20)) names.add(` ${name} `);
  }
  return { accounts, names: [...names] };
}

run('The target rule asked about many identifiers at once (real database)', () => {
  afterAll(async () => { await db.close(); });

  it.each([[12, 10], [20, 15], [25, 35]])('%i people sharing %i addresses: each is answered as it is alone', async (size, shared) => {
    const client = await db.getClient();
    const seen = new Set<string>();
    let namesSeveral = 0;
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL jit = off');
      const { accounts, names } = await directory(client, size, shared);
      for (const [turn, actor] of [pick(accounts), pick(accounts), pick(accounts), randomUUID()].entries()) {
        const together = await targetFactsOfEach(actor, names, client);
        expect(together).toHaveLength(names.length);
        for (const [i, name] of names.entries()) {
          // One question at a time is slow: all of them for the first actor, a third for the others.
          if (turn > 0 && i % 3 !== turn - 1) continue;
          const alone = await targetFacts(actor, name, client);
          expect([name, together[i]]).toEqual([name, alone]);
          if (alone.length > 1) namesSeveral++;
          seen.add(decideTarget(alone, { removesAccess: true }).code ?? 'allowed');
        }
        const groups = Array.from({ length: 15 }, () => Array.from({ length: below(6) }, () => pick(names)));
        const byGroup = await peopleNamedByEach(actor, groups, client);
        for (const [i, group] of groups.entries()) expect(byGroup[i]).toEqual(await peopleNamed(actor, group, client));
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    // The directory was one that puts the rule to work.
    expect(namesSeveral).toBeGreaterThan(20);
    expect(seen.size).toBeGreaterThan(2);
  });

  it('no names, or no actor: nobody', async () => {
    expect(await targetFactsOfEach(randomUUID(), [])).toEqual([]);
    expect(await targetFactsOfEach('', ['a@b.example'])).toEqual([[]]);
    expect(await peopleNamedByEach(randomUUID(), [[], ['']])).toEqual([[], []]);
  });
});
