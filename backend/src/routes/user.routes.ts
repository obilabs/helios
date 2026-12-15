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
 *     summary: Get current user
 *     description: Get the authenticated user's profile.
 *     tags: [User]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: User profile
 *       404:
 *         description: User not found
 */
router.get('/me', authenticateToken, asyncHandler(async (req, res) => {
  try {
    // Get the authenticated user from the token
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required'
      });
    }

    const result = await db.query(
      `SELECT id, email, first_name, last_name, role, created_at, organization_id
       FROM person_directory
       WHERE id = $1 AND is_active = true`,
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }

    const user = result.rows[0];

    res.json({
      success: true,
      data: {
        user: {
          id: user.id,
          email: user.email,
          firstName: user.first_name,
          lastName: user.last_name,
          role: user.role,
          createdAt: user.created_at
        }
      }
    });
  } catch (error) {
    logger.error('Failed to get user info', error);
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve user information'
    });
  }
}));

// Refused attempts (a wrong current password) per signed-in person.
const changePasswordLimit = perUserLimit(
  PASSWORD_CHANGE_ATTEMPTS,
  'Too many attempts to change the password. Wait 15 minutes and try again.'
);

/**
 * @openapi
 * /api/v1/user/change-password:
 *   post:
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
 *               - userId
 *               - currentPassword
 *               - newPassword
 *             properties:
 *               userId:
 *                 type: string
 *               currentPassword:
 *                 type: string
 *               newPassword:
 *                 type: string
 *                 minLength: 8
 *     responses:
 *       200:
 *         description: Password changed
 *       400:
 *         description: Invalid input
 *       401:
 *         description: Current password incorrect
 *       403:
 *         description: Cannot change another user's password
 *       404:
 *         description: User not found
 *       429:
 *         description: Too many refused attempts (5 per 15 minutes)
 */
router.post('/change-password', authenticateToken, changePasswordLimit, asyncHandler(async (req, res) => {
  try {
    const { userId, currentPassword, newPassword } = req.body;

    // Validate inputs
    if (!userId || !currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        error: 'All fields are required'
      });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        error: 'New password must be at least 8 characters'
      });
    }

    // Verify the user ID matches the authenticated user
    if (req.user?.userId !== userId) {
      return res.status(403).json({
        success: false,
        error: 'You can only change your own password'
      });
    }

    // An account that signs in with Google never has a Helios password.
    const provider = await pinnedProviderKey(userId);
    if (!provider) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }
    if (provider !== 'credential') {
      return res.status(409).json({
        success: false,
        error: 'This account signs in with Google and has no Helios password to change'
      });
    }

    // Verify current password
    const storedHash = await passwordHash(userId);
    const isPasswordValid = storedHash ? await bcrypt.compare(currentPassword, storedHash) : false;
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        error: 'Current password is incorrect'
      });
    }

    if (newPassword === currentPassword) {
      return res.status(400).json({
        success: false,
        error: 'Choose a password different from the current one'
      });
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

    res.json({
      success: true,
      message: 'Password changed. Sign in again with the new password.',
      signedOut: true,
    });
  } catch (error) {
    logger.error('Failed to change password', safeErrorFields(error));
    res.status(500).json({
      success: false,
      error: 'Failed to change password'
    });
  }
}));

/**
 * GET /api/v1/user/password-status
 * Whether the signed-in person must choose their own password first (D-084).
 * Allowed while a change is required, so the screen can ask for one.
 */
router.get('/password-status', authenticateToken, asyncHandler(async (req, res) => {
  res.json({ success: true, data: { mustChangePassword: await mustChangePassword(req.user?.userId) } });
}));

export default router;
