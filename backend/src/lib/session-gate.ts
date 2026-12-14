/**
 * Every sign-in, whatever the method (password, two-factor, passkey, Google),
 * creates one session. This is the one place that refuses a session for a
 * person who must not get one: deactivated in Helios, suspended, or deleted
 * (D-084). Google refuses its own suspended accounts too; this also covers a
 * person Helios has deactivated while their Google account still works.
 *
 * The same rule is applied again on every authenticated request
 * (requestAccess). The session lookup confirms the session row still exists;
 * it does not look at the person's state, so this is what notices that the
 * person was suspended or deleted after they signed in.
 */
import { EventEmitter } from 'events';
import { db } from '../database/connection.js';
import { isAdminRole } from '../utils/roles.js';

export interface SessionGateRow {
  is_active: boolean | null;
  /** organization_users.status: active, invited, staged, suspended, blocked, deleted. */
  status: string | null;
  deleted_at: Date | string | null;
}

const REFUSED_STATUSES = new Set(['suspended', 'deleted', 'blocked']);

/**
 * A password setup link may be used by anyone who has not been suspended,
 * blocked or deleted. An invited person is not active yet (the link is what
 * activates them), so is_active is not part of this rule.
 */
export function maySetPassword(row: Pick<SessionGateRow, 'status' | 'deleted_at'> | undefined | null): boolean {
  if (!row) return false;
  if (row.deleted_at) return false;
  return !(row.status && REFUSED_STATUSES.has(String(row.status).toLowerCase()));
}

export function mayHaveSession(row: SessionGateRow | undefined | null): boolean {
  return maySetPassword(row) && row?.is_active !== false;
}

export async function sessionAllowed(userId: string | undefined): Promise<boolean> {
  if (!userId) return false;
  const r = await db.query(
    'SELECT is_active, status, deleted_at FROM organization_users WHERE id = $1',
    [userId],
  );
  return mayHaveSession(r.rows[0]);
}

/** What the auth middleware needs to know about a person on each request. */
export interface RequestAccess {
  /** False when the person may not have a session: the request is refused. */
  allowed: boolean;
  /** D-084 (1): an admin-set password must be changed before anything else. */
  mustChangePassword: boolean;
  /** The person's role in the database now; null when the lookup has none. */
  role: string | null;
}

/**
 * The role a request acts with. A session cookie carries the role the person
 * had when they signed in, and an open session can outlive a change to it. When the carried role is an administrator's and the database
 * no longer says so, the database wins, so removing someone as an
 * administrator takes effect on their open sessions too. Every other case
 * keeps the carried role.
 */
export function roleForRequest(carried: string, access: Pick<RequestAccess, 'role'>): string {
  if (isAdminRole(carried) && access.role && !isAdminRole(access.role)) return access.role;
  return carried;
}

const TTL_MS = 30_000;
const cache = new Map<string, { value: RequestAccess; at: number }>();

/**
 * One lookup per request for both answers. An allowed answer is kept briefly
 * per person and dropped the moment this process changes the person
 * (forgetRequestAccess); a refusal is never kept, so a person who is restored
 * gets in at once. A failed lookup throws: the request is not let through on
 * a guess.
 */
export async function requestAccess(userId: string | undefined, now = Date.now()): Promise<RequestAccess> {
  if (!userId) return { allowed: false, mustChangePassword: false, role: null };
  const hit = cache.get(userId);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  const r = await db.query(
    'SELECT is_active, status, deleted_at, must_change_password, role FROM organization_users WHERE id = $1',
    [userId],
  );
  const row = r.rows[0];
  const value: RequestAccess = {
    allowed: mayHaveSession(row),
    mustChangePassword: row?.must_change_password === true,
    role: typeof row?.role === 'string' && row.role ? row.role : null,
  };
  if (value.allowed) cache.set(userId, { value, at: now });
  else cache.delete(userId);
  return value;
}

/**
 * Tells long-lived connections (the bulk-operations socket) that a person's
 * access changed: 'changed' (check again: state, role, a session removed) and
 * 'ended' (every session removed: disconnect). HTTP requests need no signal;
 * each one is checked on its own.
 */
export const accessEvents = new EventEmitter();
accessEvents.setMaxListeners(0);

function signal(event: 'changed' | 'ended', userId: string): void {
  try {
    accessEvents.emit(event, userId);
  } catch {
    // A listener's failure never changes the caller's answer.
  }
}

/** Drop the kept answer for a person whose state, role or password flag just changed. */
export function forgetRequestAccess(userId: string): void {
  cache.delete(userId);
  signal('changed', userId);
}

/** A session of this person was removed (sign-out, expiry, an admin action). */
export function sessionRemoved(userId: string): void {
  signal('changed', userId);
}

export function clearRequestAccessCacheForTests(): void {
  cache.clear();
}

/**
 * Sign a person out everywhere: used when they are suspended, deleted or
 * offboarded. Removes their sessions, so the cookie stops working at once,
 * and drops the kept answer above, so their next request
 * is refused straight away.
 */
export async function endSessions(userId: string): Promise<void> {
  forgetRequestAccess(userId);
  await db.query('DELETE FROM auth_sessions WHERE user_id = $1', [userId]);
  signal('ended', userId);
}

/**
 * Sign a person out everywhere except the session they are using: used after
 * they change their own password. `keepToken` is the current session's token;
 * without one every session is removed.
 */
export async function endOtherSessions(userId: string, keepToken?: string | null): Promise<number> {
  forgetRequestAccess(userId);
  const result = keepToken
    ? await db.query('DELETE FROM auth_sessions WHERE user_id = $1 AND token <> $2', [userId, keepToken])
    : await db.query('DELETE FROM auth_sessions WHERE user_id = $1', [userId]);
  signal('changed', userId);
  return result?.rowCount ?? 0;
}
