/**
 * D-084 (1): a person whose password an admin set must choose their own before
 * using Helios. The auth middleware asks here on every authenticated request;
 * the answer is cached briefly per person and dropped the moment the flag
 * changes in this process.
 */
import { db } from '../database/connection.js';

const TTL_MS = 30_000;
const cache = new Map<string, { value: boolean; at: number }>();

/** Header the API sets on a refusal, so the screen can open Change Password. */
export const PASSWORD_CHANGE_HEADER = 'X-Helios-Password-Change-Required';
export const PASSWORD_CHANGE_CODE = 'PASSWORD_CHANGE_REQUIRED';

/**
 * Requests a person may still make while a change is required: the change
 * itself, and reading who they are so the screen can show the form.
 */
const ALLOWED: Array<{ method: string; path: RegExp }> = [
  { method: 'POST', path: /^\/api\/(v1\/)?user\/change-password\/?$/ },
  { method: 'GET', path: /^\/api\/(v1\/)?user\/password-status\/?$/ },
];

export function allowedWhileChangeRequired(method: string, originalUrl: string): boolean {
  const path = String(originalUrl || '').split('?')[0];
  const m = String(method || 'GET').toUpperCase();
  return ALLOWED.some((a) => a.method === m && a.path.test(path));
}

export async function mustChangePassword(userId: string | undefined, now = Date.now()): Promise<boolean> {
  if (!userId) return false;
  const hit = cache.get(userId);
  if (hit && now - hit.at < TTL_MS) return hit.value;
  let value = false;
  try {
    const r = await db.query('SELECT must_change_password FROM organization_users WHERE id = $1', [userId]);
    value = r.rows[0]?.must_change_password === true;
  } catch {
    // Column missing (database older than migration 117) or a lookup failure:
    // do not lock everyone out of Helios over it.
    value = false;
  }
  cache.set(userId, { value, at: now });
  return value;
}

/** Set or clear the flag, and update this process's cache at once. */
export async function setMustChangePassword(userId: string, value: boolean): Promise<void> {
  await db.query('UPDATE organization_users SET must_change_password = $2 WHERE id = $1', [userId, value]);
  cache.set(userId, { value, at: Date.now() });
}

export function clearPasswordChangeCacheForTests(): void {
  cache.clear();
}
