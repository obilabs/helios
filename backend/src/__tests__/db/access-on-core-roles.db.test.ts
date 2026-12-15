/**
 * Access on core roles, against a real database with the @obilabs/core SQL
 * and init.sql applied (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Nothing is mocked. One organization with an owner, an admin, a technician
 * and a member; the built-in roles are synced the way start-up syncs them.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;

const { db } = await import('../../database/connection.js');

run('Access on core roles (real database)', () => {
  const org = randomUUID();
  const tag = org.slice(0, 8);
  const domain = `roles-${tag}.example`;
  const ids = { owner: '', admin: '', tech: '', member: '', second: '' };

  let checkTarget: typeof import('../../lib/account-guard.js').checkTarget;
  let syncBuiltInRoles: typeof import('../../lib/role-store.js').syncBuiltInRoles;
  let setBuiltInRole: typeof import('../../lib/role-store.js').setBuiltInRole;
  let BUILT_IN_ROLES: typeof import('../../lib/roles.js').BUILT_IN_ROLES;

  async function person(name: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, `${name}@${domain}`],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId: org, email: `${name}@${domain}`, status: 'active' });
    return id;
  }

  const permissionsOf = async (accountId: string): Promise<string[]> =>
    (await db.query('SELECT helios_account_permissions($1) AS p', [accountId])).rows[0].p ?? [];

  beforeAll(async () => {
    ({ checkTarget } = await import('../../lib/account-guard.js'));
    ({ syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js'));
    ({ BUILT_IN_ROLES } = await import('../../lib/roles.js'));
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Roles test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);

    ids.owner = await person('owner');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await bootstrapOwner(ids.owner, org);
    ids.admin = await person('admin');
    await setBuiltInRole(ids.admin, 'admin', ids.owner);
    ids.tech = await person('tech');
    await setBuiltInRole(ids.tech, 'technician', ids.admin);
    ids.member = await person('member');
    ids.second = await person('second');
  });

  afterAll(async () => {
    await db.close();
  });

  it('start-up sync gives each built-in role its permissions, and a second run changes nothing', async () => {
    const r = await db.query(
      `SELECT r.name, array_agg(rp.permission ORDER BY rp.permission) AS perms
         FROM roles r LEFT JOIN role_permissions rp ON rp.role_id = r.id
        WHERE r.organization_id = $1 AND r.is_built_in GROUP BY r.name`,
      [org],
    );
    const byName = Object.fromEntries(r.rows.map((x: { name: string; perms: string[] }) => [x.name, x.perms]));
    for (const def of BUILT_IN_ROLES) {
      expect([def.name, byName[def.name]]).toEqual([def.name, [...new Set(def.permissions)].sort()]);
    }
    expect(await syncBuiltInRoles(db, org)).toEqual([]);
  });

  it('a session\'s permissions are its roles\' permissions', async () => {
    expect(await permissionsOf(ids.owner)).toContain('admin:full');
    expect(await permissionsOf(ids.admin)).toContain('admin:full');
    expect(await permissionsOf(ids.member)).toEqual(['ai:write']);
    const tech = await permissionsOf(ids.tech);
    expect(tech).toEqual(expect.arrayContaining(['people:read', 'people:write', 'groups:write', 'lifecycle:write']));
    expect(tech).not.toContain('admin:full');
    expect(tech).not.toContain('passwords:write');
  });

  it('an admin cannot suspend, change or delete an owner', async () => {
    for (const removesAccess of [false, true]) {
      const d = await checkTarget(ids.admin, ids.owner, { removesAccess });
      expect(d).toMatchObject({ ok: false, status: 403, code: 'owner_only' });
    }
  });

  it('a technician cannot act on an administrator or owner; may act on a member', async () => {
    expect(await checkTarget(ids.tech, ids.admin)).toMatchObject({ ok: false, status: 403, code: 'admin_only' });
    expect(await checkTarget(ids.tech, ids.owner)).toMatchObject({ ok: false, status: 403, code: 'owner_only' });
    expect(await checkTarget(ids.tech, ids.member)).toMatchObject({ ok: true });
    // An email names the same person.
    expect(await checkTarget(ids.tech, `ADMIN@${domain}`)).toMatchObject({ ok: false, code: 'admin_only' });
  });

  it('the last owner keeps access; with a second owner one may go', async () => {
    expect(await checkTarget(ids.owner, ids.owner, { removesAccess: true }))
      .toMatchObject({ ok: false, status: 409, code: 'last_owner' });
    await setBuiltInRole(ids.second, 'owner', ids.owner);
    expect(await checkTarget(ids.second, ids.owner, { removesAccess: true })).toMatchObject({ ok: true });
    await setBuiltInRole(ids.second, 'member', ids.owner);
  });

  it('nobody grants themselves a role, and only an owner or admin grants one', async () => {
    await expect(setBuiltInRole(ids.tech, 'admin', ids.tech)).rejects.toThrow();
    await expect(setBuiltInRole(ids.member, 'reader', ids.tech)).rejects.toMatchObject({ code: '42501' });
    await expect(setBuiltInRole(ids.member, 'owner', ids.admin)).rejects.toThrow();
    expect(await permissionsOf(ids.member)).toEqual(['ai:write']);
  });

  it('a sync that suspends the only owner in Google keeps the owner active and records it', async () => {
    const sub = `sub-${randomUUID()}`;
    await db.query(
      `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email, account_purpose, platform_state)
       VALUES ($1, $2, 'google_workspace', $3, $4, 'person', 'active')`,
      [org, ids.owner, sub, `owner@${domain}`],
    );
    await db.query(
      `UPDATE platform_accounts SET platform_state = 'suspended' WHERE organization_id = $1 AND external_id = $2`,
      [org, sub],
    );
    const status = await db.query('SELECT status FROM accounts WHERE id = $1', [ids.owner]);
    expect(status.rows[0].status).toBe('active');
    const ev = await db.query(
      `SELECT severity FROM security_events WHERE organization_id = $1 AND event_type = 'owner_kept_active'`, [org]);
    expect(ev.rows).toEqual([{ severity: 'critical' }]);
  });

  it('the only owner\'s person cannot be deleted', async () => {
    const r = await db.query('SELECT helios_delete_person($1, $2, $3) AS done', [ids.owner, ids.second, 'test']);
    expect(r.rows[0].done).toBe(false);
  });
});
