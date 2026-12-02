/**
 * Every sign-in, whatever the method (password, two-factor, passkey, Google),
 * creates one session. This is the one place that refuses a session for a
 * person who must not get one: deactivated in Helios, suspended, or deleted
 * (D-084). Google refuses its own suspended accounts too; this also covers a
 * person Helios has deactivated while their Google account still works.
 */
import { db } from '../database/connection.js';

export interface SessionGateRow {
  is_active: boolean | null;
  /** organization_users.status: active, invited, suspended, deleted. */
  status: string | null;
  deleted_at: Date | string | null;
}

const REFUSED_STATUSES = new Set(['suspended', 'deleted']);

export function mayHaveSession(row: SessionGateRow | undefined | null): boolean {
  if (!row) return false;
  if (row.deleted_at) return false;
  if (row.status && REFUSED_STATUSES.has(String(row.status).toLowerCase())) return false;
  return row.is_active !== false;
}

export async function sessionAllowed(userId: string | undefined): Promise<boolean> {
  if (!userId) return false;
  const r = await db.query(
    'SELECT is_active, status, deleted_at FROM organization_users WHERE id = $1',
    [userId],
  );
  return mayHaveSession(r.rows[0]);
}
