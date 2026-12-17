/**
 * GET /api/v1/auth/two-factor/status: whether the signed-in person has 2FA on.
 *
 * better-auth records that on the account (accounts.two_factor_enabled, mapped
 * in lib/auth.ts); the two_factor row's own `enabled` column is never set by
 * it. Answers `{ data: { enabled } }`; no session is 401 `unauthorized`.
 */
import type { Request, Response } from 'express';
import { db } from '../database/connection.js';
import { auth } from '../lib/auth-handler.js';
import { logger } from '../utils/logger.js';
import { ok, serverError } from '../lib/api-reply.js';
import { refuseSignedOut } from '../lib/refusals.js';

export async function twoFactorStatus(req: Request, res: Response): Promise<Response> {
  try {
    const session = await auth.api.getSession({ headers: req.headers as any });

    if (!session?.user?.id) {
      return refuseSignedOut(res, 'Not authenticated');
    }

    const result = await db.query(
      'SELECT two_factor_enabled FROM accounts WHERE id = $1',
      [session.user.id]
    );

    return ok(res, { enabled: result.rows[0]?.two_factor_enabled === true });
  } catch (error: any) {
    logger.error('Failed to check 2FA status', { error: error?.message });
    return serverError(res, 'Failed to check 2FA status');
  }
}
