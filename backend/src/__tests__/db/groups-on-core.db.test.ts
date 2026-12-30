/**
 * Groups on core, against a real database (CI "Seed Schema Contract" job).
 * Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Membership changes go through lib/group-members.ts and the database
 * functions it calls: a removal leaves no row and its audit row keeps the
 * old one; a rule on department_id adds and removes; a sync from Google or
 * Microsoft 365 changes synced members only; an unknown rule field is
 * refused by the database; and the routes that change a member keep the
 * target rule.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `groups-${tag}.example`;

jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
        if (!id) return null;
        return { user: { id, email: `${id}@${domain}`, organizationId: org }, session: { token: `t-${id}` } };
      },
    },
  },
}));

const { db } = await import('../../database/connection.js');
const gm = await import('../../lib/group-members.js');

run('Groups on core (real database)', () => {
  const ids = { owner: '', admin: '', tech: '', ana: '', ben: '', cleo: '' };
  const dept = { sales: '', support: '' };
  const email = (name: string) => `${name}@${domain}`;
  let routes: Express;

  async function person(name: string, department_id: string | null = null, account = false): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email, department_id)
       VALUES ($1, $2, 'staff', $3, 'Test', $4, $5)`,
      [id, org, name, email(name), department_id],
    );
    if (account) {
      const { createAccount } = await import('../../lib/accounts.js');
      await createAccount({ personId: id, organizationId: org, email: email(name), status: 'active' });
    }
    return id;
  }

  async function group(name: string, extra: { source?: string; externalId?: string; dynamic?: boolean } = {}): Promise<string> {
    const r = await db.query(
      `INSERT INTO groups (organization_id, name, membership_type, external_source, external_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [org, `${name} ${tag}`, extra.dynamic ? 'dynamic' : 'assigned', extra.source ?? null, extra.externalId ?? null],
    );
    return r.rows[0].id;
  }

  const members = async (groupId: string) =>
    (await db.query(
      'SELECT person_id, membership_source FROM group_members WHERE group_id = $1 ORDER BY person_id', [groupId],
    )).rows as Array<{ person_id: string; membership_source: string }>;
  const audit = async (groupId: string, action: string) =>
    (await db.query(
      `SELECT action_category, changes_before, changes_after FROM audit_logs
        WHERE organization_id = $1 AND action = $2 AND target_id = $3 ORDER BY chain_seq`,
      [org, action, groupId],
    )).rows;
  const as = (who: string) => ({ Cookie: `session=${who}` });

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Groups test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    dept.sales = (await db.query(`INSERT INTO departments (organization_id, name) VALUES ($1, 'Sales') RETURNING id`, [org])).rows[0].id;
    dept.support = (await db.query(`INSERT INTO departments (organization_id, name) VALUES ($1, 'Support') RETURNING id`, [org])).rows[0].id;
    ids.owner = await person('owner', null, true);
    await bootstrapOwner(ids.owner, org);
    ids.admin = await person('admin', null, true);
    await setBuiltInRole(ids.admin, 'admin', ids.owner);
    ids.tech = await person('tech', null, true);
    await setBuiltInRole(ids.tech, 'technician', ids.admin);
    ids.ana = await person('ana', dept.sales);
    ids.ben = await person('ben', dept.support);
    ids.cleo = await person('cleo', dept.sales);

    const { default: router } = (await import('../../routes/access-groups.routes.js')) as { default: Router };
    routes = express();
    routes.use(express.json());
    routes.use('/r', router);
  });

  afterAll(async () => {
    await db.close();
  });

  it('a removal leaves no row and writes group_member.remove with the old row', async () => {
    const g = await group('Removal');
    await gm.addGroupMember({ groupId: g, personId: ids.ana, actorId: ids.admin });
    expect(await members(g)).toEqual([{ person_id: ids.ana, membership_source: 'assigned' }]);
    expect(await audit(g, 'group_member.add')).toHaveLength(1);

    await gm.removeGroupMember({ groupId: g, personId: ids.ana, actorId: ids.admin, context: { reason: 'left the team' } });
    expect(await members(g)).toEqual([]);
    const removed = await audit(g, 'group_member.remove');
    expect(removed).toHaveLength(1);
    expect(removed[0].changes_before).toMatchObject({ person_id: ids.ana, membership_source: 'assigned' });
    expect(removed[0].changes_after).toMatchObject({ _audit: { reason: 'left the team' } });
  });

  it('a rule on department_id adds and removes', async () => {
    const g = await group('Sales team', { dynamic: true });
    await db.query(
      `INSERT INTO group_rules (group_id, field, operator, value) VALUES ($1, 'department_id', 'equals', $2)`,
      [g, dept.sales],
    );
    const first = await gm.evaluateGroup({ groupId: g, actorId: null });
    expect(first.added).toBe(2);
    expect((await members(g)).map((m) => m.person_id).sort()).toEqual([ids.ana, ids.cleo].sort());
    expect((await members(g)).every((m) => m.membership_source === 'dynamic')).toBe(true);

    await db.query('UPDATE people SET department_id = $1 WHERE id = $2', [dept.support, ids.cleo]);
    await db.query('UPDATE people SET department_id = $1 WHERE id = $2', [dept.sales, ids.ben]);
    const second = await gm.evaluateGroup({ groupId: g, actorId: null });
    expect([second.added, second.removed]).toEqual([1, 1]);
    expect((await members(g)).map((m) => m.person_id).sort()).toEqual([ids.ana, ids.ben].sort());
    expect(await audit(g, 'group_member.remove')).toHaveLength(1);

    await db.query('UPDATE people SET department_id = $1 WHERE id = $2', [dept.sales, ids.cleo]);
    await db.query('UPDATE people SET department_id = $1 WHERE id = $2', [dept.support, ids.ben]);
  });

  it('each operator matches as the rule builder says', async () => {
    await db.query('UPDATE people SET reports_to_id = $2 WHERE id = $1', [ids.ben, ids.ana]);
    await db.query('UPDATE people SET reports_to_id = $2 WHERE id = $1', [ids.cleo, ids.ben]);
    const match = async (field: string, operator: string, value: string, caseSensitive = false, includeNested = false) => {
      const r = await db.query('SELECT helios_group_rule_matches($1, $2, $3, $4, $5, $6) AS ids',
        [org, field, operator, value, caseSensitive, includeNested]);
      const people = new Set<string>(r.rows[0].ids ?? []);
      return ['ana', 'ben', 'cleo'].filter((n) => people.has(ids[n as 'ana' | 'ben' | 'cleo']));
    };
    const ana = email('ana');
    expect(await match('email', 'equals', ana.toUpperCase())).toEqual(['ana']);
    expect(await match('email', 'equals', ana.toUpperCase(), true)).toEqual([]);
    expect(await match('email', 'contains', 'BEN@')).toEqual(['ben']);
    expect(await match('email', 'starts_with', 'cl')).toEqual(['cleo']);
    expect(await match('email', 'ends_with', `@${domain}`)).toEqual(['ana', 'ben', 'cleo']);
    expect(await match('email', 'regex', '^(ana|ben)@')).toEqual(['ana', 'ben']);
    // An invalid pattern is an error, not "matches nobody" (which would
    // remove every member when applied); % and _ match themselves.
    await expect(match('email', 'regex', '([')).rejects.toThrow();
    expect(await match('email', 'contains', '%')).toEqual([]);
    expect(await match('email', 'starts_with', '_')).toEqual([]);
    await expect(match('email', 'contains', '')).rejects.toThrow(/needs a value/);
    expect(await match('email', 'in_list', `${ana}, ${email('cleo')}`)).toEqual(['ana', 'cleo']);
    expect(await match('department', 'equals', 'sales')).toEqual(['ana', 'cleo']);
    expect(await match('department', 'not_equals', 'Sales')).toEqual(['ben']);
    expect(await match('department', 'not_contains', 'sal')).toEqual(['ben']);
    expect(await match('department', 'not_in_list', 'Sales')).toEqual(['ben']);
    expect(await match('department_id', 'is_not_empty', '')).toEqual(['ana', 'ben', 'cleo']);
    expect(await match('location_id', 'is_empty', '')).toEqual(['ana', 'ben', 'cleo']);
    expect(await match('reports_to', 'equals', ids.ana)).toEqual(['ben']);
    expect(await match('reports_to', 'is_under', ids.ana, false, true)).toEqual(['ben', 'cleo']);
    await expect(match('email', 'drop', 'x')).rejects.toThrow(/unknown operator/);
    await db.query('UPDATE people SET reports_to_id = NULL WHERE id = ANY($1::uuid[])', [[ids.ben, ids.cleo]]);
  });

  it('an unknown rule field is refused by the database', async () => {
    const g = await group('Bad rule', { dynamic: true });
    await db.query(`INSERT INTO group_rules (group_id, field, operator, value) VALUES ($1, 'password_hash', 'equals', 'x')`, [g]);
    await expect(gm.evaluateGroup({ groupId: g, actorId: null })).rejects.toThrow(/unknown field/);
    expect(await members(g)).toEqual([]);
  });

  it('a Google sync never touches assigned members, and replaces synced ones', async () => {
    const g = await gm.upsertExternalGroup({
      organizationId: org, source: 'google_workspace', externalId: `gid-${tag}`, name: `Google ${tag}`, email: `team-${tag}@${domain}`,
    });
    await db.query('UPDATE groups SET membership_type = $2 WHERE id = $1', [g, 'assigned']);
    // ana is added by hand in Helios (assigned); ben comes from Google.
    await gm.addGroupMember({ groupId: g, personId: ids.ana, actorId: ids.admin, source: 'assigned' });
    await gm.syncGroupMembers({ groupId: g, members: [{ personId: ids.ben, role: 'owner' }] });
    expect(await members(g)).toEqual(
      [{ person_id: ids.ana, membership_source: 'assigned' }, { person_id: ids.ben, membership_source: 'synced' }]
        .sort((a, b) => a.person_id.localeCompare(b.person_id)),
    );
    const role = await db.query('SELECT role FROM helios_group_member_roles WHERE group_id = $1 AND person_id = $2', [g, ids.ben]);
    expect(role.rows[0].role).toBe('owner');

    // Google now lists cleo only: ben goes, cleo comes, ana stays.
    const counts = await gm.syncGroupMembers({ groupId: g, members: [{ personId: ids.cleo }] });
    expect([counts.added, counts.removed]).toEqual([1, 1]);
    expect(await members(g)).toEqual(
      [{ person_id: ids.ana, membership_source: 'assigned' }, { person_id: ids.cleo, membership_source: 'synced' }]
        .sort((a, b) => a.person_id.localeCompare(b.person_id)),
    );
    // An empty list from Google removes the synced members only.
    await gm.syncGroupMembers({ groupId: g, members: [] });
    expect(await members(g)).toEqual([{ person_id: ids.ana, membership_source: 'assigned' }]);
    const syncRemoves = await audit(g, 'group_member.remove');
    expect(syncRemoves.map((r: { action_category: string }) => r.action_category)).toEqual(['sync', 'sync']);
  });

  it('a synced member is refused in a group with no external source', async () => {
    const g = await group('Helios only');
    await expect(gm.addGroupMember({ groupId: g, personId: ids.ana, actorId: ids.admin, source: 'synced' })).rejects.toThrow();
    expect(await members(g)).toEqual([]);
  });

  it('deleting a group removes each member through the audited removal', async () => {
    const g = await group('Short lived');
    await gm.addGroupMember({ groupId: g, personId: ids.ana, actorId: ids.admin });
    await gm.addGroupMember({ groupId: g, personId: ids.ben, actorId: ids.admin });
    await gm.deleteGroup({ groupId: g, actorId: ids.admin });
    expect((await db.query('SELECT count(*)::int AS n FROM groups WHERE id = $1', [g])).rows[0].n).toBe(0);
    expect(await audit(g, 'group_member.remove')).toHaveLength(2);
    expect(await audit(g, 'group.delete')).toHaveLength(1);
  });

  describe('the target rule on membership routes', () => {
    it('a technician cannot add the owner or an admin, an admin cannot remove the owner; an admin adds and removes a member', async () => {
      const g = await group('Guarded');
      await gm.addGroupMember({ groupId: g, personId: ids.owner, actorId: ids.owner });
      for (const target of [ids.owner, ids.admin]) {
        const add = await request(routes).post(`/r/${g}/members`).set(as(ids.tech)).send({ userId: target });
        expect(add.status).toBe(403);
      }
      // The admin holds groups:delete, so this refusal is the target rule.
      const remove = await request(routes).delete(`/r/${g}/members/${ids.owner}`).set(as(ids.admin));
      expect(remove.status).toBe(403);
      expect(remove.body.error?.code).toBe('owner_only');
      expect((await members(g)).map((m) => m.person_id)).toEqual([ids.owner]);

      const clientId = randomUUID();
      const added = await request(routes).post(`/r/${g}/members`).set(as(ids.admin)).set('X-Request-ID', clientId)
        .send({ userId: ids.ana });
      expect(added.status).toBeLessThan(300);
      // The route's request row and the database's outcome row share one
      // request id, made by the server (not the caller's X-Request-ID).
      const rows = (await db.query(
        `SELECT action, changes_after->'_audit'->>'request_id' AS request_id, actor_id FROM audit_logs
          WHERE organization_id = $1 AND target_id = $2 AND action IN ('group_member.add.requested', 'group_member.add')
          ORDER BY chain_seq`,
        [org, g],
      )).rows;
      const requested = rows.filter((r: { action: string }) => r.action === 'group_member.add.requested');
      const outcome = rows.filter((r: { action: string }) => r.action === 'group_member.add').slice(-1);
      expect(requested).toHaveLength(1);
      expect(outcome).toHaveLength(1);
      expect(outcome[0].request_id).toBe(requested[0].request_id);
      expect(requested[0].request_id).not.toBe(clientId);
      expect(outcome[0].actor_id).toBe(ids.admin);
      expect((await members(g)).map((m) => m.person_id).sort()).toEqual([ids.owner, ids.ana].sort());
      const removed = await request(routes).delete(`/r/${g}/members/${ids.ana}`).set(as(ids.admin));
      expect(removed.status).toBeLessThan(300);
      expect((await members(g)).map((m) => m.person_id)).toEqual([ids.owner]);
      expect(await audit(g, 'group_member.remove')).toHaveLength(1);
    });

    it('a group member path through a proxy names the member, and the owner is refused for an admin', async () => {
      const { readRelayed } = await import('../../middleware/relay-reading.js');
      const named = (method: string, path: string, body?: unknown) => {
        const reading = readRelayed({ provider: 'google', method, path, body });
        return reading.ok ? reading.accounts[0]!.key : null;
      };
      const { checkProxyTargets } = await import('../../lib/account-guard.js');
      const paths = [
        named('DELETE', `admin/directory/v1/groups/team%40${domain}/members/owner%40${domain}`),
        named('POST', `admin/directory/v1/groups/team%40${domain}/members`, { email: email('owner') }),
        named('PATCH', `admin/directory/v1/groups/team%40${domain}/members/${email('owner')}`),
      ];
      for (const path of paths) {
        expect(path).toBe(email('owner'));
        expect((await checkProxyTargets(ids.admin, org, [path])).code).toBe('owner_only');
      }
      expect((await checkProxyTargets(ids.owner, org, [paths[0]!])).ok).toBe(true);
    });
  });
});
