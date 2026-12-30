import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { PasswordSetupService } from '../services/password-setup.service.js';
import { fail, notFound, ok } from '../lib/api-reply.js';
import { setMustChangePassword } from '../lib/password-change-required.js';
import { appUrl } from '../config/public-address.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { googleSignInActive } from '../lib/auth.js';
import { activateAccount, pinnedProviderKey, setPassword } from '../lib/accounts.js';
import { asGoogleAccountId } from '../lib/vendor-account.js';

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
 *                 data:
 *                   type: object
 *                   properties:
 *                     email:
 *                       type: string
 *                       format: email
 *                     first_name:
 *                       type: string
 *                     last_name:
 *                       type: string
 *       400:
 *         description: "No token (`token_required`), or an invalid or expired token, or the account is not active (`invalid_token`)"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: object
 *                   required: [code, message]
 *                   properties:
 *                     code:
 *                       type: string
 *                       example: invalid_token
 *                     message:
 *                       type: string
 *                     details:
 *                       type: object
 *       404:
 *         description: The person of the link no longer exists (`not_found`)
 */
router.post('/verify-setup-token', asyncHandler(async (req: Request, res: Response) => {
  const token = req.body?.token;

  if (typeof token !== 'string' || !token) {
    return fail(res, 400, 'token_required', 'Token is required');
  }

  const verification = await PasswordSetupService.verifyToken(token);

  if (!verification.valid) {
    return fail(res, 400, 'invalid_token', verification.error || 'Invalid token');
  }

  // Get user info for display (without sensitive data)
  const userResult = await db.query(
    'SELECT email, first_name, last_name FROM person_directory WHERE id = $1',
    [verification.userId]
  );

  if (userResult.rows.length === 0) {
    return notFound(res, 'User not found');
  }

  const user = userResult.rows[0];

  return ok(res, {
    email: user.email,
    first_name: user.first_name,
    last_name: user.last_name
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
 *                 data:
 *                   type: object
 *                   properties:
 *                     google_password_set:
 *                       type: boolean
 *                       description: True when the same password was set on the person's Google account
 *                     message:
 *                       type: string
 *                       example: Password set successfully
 *       400:
 *         description: "A field is missing or too short (`validation_failed`, field names in `details.fields`), the link is invalid (`invalid_token`), or Google refused the password (`google_refused_password`)"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: object
 *                   required: [code, message]
 *                   properties:
 *                     code:
 *                       type: string
 *                       example: validation_failed
 *                     message:
 *                       type: string
 *                     details:
 *                       type: object
 *       409:
 *         description: The account signs in with Google (`google_sign_in_account`)
 */
router.post('/setup-password',
  [
    body('token').notEmpty().withMessage('Token is required'),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters long')
  ],
  asyncHandler(async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      // Field names and the rule broken only: never the submitted values.
      return fail(res, 400, 'validation_failed', 'Validation failed', {
        fields: errors.array().map(e => ({
          field: (e as any).path || (e as any).param,
          message: e.msg
        })),
      });
    }

    const { token, password } = req.body;

    // Verify token
    const verification = await PasswordSetupService.verifyToken(token);

    if (!verification.valid) {
      return fail(res, 400, 'invalid_token', verification.error || 'Invalid or expired token');
    }

    const userId = verification.userId!;

    // An account that signs in with Google never gets a Helios password.
    const provider = await pinnedProviderKey(userId);
    if (provider && provider !== 'credential') {
      return fail(
        res,
        409,
        'google_sign_in_account',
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
      const googleId = asGoogleAccountId(account.google_workspace_id);
      if (!googleId) {
        return fail(
          res,
          409,
          'not_linked',
          'The Google account Helios has on record for you is not an account id, so your password cannot be set there. Nothing was changed. Ask your administrator to link your Google account, then use this link again.'
        );
      }
      const g = await googleWorkspaceService.setUserPassword(account.organization_id, googleId, password);
      if (!g.success) {
        return fail(
          res,
          400,
          'google_refused_password',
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
    return ok(res, {
      google_password_set: googlePasswordSet,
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
  return ok(res, { google: googleSignInActive(), address });
});

export default router;