import { Router, Request, Response } from 'express';
import { isAdminRole } from '../utils/roles.js';
import { body, validationResult } from 'express-validator';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { PasswordSetupService } from '../services/password-setup.service.js';
import {
  successResponse,
  errorResponse,
  validationErrorResponse,
  unauthorizedResponse,
  notFoundResponse
} from '../utils/response.js';
import { ErrorCode } from '../types/error-codes.js';
import { securityAudit, AuditActions } from '../services/security-audit.service.js';
import { recordLastLogin } from '../lib/last-login.js';
import { setMustChangePassword } from '../lib/password-change-required.js';
import { mayHaveSession } from '../lib/session-gate.js';
import { appUrl } from '../config/public-address.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { googleSignInActive } from '../lib/auth.js';

const router = Router();

import { getJwtSecret } from '../config/secrets.js';
import { signInLimits } from '../middleware/rate-limits.js';

/**
 * @openapi
 * /auth/login:
 *   post:
 *     summary: User login
 *     description: |
 *       Authenticate with email and password to receive JWT tokens.
 *       Returns access and refresh tokens along with user details.
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: admin@example.com
 *               password:
 *                 type: string
 *                 format: password
 *                 example: "********"
 *     responses:
 *       200:
 *         description: Login successful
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
 *                   example: Login successful
 *                 data:
 *                   type: object
 *                   properties:
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *                     organization:
 *                       $ref: '#/components/schemas/Organization'
 *                     tokens:
 *                       type: object
 *                       properties:
 *                         accessToken:
 *                           type: string
 *                           description: JWT access token (24h expiry)
 *                         refreshToken:
 *                           type: string
 *                           description: JWT refresh token (7d expiry)
 *                         expiresIn:
 *                           type: integer
 *                           example: 86400
 *                           description: Token expiry time in seconds
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         description: Invalid credentials
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               success: false
 *               error:
 *                 code: UNAUTHORIZED
 *                 message: Invalid email or password
 *       403:
 *         description: |
 *           Two-factor sign-in is on for this account. This route issues no
 *           token for it; sign in on the web page, which asks for the code.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       429:
 *         description: Too many refused attempts from this address or for this account (10 per 15 minutes)
 */
router.post('/login',
  ...signInLimits(),
  [
    body('email').isEmail().withMessage('Valid email is required').normalizeEmail(),
    body('password').notEmpty().withMessage('Password is required')
  ],
  asyncHandler(async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return validationErrorResponse(res, errors.array().map(e => ({
        field: (e as any).path || (e as any).param,
        message: e.msg
      })));
    }

    const { email, password } = req.body;

    // Find user with admin/employee flags
    const result = await db.query(
      `SELECT id, email, password_hash, first_name, last_name, role, is_active, status, deleted_at, organization_id,
              COALESCE(is_external_admin, false) as is_external_admin,
              COALESCE(two_factor_enabled, false) as two_factor_enabled,
              default_view
       FROM organization_users
       WHERE email = $1`,
      [email.toLowerCase()]
    );

    if (result.rows.length === 0) {
      // Log failed login attempt (user not found) - need org ID for audit
      // Since we don't know org, use a placeholder or skip detailed audit
      logger.warn('Failed login attempt - user not found', { email });
      return unauthorizedResponse(res, 'Invalid email or password');
    }

    const user = result.rows[0];

    // The same gate as every other sign-in: no token for a deactivated,
    // suspended or deleted person.
    if (!mayHaveSession(user)) {
      // Log disabled account login attempt
      await securityAudit.logAuth({
        action: AuditActions.AUTH_LOGIN_FAILURE,
        outcome: 'blocked',
        userId: user.id,
        email: user.email,
        organizationId: user.organization_id,
        ip: req.ip || undefined,
        userAgent: req.get('User-Agent'),
        requestId: req.requestId,
        errorMessage: 'Account is disabled',
      });
      return unauthorizedResponse(res, 'Account is disabled');
    }

    // Verify password
    const isPasswordValid = await bcrypt.compare(password, user.password_hash);

    if (!isPasswordValid) {
      logger.warn('Failed login attempt', { email });
      // Log failed password attempt
      await securityAudit.logAuth({
        action: AuditActions.AUTH_LOGIN_FAILURE,
        outcome: 'failure',
        userId: user.id,
        email: user.email,
        organizationId: user.organization_id,
        ip: req.ip || undefined,
        userAgent: req.get('User-Agent'),
        requestId: req.requestId,
        errorMessage: 'Invalid password',
      });
      return unauthorizedResponse(res, 'Invalid email or password');
    }

    // This route has no code step. A person with two-factor sign-in on gets no
    // token here; the web sign-in page asks for the code.
    if (user.two_factor_enabled === true) {
      await securityAudit.logAuth({
        action: AuditActions.AUTH_LOGIN_FAILURE,
        outcome: 'blocked',
        userId: user.id,
        email: user.email,
        organizationId: user.organization_id,
        ip: req.ip || undefined,
        userAgent: req.get('User-Agent'),
        requestId: req.requestId,
        errorMessage: 'Two-factor sign-in is on; use the web sign-in page',
      });
      return errorResponse(
        res,
        ErrorCode.FORBIDDEN,
        'Two-factor sign-in is on for this account. Sign in on the Helios web page, which asks for your code.'
      );
    }

    // Determine if user is external admin
    const isExternalAdmin = user.is_external_admin === true;

    // Generate tokens (include isExternalAdmin for access control)
    const accessToken = jwt.sign(
      { userId: user.id, email: user.email, role: user.role, organizationId: user.organization_id, isExternalAdmin, type: 'access' },
      getJwtSecret(),
      { expiresIn: '24h' }
    );

    const refreshToken = jwt.sign(
      { userId: user.id, email: user.email, role: user.role, organizationId: user.organization_id, isExternalAdmin, type: 'refresh' },
      getJwtSecret(),
      { expiresIn: '7d' }
    );

    // Update last login (the same helper the session sign-in path uses)
    await recordLastLogin(user.id);

    // Log login to legacy audit_logs table (for backwards compatibility)
    await db.query(
      `INSERT INTO audit_logs (user_id, organization_id, action, resource, ip_address, user_agent)
       VALUES ($1, $2, 'login', 'auth', $3, $4)`,
      [user.id, user.organization_id, req.ip, req.get('User-Agent') || 'Unknown']
    );

    // Log to security audit (comprehensive)
    await securityAudit.logAuth({
      action: AuditActions.AUTH_LOGIN_SUCCESS,
      outcome: 'success',
      userId: user.id,
      email: user.email,
      organizationId: user.organization_id,
      ip: req.ip || undefined,
      userAgent: req.get('User-Agent'),
      requestId: req.requestId,
    });

    // Get organization details
    const orgResult = await db.query(
      'SELECT id, name, domain FROM organizations WHERE id = $1',
      [user.organization_id]
    );

    const organization = orgResult.rows[0];

    logger.info('User logged in successfully', {
      userId: user.id,
      email: user.email,
      role: user.role
    });

    // Determine access capabilities
    // isExternalAdmin already determined above for JWT
    const isAdmin = isAdminRole(user.role);
    const isEmployee = !isExternalAdmin; // Internal users are employees

    // Determine default view
    // External admin: always admin
    // Internal admin: use saved preference or default to admin
    // Regular user: always user
    let defaultView = 'admin';
    if (!isAdmin) {
      defaultView = 'user';
    } else if (isEmployee) {
      // Internal admin - check for saved preference from default_view column
      if (user.default_view === 'user') {
        defaultView = 'user';
      }
    }

    return successResponse(res, {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        role: user.role,
        organizationId: user.organization_id,
        // Access control flags
        isAdmin,
        isEmployee,
        isExternalAdmin,
        canAccessAdminUI: isAdmin,
        canAccessUserUI: isEmployee,
        canSwitchViews: isAdmin && isEmployee,
        defaultView
      },
      organization: {
        id: organization.id,
        name: organization.name,
        domain: organization.domain
      },
      tokens: {
        accessToken,
        refreshToken,
        expiresIn: 86400
      },
      message: 'Login successful'
    });
  })
);

