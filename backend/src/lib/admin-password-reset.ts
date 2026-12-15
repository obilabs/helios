/**
 * Operator password reset for an admin who cannot sign in.
 *
 * Authority comes from shell access to the server, the same place the first-run
 * setup token is read from. There is deliberately no HTTP route for this.
 *
 * The password change and the audit row are one transaction: either both
 * happen or neither does. Core ends every live session of the account in the
 * same transaction when its password changes; endSessions afterwards also
 * closes any open socket of this process.
 */
import { securityAudit } from '../services/security-audit.service.js';
import bcrypt from 'bcryptjs';
import type { PoolClient } from 'pg';
import { pinnedProviderKey, setPasswordHash } from './accounts.js';
import { endSessions } from './session-gate.js';

export const MIN_PASSWORD_LENGTH = 12;

export interface ResetOutcome {
  ok: boolean;
  message: string;
  email?: string;
}

export async function resetAdminPassword(
  client: Pick<PoolClient, 'query'>,
  options: { email?: string; password: string }
): Promise<ResetOutcome> {
  if (options.password.length < MIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      message: `The password must be at least ${MIN_PASSWORD_LENGTH} characters. Nothing was changed.`,
    };
  }

  const admins = (
    await client.query(
      `SELECT id, email, organization_id FROM person_directory
        WHERE role = 'admin' AND account_status = 'active' AND deleted_at IS NULL
        ORDER BY created_at`
    )
  ).rows as Array<{ id: string; email: string; organization_id: string | null }>;

  if (admins.length === 0) {
    return { ok: false, message: 'No active admin account exists. Nothing was changed.' };
  }

  let admin = admins[0];
  if (options.email) {
    const wanted = options.email.toLowerCase();
    const match = admins.find((a) => a.email.toLowerCase() === wanted);
    if (!match) {
      return { ok: false, message: `${options.email} is not an active admin. Nothing was changed.` };
    }
    admin = match;
  } else if (admins.length > 1) {
    return {
      ok: false,
      message: `There are ${admins.length} active admins. Add the email address of the one to reset to the command. Nothing was changed.`,
    };
  }

  const provider = await pinnedProviderKey(admin.id, client);
  if (provider && provider !== 'credential') {
    return {
      ok: false,
      message: `${admin.email} signs in with ${provider}, not a Helios password. Nothing was changed.`,
    };
  }

  const hash = await bcrypt.hash(options.password, 12);

  await client.query('BEGIN');
  try {
    await setPasswordHash(admin.id, hash, client);
    // Written on the same client: the password and its audit row commit together.
    await securityAudit.logOn(client, {
      actorType: 'system',
      action: 'auth.password.reset.operator',
      actionCategory: 'auth',
      targetType: 'account',
      targetId: admin.id,
      targetIdentifier: admin.email,
      organizationId: admin.organization_id,
      outcome: 'success',
      context: { caller: 'operator' },
    });
    await client.query('COMMIT');
  } catch (error: any) {
    await client.query('ROLLBACK');
    return { ok: false, message: `Failed, nothing was changed: ${error.message}` };
  }

  try {
    await endSessions(admin.id);
  } catch {
    // Core already ended the sessions with the password change.
  }

  return {
    ok: true,
    email: admin.email,
    message: `Password changed for ${admin.email}. Existing sessions were signed out.`,
  };
}
