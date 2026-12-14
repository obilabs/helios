/**
 * The one place a successful sign-in records organization_users.last_login.
 *
 * Every sign-in goes through the session endpoints served by better-auth
 * (/api/auth/sign-in/email, two-factor, passkey, Google, and the first-run
 * setup, which signs the new admin in through the same endpoint). Each
 * completed sign-in creates exactly one session, and better-auth's
 * session-create database hook calls this. Best-effort: failing to stamp the
 * time never refuses a sign-in.
 */
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';

export async function recordLastLogin(userId: string | undefined | null): Promise<void> {
  if (!userId) return;
  try {
    await db.query('UPDATE organization_users SET last_login = NOW() WHERE id = $1', [userId]);
  } catch (error: any) {
    logger.warn('Could not record last login time', { userId, error: error?.message });
  }
}

/** better-auth databaseHooks.session.create.after */
export async function recordLastLoginForSession(session: { userId?: string | null }): Promise<void> {
  await recordLastLogin(session?.userId);
}