/**
 * @openapi
 * /auth/verify:
 *   get:
 *     summary: Verify token validity
 *     description: |
 *       Verify that the current JWT token is valid and return user details.
 *       Use this endpoint to check authentication status on page load.
 *     tags: [Authentication]
 *     security:
 *       - BearerAuth: []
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
 *                     user:
 *                       $ref: '#/components/schemas/User'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/verify', asyncHandler(async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return unauthorizedResponse(res, 'No token provided');
  }

  const token = authHeader.substring(7); // Remove 'Bearer ' prefix

  try {
    const decoded = jwt.verify(token, getJwtSecret()) as any;

    // Verify user still exists and is active
    const result = await db.query(
      `SELECT id, email, first_name, last_name, role, is_active, status, deleted_at, organization_id,
              COALESCE(is_external_admin, false) as is_external_admin,
              default_view
       FROM organization_users
       WHERE id = $1`,
      [decoded.userId]
    );

    if (result.rows.length === 0) {
      return unauthorizedResponse(res, 'User not found');
    }

    const user = result.rows[0];

    if (!mayHaveSession(user)) {
      return unauthorizedResponse(res, 'Account is disabled');
    }

    // Determine access capabilities
    const isAdmin = isAdminRole(user.role);
    const isExternalAdmin = user.is_external_admin === true;
    const isEmployee = !isExternalAdmin; // Internal users are employees

    // Determine default view
    let defaultView = 'admin';
    if (!isAdmin) {
      defaultView = 'user';
    } else if (isEmployee) {
      if (user.default_view === 'user') {
        defaultView = 'user';
      }
    }

    return successResponse(res, {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        role: user.role,
        organizationId: user.organization_id,
        // Access control flags
        isAdmin,
        isEmployee,
        isExternalAdmin,
        canAccessAdminUI: isAdmin,
        canAccessUserUI: isEmployee,
        canSwitchViews: isAdmin && isEmployee,
        defaultView
      }
    });
  } catch (error: any) {
    logger.warn('Token verification failed', { error: error.message });
    return unauthorizedResponse(res, 'Invalid or expired token');
  }
}));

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
    'SELECT email, first_name, last_name FROM organization_users WHERE id = $1',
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

    // D-084 (2): someone with a Google account gets the same password on
    // Google, with no forced change: they chose it and nobody else saw it.
    // Google first; if Google refuses (its own password rules), nothing changes
    // in Helios and the link still works.
    const account = (await db.query(
      'SELECT organization_id, email, google_workspace_id FROM organization_users WHERE id = $1',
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

    // Hash the new password
    const passwordHash = await bcrypt.hash(password, 12);

    // Update user password and activate account
    await db.query(
      `UPDATE organization_users
       SET password_hash = $1, status = 'active', is_active = true
       WHERE id = $2`,
      [passwordHash, userId]
    );

    // The person chose this password themselves.
    await setMustChangePassword(userId, false);

    // Mark token as used
    await PasswordSetupService.markTokenAsUsed(token);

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