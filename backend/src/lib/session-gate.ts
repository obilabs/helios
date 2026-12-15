/**
 * Every sign-in, whatever the method (password, two-factor, passkey, Google),
 * creates one session. This is the one place Helios decides who may hold a
 * session: an account that is active, whose person is not deleted (D-084).
 * Core refuses the same at the database (auth_sessions_start); this answers
 * first, with the same rule, so a refusal reads like any other.
 *
 * The rule is applied again on every authenticated request (requestAccess)
 * and to the bulk-operations socket (accessEvents), so an account suspended
 * or a person deleted after signing in is refused at once.
 *
 * Suspending an account, deleting its person, or a suspension that follows
 * the person's Google Workspace or Microsoft 365 account (platform_accounts)
 * ends the account's sessions in the database (core triggers); endSessions
 * here does the same for the other cases and tells the open sockets.
 */
import { EventEmitter } from 'events';
import { db } from '../database/connection.js';

export interface SessionGateRow {
  /** accounts.status: invited, active, suspended, locked, deleted. */
  account_status: string | null;
  /** people.deleted_at of the account's person. */
  person_deleted_at: Date | string | null;
}

/**
 * A password setup link may be used by an account that is invited (the link
 * is what activates it) or active, whose person is not deleted.
 */
export function maySetPassword(row: SessionGateRow | undefined | null): boolean {
  if (!row || row.person_deleted_at) return false;
  return row.account_status === 'active' || row.account_status === 'invited';
}

/** A session needs an active account whose person is not deleted. */
export function mayHaveSession(row: SessionGateRow | undefined | null): boolean {
  if (!row || row.person_deleted_at) return false;
  return row.account_status === 'active';
}

const GATE_SQL = `
  SELECT a.status AS account_status, p.deleted_at AS person_deleted_at, a.must_change_password,
         helios_account_permissions(a.id) AS permissions,
         core_account_holds_owner(a.id) AS is_owner,
         (p.person_type = 'contact') AS is_contact
    FROM accounts a JOIN people p ON p.id = a.person_id
   WHERE a.id = $1`;

export async function sessionAllowed(accountId: string | undefined): Promise<boolean> {
  if (!accountId) return false;
  const r = await db.query(GATE_SQL, [accountId]);
  return mayHaveSession(r.rows[0]);
}

/** What the auth middleware needs to know about an account on each request. */
export interface RequestAccess {
  /** False when the account may not have a session: the request is refused. */
  allowed: boolean;
  /** D-084 (1): an admin-set password must be changed before anything else. */
  mustChangePassword: boolean;
  /** 'admin' when the account holds admin:full, else 'user'; null without an account. */
  role: string | null;
  /**
   * The permissions the account's roles hold (core role_permissions, Helios
   * names). The one source of what a session may do; admin:full grants all.
   */
  permissions: string[];
  /** The account holds the built-in owner role. */
  isOwner: boolean;
  /** False for a contact (an outside administrator): not an employee. */
  isEmployee: boolean;
}

const TTL_MS = 30_000;
const cache = new Map<string, { value: RequestAccess; at: number }>();

/**
 * One lookup per request. The role always comes from the database (core
 * account_roles), never from the cookie. An allowed answer is kept briefly
 * per account and dropped the moment this process changes it
 * (forgetRequestAccess); a refusal is never kept. A failed lookup throws: the
 * request is not let through on a guess.
 */
export async function requestAccess(accountId: string | undefined, now = Date.now()): Promise<RequestAccess> {
  if (!accountId) return { allowed: false, mustChangePassword: false, role: null, permissions: [], isOwner: false, isEmployee: false };
  const hit = cache.get(accountId);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const r = await db.query(GATE_SQL, [accountId]);
  const row = r.rows[0];
  const permissions: string[] = Array.isArray(row?.permissions) ? row.permissions.map(String) : [];
  const value: RequestAccess = {
    allowed: mayHaveSession(row),
    mustChangePassword: row?.must_change_password === true,
    role: row ? (permissions.includes('admin:full') ? 'admin' : 'user') : null,
    permissions,
    isOwner: row?.is_owner === true,
    isEmployee: row ? row.is_contact !== true : false,
  };
  if (value.allowed) cache.set(accountId, { value, at: now });
  else cache.delete(accountId);
  return value;
}

/**
 * Tells long-lived connections (the bulk-operations socket) that an account's
 * access changed: 'changed' (check again) and 'ended' (every session ended:
 * disconnect). HTTP requests need no signal; each one is checked on its own.
 */
export const accessEvents = new EventEmitter();
accessEvents.setMaxListeners(0);

function signal(event: 'changed' | 'ended', accountId: string): void {
  try {
    accessEvents.emit(event, accountId);
  } catch {
    // A listener's failure never changes the caller's answer.
  }
}

/** Drop the kept answer for an account whose state, role or password flag just changed. */
export function forgetRequestAccess(accountId: string): void {
  cache.delete(accountId);
  signal('changed', accountId);
}

/** A session of this account ended (sign-out, expiry, an admin action). */
export function sessionRemoved(accountId: string): void {
  signal('changed', accountId);
}

export function clearRequestAccessCacheForTests(): void {
  cache.clear();
}

/**
 * Signs an account out everywhere. Core keeps an ended session as history
 * (a delete of a session row ends it instead). Used after a suspension,
 * deletion or offboarding: the database has usually ended the sessions
 * already; this also drops the kept answer and closes open sockets.
 */
export async function endSessions(accountId: string): Promise<void> {
  forgetRequestAccess(accountId);
  await db.query(
    `SELECT core_end_sessions(core_live_session_ids($1::uuid), NULL, 'revoked')`,
    [accountId],
  );
  signal('ended', accountId);
}

/**
 * Signs an account out everywhere except the session in use (`keepToken`).
 * Without one every session ends. Returns how many ended.
 */
export async function endOtherSessions(accountId: string, keepToken?: string | null): Promise<number> {
  forgetRequestAccess(accountId);
  const keep = keepToken
    ? (await db.query('SELECT id FROM auth_sessions WHERE token = $1 AND account_id = $2', [keepToken, accountId])).rows[0]?.id ?? null
    : null;
  const r = await db.query(
    `SELECT core_end_sessions(core_live_session_ids($1::uuid, $2), NULL, 'revoked') AS n`,
    [accountId, keep],
  );
  signal('changed', accountId);
  return Number(r.rows[0]?.n ?? 0);
}
