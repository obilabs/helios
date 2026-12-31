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
import { MADE_ACTIVE, stopOffboardings } from './unfinished-offboardings.js';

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
 * Settles an account an administrator has just made, by its pin. An account
 * core pinned to Google signs in with Google only: it never has a Helios
 * password, so it is active (Google is the invitation), has no password to
 * change, and gets no password or setup link. Call it right after
 * createAccount, in the same transaction; skip the password when it answers
 * signsInWithGoogle.
 */
export async function settleNewAccount(accountId: string, q: Queryable = db): Promise<{ signsInWithGoogle: boolean }> {
  if ((await pinnedProviderKey(accountId, q)) !== 'google') return { signsInWithGoogle: false };
  await q.query(
    `UPDATE accounts SET must_change_password = false,
            status = CASE WHEN status = 'invited' THEN 'active' ELSE status END
      WHERE id = $1`,
    [accountId],
  );
  return { signsInWithGoogle: true };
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
 * Why an administrator suspended an account. Each cause is kept on its own
 * (helios_account_suspensions), beside the platform causes the directory
 * records (Google Workspace, Microsoft 365) and a person's deletion; the
 * account comes back only when no cause remains.
 *   blocked     - the security block (Block user); lifted only by an unblock
 *   deactivated - deactivate, suspend or stage, offboarding, bulk and
 *                 scheduled suspensions; lifted by "set active"
 */
export type SuspensionCause = 'blocked' | 'deactivated';

/**
 * Suspends the account for this cause (reason stored; an administrator's
 * reason is shown before a platform's). Core ends its live sessions in the
 * same transaction. Returns false when there is no account to suspend.
 */
export async function suspendAccount(
  accountId: string, by: string | null, reason: string,
  cause: SuspensionCause = 'deactivated', q: Queryable = db,
): Promise<boolean> {
  const r = await q.query('SELECT helios_suspend_account($1, $2, $3, $4) AS done', [accountId, cause, reason, by]);
  return r?.rows?.[0]?.done === true;
}

/**
 * An administrator's "set active": lifts the deactivation, and the block only
 * with `unblock`. A cause that remains (the block, a suspension in Google
 * Workspace or Microsoft 365, the person's deletion) keeps the account
 * suspended. `active`: the account is no longer suspended.
 *
 * Someone made active again is not to be offboarded by a run that was half
 * done: it is stopped in the same transaction. Saving a person who was active
 * all along stops nothing, and an offboarding planned for a later day stays.
 * `stopped`: the ids of the scheduled actions it cancelled.
 */
export async function reinstateAccount(
  accountId: string,
  options: {
    unblock?: boolean;
    by?: string | null;
    /** The person was not active, though the account may be by now (the caller reactivated a platform first). */
    wasAway?: boolean;
  } = {},
): Promise<{ active: boolean; stopped: string[] }> {
  return db.inTransaction(async () => {
    const before = await db.query('SELECT status FROM accounts WHERE id = $1', [accountId]);
    const r = await db.query('SELECT helios_reinstate_account($1, $2) AS active', [accountId, options.unblock === true]);
    const active = r?.rows?.[0]?.active === true;
    // Someone without a Helios account can still have been away on a platform.
    const account = before?.rows?.[0];
    if (options.wasAway && !account || active && (options.wasAway || account?.status === 'suspended')) {
      return { active, stopped: await stopOffboardings(accountId, { reason: MADE_ACTIVE, by: options.by }) };
    }
    return { active, stopped: [] };
  });
}

/** True when the account is blocked (lifted only by an explicit unblock). */
export async function isBlocked(accountId: string, q: Queryable = db): Promise<boolean> {
  const r = await q.query(
    `SELECT 1 FROM helios_account_suspensions WHERE account_id = $1 AND cause = 'blocked'`,
    [accountId],
  );
  return (r?.rows?.length ?? 0) > 0;
}

/** Activates an invited account (the person set their password). */
export async function activateAccount(accountId: string, q: Queryable = db): Promise<void> {
  await q.query(`UPDATE accounts SET status = 'active' WHERE id = $1 AND status = 'invited'`, [accountId]);
}
