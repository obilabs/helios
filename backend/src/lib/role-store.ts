/**
 * Roles on core's tables: the built-in roles' permissions (role_permissions)
 * and the role an administrator gives an account (account_roles).
 *
 * Core keeps the grant rules in the database: only an active owner or admin
 * grants a role, only an owner grants owner, nobody grants themselves, a
 * grant is never edited, the last owner cannot be removed, and the one grant
 * without a granter is the bootstrap owner (or the member role).
 */
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { BUILT_IN_ROLES, GRANTABLE_BUILT_IN_ROLES, type BuiltInRoleName } from './roles.js';
import type { Queryable } from './person-store.js';

/**
 * Make each built-in role of the organization hold exactly the permissions
 * in BUILT_IN_ROLES. Only the difference is written, so a second run changes
 * nothing. Returns the names of the roles it changed.
 */
export async function syncBuiltInRoles(q: Queryable, organizationId: string): Promise<string[]> {
  await q.query('SELECT core_create_built_in_roles($1)', [organizationId]);
  const changed: string[] = [];
  for (const def of BUILT_IN_ROLES) {
    const row = await q.query(
      'SELECT id FROM roles WHERE organization_id = $1 AND name = $2 AND is_built_in',
      [organizationId, def.name],
    );
    const id = row.rows[0]?.id as string | undefined;
    if (!id) throw new Error(`built-in role ${def.name} is missing`);
    const want = [...new Set(def.permissions)];
    const removed = await q.query(
      'DELETE FROM role_permissions WHERE role_id = $1 AND NOT (permission = ANY ($2::text[]))',
      [id, want],
    );
    const added = await q.query(
      `INSERT INTO role_permissions (role_id, permission)
       SELECT $1, p FROM unnest($2::text[]) AS p
       ON CONFLICT DO NOTHING`,
      [id, want],
    );
    const described = await q.query(
      'UPDATE roles SET description = $2 WHERE id = $1 AND description IS DISTINCT FROM $2',
      [id, def.description],
    );
    if ((removed.rowCount ?? 0) + (added.rowCount ?? 0) + (described.rowCount ?? 0) > 0) changed.push(def.name);
  }
  return changed;
}

/** Start-up: sync the built-in roles of the organization, if there is one. */
export async function syncBuiltInRolesAtStartup(): Promise<string[]> {
  const org = await db.query('SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1');
  const orgId = org.rows[0]?.id as string | undefined;
  if (!orgId) return [];
  const changed = await db.inTransaction(() => syncBuiltInRoles(db, orgId));
  if (changed.length) logger.info('Built-in role permissions updated', { roles: changed });
  return changed;
}

/** The built-in role names an account holds (recovery included). */
export async function accountRoleNames(accountId: string, q: Queryable = db): Promise<string[]> {
  const r = await q.query(
    `SELECT r.name FROM account_roles ar JOIN roles r ON r.id = ar.role_id
      WHERE ar.account_id = $1 AND r.is_built_in`,
    [accountId],
  );
  return r.rows.map((x: { name: string }) => x.name);
}

/**
 * Give the account exactly one of the grantable built-in roles (member,
 * reader, technician, admin, owner), granted by `grantedBy`. Every account
 * keeps member; a higher role is held beside it. Core refuses a grant the
 * granter may not make (only an owner grants owner, nobody grants
 * themselves) and the removal of the last owner.
 */
export async function setBuiltInRole(
  accountId: string, role: BuiltInRoleName, grantedBy: string, q: Queryable = db,
): Promise<void> {
  if (!GRANTABLE_BUILT_IN_ROLES.includes(role)) throw new Error(`not a grantable role: ${role}`);
  const higher = GRANTABLE_BUILT_IN_ROLES.filter((r) => r !== 'member');
  if (role !== 'member') {
    await q.query(
      `INSERT INTO account_roles (account_id, role_id, granted_by)
       SELECT a.id, r.id, $3 FROM accounts a JOIN roles r ON r.organization_id = a.organization_id
        WHERE a.id = $1 AND r.is_built_in AND r.name = $2
       ON CONFLICT DO NOTHING`,
      [accountId, role, grantedBy],
    );
  }
  await q.query(
    `DELETE FROM account_roles ar USING roles r
      WHERE ar.account_id = $1 AND r.id = ar.role_id AND r.is_built_in
        AND r.name = ANY ($2::text[]) AND r.name <> $3`,
    [accountId, higher, role],
  );
}
