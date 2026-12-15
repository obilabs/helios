import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { PasswordSetupService } from '../services/password-setup.service.js';
import {
  successResponse,
  errorResponse,
  validationErrorResponse,
  notFoundResponse
} from '../utils/response.js';
import { ErrorCode } from '../types/error-codes.js';
import { setMustChangePassword } from '../lib/password-change-required.js';
import { appUrl } from '../config/public-address.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { googleSignInActive } from '../lib/auth.js';
import { activateAccount, pinnedProviderKey, setPassword } from '../lib/accounts.js';

const router = Router();

/**
 * @openapi
 * /auth/verify-setup-token:
 *   post:
 *     summary: Verify password setup token
 *     description: |
 *       Verify that a password setup token is valid. Used during new user onboarding
 *       when setting their initial password. The token is sent in the request body,
 *       never in the address, so it is not written to request logs.
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token]
 *             properties:
 *               token:
 *                 type: string
 *                 description: The password setup token from the link sent to the user
 *     responses:
 *       200:
 *         description: Token is valid
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     email:
 *                       type: string
 *                       format: email
 *                     firstName:
 *                       type: string
 *                     lastName:
 *                       type: string
 *       400:
 *         description: Invalid or expired token, or the account is not active
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.post('/verify-setup-token', asyncHandler(async (req: Request, res: Response) => {
  const token = req.body?.token;

  if (typeof token !== 'string' || !token) {
    return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'Token is required');
  }

  const verification = await PasswordSetupService.verifyToken(token);

  if (!verification.valid) {
    return errorResponse(res, ErrorCode.VALIDATION_ERROR, verification.error || 'Invalid token');
  }

  // Get user info for display (without sensitive data)
  const userResult = await db.query(
    'SELECT email, first_name, last_name FROM person_directory WHERE id = $1',
    [verification.userId]
  );

  if (userResult.rows.length === 0) {
    return notFoundResponse(res, 'User');
  }

  const user = userResult.rows[0];

  return successResponse(res, {
    email: user.email,
    firstName: user.first_name,
    lastName: user.last_name
  });
}));

/**
 * @openapi
 * /auth/setup-password:
 *   post:
 *     summary: Set initial password
 *     description: |
 *       Set the initial password for a new user account using a valid setup token.
 *       Does not sign the person in: no token is returned and no session is
 *       created. They sign in with the new password on the sign-in page.
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, password]
 *             properties:
 *               token:
 *                 type: string
 *                 description: Password setup token from email
 *               password:
 *                 type: string
 *                 format: password
 *                 minLength: 8
 *                 description: New password (minimum 8 characters)
 *     responses:
 *       200:
 *         description: Password set successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: Password set successfully
 *                 data:
 *                   type: object
 *                   properties:
 *                     googlePasswordSet:
 *                       type: boolean
 *                       description: True when the same password was set on the person's Google account
 *                     message:
 *                       type: string
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 */
router.post('/setup-password',
  [
    body('token').notEmpty().withMessage('Token is required'),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters long')
  ],
  asyncHandler(async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return validationErrorResponse(res, errors.array().map(e => ({
        field: (e as any).path || (e as any).param,
        message: e.msg
      })));
    }

    const { token, password } = req.body;

    // Verify token
    const verification = await PasswordSetupService.verifyToken(token);

    if (!verification.valid) {
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, verification.error || 'Invalid or expired token');
    }

    const userId = verification.userId!;

    // An account that signs in with Google never gets a Helios password.
    const provider = await pinnedProviderKey(userId);
    if (provider && provider !== 'credential') {
      return errorResponse(
        res,
        ErrorCode.CONFLICT,
        'This account signs in with Google, so it has no Helios password to set.'
      );
    }

    // D-084 (2): someone with a Google account gets the same password on
    // Google, with no forced change: they chose it and nobody else saw it.
    // Google first; if Google refuses (its own password rules), nothing changes
    // in Helios and the link still works.
    const account = (await db.query(
      'SELECT organization_id, email, google_workspace_id FROM person_directory WHERE id = $1',
      [userId]
    )).rows[0];
    let googlePasswordSet = false;
    if (account?.google_workspace_id) {
      const g = await googleWorkspaceService.setUserPassword(account.organization_id, account.google_workspace_id, password);
      if (!g.success) {
        return errorResponse(
          res,
          ErrorCode.VALIDATION_ERROR,
          `Google did not accept this password (${g.error}). Choose another one; nothing was changed.`
        );
      }
      googlePasswordSet = true;
      // The random first Google password kept for one reveal is no longer the
      // password; mark it cleared so nobody reveals a stale one.
      await db.query(
        `UPDATE user_initial_passwords SET cleared_at = NOW(), cleared_by = $3
          WHERE organization_id = $1 AND user_email = $2 AND cleared_at IS NULL`,
        [account.organization_id, String(account.email).toLowerCase(), userId]
      );
    }

    // Set the password and activate an invited account; the person chose
    // this password themselves. The link is used up in the same transaction.
    await db.inTransaction(async () => {
      await setPassword(userId, password);
      await activateAccount(userId);
      await setMustChangePassword(userId, false);
      await PasswordSetupService.markTokenAsUsed(token);
    });

    logger.info('Password setup completed', { userId });

    // No token and no session: choosing a password is not a sign-in. The
    // person signs in on the sign-in page, through the same gate as everyone.
    return successResponse(res, {
      googlePasswordSet,
      message: googlePasswordSet
        ? 'Password set. It is also your Google password now.'
        : 'Password set successfully'
    });
  })
);

/**
 * @openapi
 * /auth/methods:
 *   get:
 *     summary: Sign-in methods this install offers
 *     description: Public. Tells the sign-in page whether to show "Sign in with Google" (D-084).
 *     tags: [Authentication]
 *     responses:
 *       200:
 *         description: The methods that are on
 */
router.get('/methods', (_req: Request, res: Response) => {
  // Google sends people back only to the address registered with it, which is
  // Helios's public address. A sign-in started anywhere else cannot finish, so
  // the sign-in page sends people there first.
  let address: string | null = null;
  try {
    const url = appUrl();
    address = url ? new URL(url).origin : null;
  } catch {
    address = null;
  }
  return successResponse(res, { google: googleSignInActive(), address });
});

export default router;