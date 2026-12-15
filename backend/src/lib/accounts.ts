/**
 * Helios accounts on @obilabs/core: the one place an account is made, given a
 * role, suspended or given a password.
 *
 * An account's id is its person's id. Helios makes every account here (never
 * Better Auth's sign-up), so the id a session carries (req.user.userId) names
 * both the account and the person, and every Helios table that points at
 * "the user" can keep one id column.
 *
 * Roles are core's built-in roles. Every account holds `member`; the person
 * who sets Helios up holds the bootstrap `owner`; an administrator holds
 * `admin`, granted by another owner or admin (core refuses anything else).
 */
import bcrypt from 'bcryptjs';
import { db } from '../database/connection.js';
import type { Queryable } from './person-store.js';

export interface NewAccount {
  personId: string;
  organizationId: string;
  email: string;
  /** 'active' for an account that can sign in now; 'invited' until a password is set. */
  status?: 'active' | 'invited';
  emailVerified?: boolean;
  mustChangePassword?: boolean;
  createdBy?: string | null;
}

/**
 * Makes the person's account (id = person id) with the member role. Core pins
 * it to the sign-in method of its email domain (password unless a domain rule
 * says otherwise). Returns the account id.
 */
export async function createAccount(input: NewAccount, q: Queryable = db): Promise<string> {
  const name = await q.query('SELECT person_display_name(p.*) AS name FROM people p WHERE p.id = $1', [input.personId]);
  await q.query(
    `INSERT INTO accounts (id, organization_id, person_id, email, name, status, email_verified, must_change_password, created_by)
     VALUES ($1, $2, $1, lower($3), COALESCE($4, ''), $5, $6, $7, $8)`,
    [
      input.personId, input.organizationId, input.email, name.rows[0]?.name ?? null,
      input.status ?? 'invited', input.emailVerified ?? false, input.mustChangePassword ?? false,
      input.createdBy ?? null,
    ],
  );
  await q.query(
    `INSERT INTO account_roles (account_id, role_id, granted_by)
     VALUES ($1, core_member_role($2), NULL) ON CONFLICT DO NOTHING`,
    [input.personId, input.organizationId],
  );
  return input.personId;
}

/** The provider key the account signs in with: 'credential' (password), 'google', ... */
export async function pinnedProviderKey(accountId: string, q: Queryable = db): Promise<string | null> {
  const r = await q.query(
    `SELECT p.provider_key AS key FROM accounts a JOIN sign_in_providers p ON p.id = a.sign_in_provider_id
      WHERE a.id = $1`,
    [accountId],
  );
  return r.rows[0]?.key ?? null;
}

/**
 * Sets the account's Helios password (bcrypt, cost 12) as its library
 * credential link. Core ends the account's live sessions on any password
 * change and refuses a password on an account pinned to another method.
 */
export async function setPassword(accountId: string, password: string, q: Queryable = db): Promise<void> {
  const hash = await bcrypt.hash(password, 12);
  await setPasswordHash(accountId, hash, q);
}

export async function setPasswordHash(accountId: string, hash: string, q: Queryable = db): Promise<void> {
  const updated = await q.query(
    `UPDATE auth_accounts SET password = $2, updated_at = now()
      WHERE account_id = $1 AND provider_id = 'credential'`,
    [accountId, hash],
  );
  if (!updated.rowCount) {
    await q.query(
      `INSERT INTO auth_accounts (account_id, provider_id, provider_account_id, password)
       VALUES ($1::uuid, 'credential', $1::text, $2)`,
      [accountId, hash],
    );
  }
}

/** The account's password hash, if it has one. */
export async function passwordHash(accountId: string, q: Queryable = db): Promise<string | null> {
  const r = await q.query(
    `SELECT password FROM auth_accounts WHERE account_id = $1 AND provider_id = 'credential'`,
    [accountId],
  );
  return r.rows[0]?.password ?? null;
}

/** Gives the first account the owner role (core allows exactly one bootstrap grant). */
export async function bootstrapOwner(accountId: string, organizationId: string, q: Queryable = db): Promise<void> {
  await q.query(
    `INSERT INTO account_roles (account_id, role_id, granted_by)
     SELECT $1, r.id, NULL FROM roles r
      WHERE r.organization_id = $2 AND r.is_built_in AND r.name = 'owner'`,
    [accountId, organizationId],
  );
}

/** Grants a built-in role; core refuses a grant the granter may not make. */
export async function grantRole(accountId: string, roleName: 'admin' | 'owner' | 'member', grantedBy: string, q: Queryable = db): Promise<void> {
  await q.query(
    `INSERT INTO account_roles (account_id, role_id, granted_by)
     SELECT a.id, r.id, $3 FROM accounts a JOIN roles r ON r.organization_id = a.organization_id
      WHERE a.id = $1 AND r.is_built_in AND r.name = $2
     ON CONFLICT DO NOTHING`,
    [accountId, roleName, grantedBy],
  );
}

/** Removes a built-in role (core refuses removing the last owner). */
export async function revokeRole(accountId: string, roleName: 'admin' | 'owner', q: Queryable = db): Promise<number> {
  const r = await q.query(
    `DELETE FROM account_roles ar USING roles r
      WHERE ar.account_id = $1 AND r.id = ar.role_id AND r.is_built_in AND r.name = $2`,
    [accountId, roleName],
  );
  return r.rowCount ?? 0;
}

/** True when the account holds the owner or admin role. */
export async function isAdministrator(accountId: string, q: Queryable = db): Promise<boolean> {
  const r = await q.query(
    `SELECT 1 FROM account_roles ar JOIN roles r ON r.id = ar.role_id
      WHERE ar.account_id = $1 AND r.is_built_in AND r.name IN ('owner', 'admin') LIMIT 1`,
    [accountId],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Suspends the account (reason stored). Core ends its live sessions in the
 * same transaction. Returns false when there was no active or invited account.
 */
export async function suspendAccount(accountId: string, by: string | null, reason: string, q: Queryable = db): Promise<boolean> {
  const r = await q.query(
    `UPDATE accounts SET status = 'suspended', suspended_at = now(), suspended_by = $2, suspended_reason = $3
      WHERE id = $1 AND status IN ('active', 'invited')`,
    [accountId, by, reason],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Lifts a suspension. With `onlyReason`, only a suspension with that reason
 * is lifted (so lifting one cause never lifts another).
 */
export async function reinstateAccount(accountId: string, onlyReason?: string | null, q: Queryable = db): Promise<boolean> {
  const r = await q.query(
    `UPDATE accounts SET status = 'active', suspended_at = NULL, suspended_by = NULL, suspended_reason = NULL,
            suspended_until = NULL
      WHERE id = $1 AND status = 'suspended' AND ($2::text IS NULL OR suspended_reason = $2)`,
    [accountId, onlyReason ?? null],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Activates an invited account (the person set their password). */
export async function activateAccount(accountId: string, q: Queryable = db): Promise<void> {
  await q.query(`UPDATE accounts SET status = 'active' WHERE id = $1 AND status = 'invited'`, [accountId]);
}
