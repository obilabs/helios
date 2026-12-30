import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { authenticateToken } from '../middleware/auth.js';
import { perUserLimit, PASSWORD_CHANGE_ATTEMPTS } from '../middleware/rate-limits.js';
import { endOtherSessions } from '../lib/session-gate.js';
import { passwordHash, pinnedProviderKey, setPasswordHash } from '../lib/accounts.js';
import { mustChangePassword, setMustChangePassword } from '../lib/password-change-required.js';
import { securityAudit, AuditActions } from '../services/security-audit.service.js';
import { safeErrorFields } from '../lib/safe-error-fields.js';
import { fail, notFound, ok, serverError } from '../lib/api-reply.js';
import { refuseSignedOut } from '../lib/refusals.js';
import { refuseRetiredNames } from '../lib/retired-names.js';

const router = Router();

/**
 * @openapi
 * tags:
 *   - name: User
 *     description: Current user profile and password management
 */

/**
 * @openapi
 * /api/v1/user/me:
 *   get:
 *     operationId: get_my_account
 *     summary: Get current user
 *     description: Get the authenticated user's profile.
 *     tags: [User]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { user: { id, email, first_name, last_name, role, created_at } } }`"
 *       404:
 *         description: User not found (`not_found`)
 */
router.get('/me', authenticateToken, asyncHandler(async (req, res) => {
  try {
    // Get the authenticated user from the token
    const userId = req.user?.userId;

    if (!userId) {
      return refuseSignedOut(res, 'Authentication required');
    }

    const result = await db.query(
      `SELECT id, email, first_name, last_name, role, created_at, organization_id
       FROM person_directory
       WHERE id = $1 AND is_active = true`,
      [userId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'User not found');
    }

    const user = result.rows[0];

    return ok(res, {
        user: {
          id: user.id,
          email: user.email,
          first_name: user.first_name,
          last_name: user.last_name,
          role: user.role,
          created_at: user.created_at
        }
    });
  } catch (error) {
    logger.error('Failed to get user info', error);
    return serverError(res, 'Failed to retrieve user information');
  }
}));

// Refused attempts (a wrong current password) per signed-in person.
const changePasswordLimit = perUserLimit(
  PASSWORD_CHANGE_ATTEMPTS,
  'Too many attempts to change the password. Wait 15 minutes and try again.'
);

// Before the limit: a refused name is not an attempt at the password.
const refuseOldPasswordNames = refuseRetiredNames({
  userId: 'person_id', currentPassword: 'current_password', newPassword: 'new_password',
});

/**
 * @openapi
 * /api/v1/user/change-password:
 *   post:
 *     operationId: change_my_password
 *     summary: Change password
 *     description: Change the current user's password.
 *     tags: [User]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - person_id
 *               - current_password
 *               - new_password
 *             properties:
 *               person_id:
 *                 type: string
 *                 description: The signed-in person's own id
 *               current_password:
 *                 type: string
 *               new_password:
 *                 type: string
 *                 minLength: 8
 *     responses:
 *       200:
 *         description: "Password changed; every session ended: `{ data: { signed_out: true, message } }`"
 *       400:
 *         description: Invalid input (`fields_required`, `password_too_short`, `same_password`), or an old field name (`invalid_request`)
 *       401:
 *         description: Current password incorrect (`wrong_password`)
 *       403:
 *         description: Cannot change another user's password (`own_password_only`)
 *       404:
 *         description: User not found (`not_found`)
 *       409:
 *         description: The account signs in with Google (`google_sign_in_account`)
 *       429:
 *         description: Too many refused attempts (5 per 15 minutes)
 */
router.post('/change-password', authenticateToken, refuseOldPasswordNames, changePasswordLimit, asyncHandler(async (req, res) => {
  try {
    const { person_id: userId, current_password: currentPassword, new_password: newPassword } = req.body;

    // Validate inputs
    if (!userId || !currentPassword || !newPassword) {
      return fail(res, 400, 'fields_required', 'All fields are required');
    }

    if (newPassword.length < 8) {
      return fail(res, 400, 'password_too_short', 'New password must be at least 8 characters');
    }

    // Verify the user ID matches the authenticated user
    if (req.user?.userId !== userId) {
      return fail(res, 403, 'own_password_only', 'You can only change your own password');
    }

    // An account that signs in with Google never has a Helios password.
    const provider = await pinnedProviderKey(userId);
    if (!provider) {
      return notFound(res, 'User not found');
    }
    if (provider !== 'credential') {
      return fail(res, 409, 'google_sign_in_account', 'This account signs in with Google and has no Helios password to change');
    }

    // Verify current password
    const storedHash = await passwordHash(userId);
    const isPasswordValid = storedHash ? await bcrypt.compare(currentPassword, storedHash) : false;
    if (!isPasswordValid) {
      return fail(res, 401, 'wrong_password', 'Current password is incorrect');
    }

    if (newPassword === currentPassword) {
      return fail(res, 400, 'same_password', 'Choose a password different from the current one');
    }

    // Hash new password
    const newPasswordHash = await bcrypt.hash(newPassword, 12);

    // Update password (auth_accounts, provider 'credential'). The person
    // chose it, so a change is no longer required (D-084).
    // The change and its audit row are one transaction: if the row cannot be
    // written, the password is not changed and the request fails.
    await db.inTransaction(async () => {
      await setPasswordHash(userId, newPasswordHash);
      await setMustChangePassword(userId, false);

      await securityAudit.logRequired({
        action: AuditActions.AUTH_PASSWORD_CHANGE,
        actionCategory: 'auth',
        actorType: 'account',
        actorId: req.user!.userId,
        actorEmail: req.user!.email,
        actorIp: req.ip || undefined,
        actorUserAgent: req.get('User-Agent') || undefined,
        organizationId: req.user!.organizationId,
        outcome: 'success',
      });
    });

    // Core ends every session of the account when its password changes, this
    // one included: the person signs in again with the new password. This
    // also tells open sockets.
    const endedSessions = await endOtherSessions(userId, null);

    logger.info('Password changed successfully', { userId, endedSessions });

    return ok(res, {
      signed_out: true,
      message: 'Password changed. Sign in again with the new password.',
    });
  } catch (error) {
    logger.error('Failed to change password', safeErrorFields(error));
    return serverError(res, 'Failed to change password');
  }
}));

/**
 * GET /api/v1/user/password-status
 * Whether the signed-in person must choose their own password first (D-084).
 * Allowed while a change is required, so the screen can ask for one.
 */
router.get('/password-status', authenticateToken, asyncHandler(async (req, res) => {
  return ok(res, { must_change_password: await mustChangePassword(req.user?.userId) });
}));

export default router;
