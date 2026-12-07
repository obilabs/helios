/**
 * D-084 (1): a person whose password an admin set must choose their own before
 * using Helios. The auth middleware asks on every authenticated request, in the
 * same lookup that checks the person may still have a session
 * (lib/session-gate.ts requestAccess); the answer is kept briefly per person
 * and dropped the moment the flag changes in this process.
 */
import { db } from '../database/connection.js';
import { requestAccess, forgetRequestAccess, clearRequestAccessCacheForTests } from './session-gate.js';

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
  return (await requestAccess(userId, now)).mustChangePassword;
}

/** Set or clear the flag; the next request reads it again. */
export async function setMustChangePassword(userId: string, value: boolean): Promise<void> {
  await db.query('UPDATE organization_users SET must_change_password = $2 WHERE id = $1', [userId, value]);
  forgetRequestAccess(userId);
}

export function clearPasswordChangeCacheForTests(): void {
  clearRequestAccessCacheForTests();
}
