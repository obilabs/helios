import { requirePermission } from '../middleware/require-permission.js';
import { guardTarget } from '../lib/account-guard.js';
import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { sessionHolds } from '../utils/roles.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { oauthTokenSyncService } from '../services/oauth-token-sync.service.js';
import { securityAudit, AuditActions } from '../services/security-audit.service.js';
import { appAccessActivitySync } from '../services/app-access-activity-sync.service.js';
import { buildRegisterSummary } from '../lib/app-access-register.js';
import { googleScopesForPath } from '../config/google-scopes.js';
import { fail, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { refuseForbidden, refuseSignedOut } from '../lib/refusals.js';
import { orgOf } from '../lib/signature-replies.js';

/*
 * Replies are core's shapes (lib/api-reply.ts):
 *
 *   200 { data }                 a 2FA report, one person's status or security overview,
 *                                the app register, a sync or revoke result
 *   200 { data, next_cursor }    the connected apps, an app's users, a person's tokens
 *   400 invalid_request          `limit` outside 1 to 500, or a cursor this server did not issue
 *   401 unauthorized             the session carries no organization
 *   403 forbidden                another person's security details without security:read
 *   404 not_found                no such person
 *   409 not_configured           a token sync while Google Workspace is not connected
 *   500 audit_failed             a revoke that could not be recorded first (nothing changed)
 *   500 revoke_failed            Google did not revoke the token (fixed text)
 *   500 internal_error           fixed text; never what the database or Google said
 *
 * A failure is logged with fixed text and the organization id only.
 */

const router = Router();

/** 401: the session carries no organization. */
const noOrganization = (res: Response) => refuseSignedOut(res, 'Organization not found');

// All routes require authentication
router.use(authenticateToken);

/**
 * @openapi
 * /organization/security/2fa-status:
 *   get:
 *     summary: Get 2FA enrollment status for all users
 *     description: Returns 2FA enrollment summary and per-user status. Legacy endpoint (Google Workspace only). Use /unified-2fa for multi-source status.
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: filter
 *         schema:
 *           type: string
 *           enum: [all, enrolled, not-enrolled]
 *         description: Filter users by 2FA status
 *     responses:
 *       200:
 *         description: 2FA status data
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     summary:
 *                       type: object
 *                       properties:
 *                         total:
 *                           type: integer
 *                         enrolled:
 *                           type: integer
 *                         notEnrolled:
 *                           type: integer
 *                         percentage:
 *                           type: number
 *                     users:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           email:
 *                             type: string
 *                           firstName:
 *                             type: string
 *                           lastName:
 *                             type: string
 *                           isEnrolled2Sv:
 *                             type: boolean
 *                           last_sign_in_at:
 *                             type: string
 *                             format: date-time
 *       401:
 *         $ref: '#/components/responses/UnauthorizedError'
 */
router.get('/2fa-status', requirePermission('security:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const filter = req.query.filter as string || 'all';
    const data = await oauthTokenSyncService.get2FAStatus(organizationId);

    // Apply filter if specified
    let filteredUsers = data.users;
    if (filter === 'enrolled') {
      filteredUsers = data.users.filter(u => u.isEnrolled2Sv);
    } else if (filter === 'not-enrolled') {
      filteredUsers = data.users.filter(u => !u.isEnrolled2Sv);
    }

    // A report: the organization's summary and the people it counts, together.
    return ok(res, {
      summary: data.summary,
      users: filteredUsers
    });
  } catch {
    logger.error('Failed to get 2FA status', orgOf(req));
    return serverError(res, 'Failed to get 2FA status');
  }
});

/**
 * @openapi
 * /organization/security/unified-2fa:
 *   get:
 *     summary: Get unified 2FA status across all identity sources
 *     description: Returns 2FA enrollment status from Helios, Google Workspace, and M365
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: source
 *         schema:
 *           type: string
 *           enum: [all, helios, google, m365]
 *         description: Filter by identity source
 *       - in: query
 *         name: email
 *         schema:
 *           type: string
 *         description: Filter by specific user email
 *       - in: query
 *         name: filter
 *         schema:
 *           type: string
 *           enum: [all, enrolled, not-enrolled]
 *         description: Filter users by 2FA status
 *     responses:
 *       200:
 *         description: Unified 2FA status data
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     summary:
 *                       type: object
 *                       properties:
 *                         total:
 *                           type: integer
 *                         enrolled:
 *                           type: integer
 *                         notEnrolled:
 *                           type: integer
 *                         percentage:
 *                           type: number
 *                         bySource:
 *                           type: object
 *                           properties:
 *                             helios:
 *                               type: object
 *                               properties:
 *                                 total:
 *                                   type: integer
 *                                 enrolled:
 *                                   type: integer
 *                             google:
 *                               type: object
 *                               properties:
 *                                 total:
 *                                   type: integer
 *                                 enrolled:
 *                                   type: integer
 *                             m365:
 *                               type: object
 *                               properties:
 *                                 total:
 *                                   type: integer
 *                                 enrolled:
 *                                   type: integer
 *                     users:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           email:
 *                             type: string
 *                           firstName:
 *                             type: string
 *                           lastName:
 *                             type: string
 *                           source:
 *                             type: string
 *                             enum: [helios, google, m365]
 *                           isEnrolled:
 *                             type: boolean
 *                           isEnforced:
 *                             type: boolean
 *                           updatedAt:
 *                             type: string
 *                             format: date-time
 */
router.get('/unified-2fa', requirePermission('security:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const source = req.query.source as 'helios' | 'google' | 'm365' | 'all' | undefined;
    const email = req.query.email as string | undefined;
    const filter = req.query.filter as 'all' | 'enrolled' | 'not-enrolled' | undefined;

    const data = await oauthTokenSyncService.getUnified2FAStatus(organizationId, {
      source: source || 'all',
      email,
      filter: filter || 'all'
    });

    return ok(res, data);
  } catch {
    logger.error('Failed to get unified 2FA status', orgOf(req));
    return serverError(res, 'Failed to get unified 2FA status');
  }
});

/**
 * @openapi
 * /organization/security/unified-2fa/{email}:
 *   get:
 *     summary: Get unified 2FA status for a specific user
 *     description: Returns 2FA status across all identity sources for a specific user
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: User's unified 2FA status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     email:
 *                       type: string
 *                     sources:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           source:
 *                             type: string
 *                             enum: [helios, google, m365]
 *                           isEnrolled:
 *                             type: boolean
 *                           isEnforced:
 *                             type: boolean
 *                           updatedAt:
 *                             type: string
 *                             format: date-time
 *                     anyEnrolled:
 *                       type: boolean
 *                     allEnrolled:
 *                       type: boolean
 *       404:
 *         description: User not found
 */
router.get('/unified-2fa/:email', requirePermission('security:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const { email } = req.params;
    const data = await oauthTokenSyncService.getUserUnified2FAStatus(organizationId, email);

    if (!data) {
      return notFound(res, 'User not found.');
    }

    return ok(res, data);
  } catch {
    logger.error('Failed to get user unified 2FA status', orgOf(req));
    return serverError(res, 'Failed to get user unified 2FA status');
  }
});

/**
 * @openapi
 * /organization/security/2fa-status/{email}:
 *   get:
 *     summary: Get 2FA status for a specific user
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: User 2FA status
 *       404:
 *         description: User not found
 */
router.get('/2fa-status/:email', requirePermission('security:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const { email } = req.params;
    const security = await oauthTokenSyncService.getUserSecurity(organizationId, email);

    if (!security) {
      return notFound(res, 'User not found.');
    }

    return ok(res, {
      email,
      twoFactor: security.twoFactor
    });
  } catch {
    logger.error('Failed to get user 2FA status', orgOf(req));
    return serverError(res, 'Failed to get user 2FA status');
  }
});

/**
 * @openapi
 * /organization/security/oauth-apps:
 *   get:
 *     summary: Get the connected apps in the organization (third-party apps people granted access)
 *     description: One row per third-party app, with the number of people who granted it access
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search by app name
 *       - in: query
 *         name: riskLevel
 *         schema:
 *           type: string
 *           enum: [low, medium, high, unknown]
 *         description: Filter by risk level
 *       - in: query
 *         name: sortBy
 *         schema:
 *           type: string
 *           enum: [userCount, lastSeen, name]
 *         default: userCount
 *       - in: query
 *         name: sortOrder
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *         default: desc
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           default: 0
 *     responses:
 *       200:
 *         description: Connected apps list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     summary:
 *                       type: object
 *                       properties:
 *                         totalApps:
 *                           type: integer
 *                         totalGrants:
 *                           type: integer
 *                     apps:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           clientId:
 *                             type: string
 *                           displayName:
 *                             type: string
 *                           scopes:
 *                             type: array
 *                             items:
 *                               type: string
 *                           riskLevel:
 *                             type: string
 *                           userCount:
 *                             type: integer
 *                           firstSeen:
 *                             type: string
 *                             format: date-time
 *                           lastSeen:
 *                             type: string
 *                             format: date-time
 */
router.get('/oauth-apps', requirePermission('security:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const q = readListQuery(req, res, 50);
    if (!q) return;

    const options = {
      search: req.query.search as string,
      riskLevel: req.query.riskLevel as string,
      sortBy: req.query.sortBy as 'userCount' | 'lastSeen' | 'name',
      sortOrder: req.query.sortOrder as 'asc' | 'desc',
      // One row more than asked for says whether there is another page.
      limit: q.limit + 1,
      offset: q.offset
    };

    const data = await oauthTokenSyncService.getConnectedApps(organizationId, options);

    return listReply(res, data.apps.map(app => ({
      clientId: app.clientId,
      displayName: app.displayName,
      scopes: app.scopes,
      riskLevel: app.riskLevel,
      userCount: app.userCount,
      firstSeen: app.firstSeenAt,
      lastSeen: app.lastSeenAt
    })), q);
  } catch {
    logger.error('Failed to get connected apps', orgOf(req));
    return serverError(res, 'Failed to get connected apps');
  }
});

/**
 * @openapi
 * /organization/security/oauth-apps/{clientId}/users:
 *   get:
 *     summary: Get users who have granted access to a specific app
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: clientId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: List of users with this app
 */
router.get('/oauth-apps/:clientId/users', requirePermission('security:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const q = readListQuery(req, res);
    if (!q) return;

    const { clientId } = req.params;
    const users = await oauthTokenSyncService.getAppUsers(organizationId, clientId, { limit: q.limit + 1, offset: q.offset });

    return listReply(res, users, q);
  } catch {
    logger.error('Failed to get app users', orgOf(req));
    return serverError(res, 'Failed to get app users');
  }
});

/**
 * @openapi
 * /organization/security/oauth-apps/{clientId}:
 *   delete:
 *     summary: Revoke a connected app from all users
 *     description: Bulk revokes the specified app from all users in the organization
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: clientId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Revoke result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     revokedCount:
 *                       type: integer
 *                     failedCount:
 *                       type: integer
 */
router.delete('/oauth-apps/:clientId', requirePermission('security:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const { clientId } = req.params;

    // A revocation must not happen without a record. The revoke happens at
    // Google, outside any database transaction, so the request is recorded
    // first and the revoke is refused if that write fails. Both entries carry
    // the same request id. The app is named by its client id in
    // target_identifier (target_id holds uuids only).
    const audit = {
      organizationId,
      actorId: req.user?.userId,
      actorEmail: req.user?.email || 'unknown',
      targetType: 'oauth_app',
      targetIdentifier: clientId,
      requestId: req.requestId || randomUUID(),
    };
    try {
      await securityAudit.logRequired({
        ...audit,
        action: AuditActions.SECURITY_BULK_REVOKE_REQUESTED,
        outcome: 'success',
      });
    } catch {
      return fail(res, 500, 'audit_failed',
        'Not revoked: the action could not be recorded in the audit log. Nothing was changed.');
    }

    const result = await oauthTokenSyncService.revokeAppFromAll(organizationId, clientId);

    // The outcome, after the act. Best-effort: the revoke is done at Google and
    // the requested row already exists; a failure here is logged and counted.
    await securityAudit.log({
      ...audit,
      action: AuditActions.SECURITY_BULK_REVOKE,
      outcome: result.success ? 'success' : result.revokedCount > 0 ? 'partial' : 'failure',
      changesAfter: {
        revokedCount: result.revokedCount,
        failedCount: result.failedCount,
        ...(result.errors.length > 0 ? { errors: result.errors } : {}),
        ...(result.cleanupErrors?.length > 0 ? { cleanupErrors: result.cleanupErrors } : {}),
      },
    });

    // Who still holds the app, by address. What Google said is kept in the
    // audit row above, not sent.
    return ok(res, {
      complete: result.success,
      revokedCount: result.revokedCount,
      failedCount: result.failedCount,
      notRevoked: result.failedUsers ?? [],
    });
  } catch {
    logger.error('Failed to bulk revoke connected app', orgOf(req));
    return serverError(res, 'Failed to revoke connected app');
  }
});

/**
 * @openapi
 * /organization/security/oauth-apps/sync:
 *   post:
 *     summary: Trigger manual OAuth token sync
 *     description: Syncs OAuth tokens from Google Workspace for all users
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Sync result
 */
router.post('/oauth-apps/sync', requirePermission('security:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    // Without Google there is nothing to read: say so rather than report
    // "Synced 0 apps from 0 users" as if the sync had looked and found none.
    if (!(await oauthTokenSyncService.isGoogleConnected(organizationId))) {
      return fail(
        res,
        409,
        'not_configured',
        'Google Workspace is not connected. Connect it in Settings > Google Workspace, then sync.'
      );
    }

    logger.info('Manual OAuth token sync triggered', { organizationId });

    const result = await oauthTokenSyncService.syncAllTokens(organizationId);

    return ok(res, {
      complete: result.success,
      appsFound: result.appsFound,
      tokensProcessed: result.tokensProcessed,
      usersProcessed: result.usersProcessed,
      errors: result.errors
    });
  } catch {
    logger.error('Failed to sync OAuth tokens', orgOf(req));
    return serverError(res, 'Failed to sync OAuth tokens');
  }
});

/** Google pages the app register links to (Google Admin console). */
export const APP_ACCESS_LINKS = {
  googleSettings: 'https://admin.google.com/ac/owl/settings',
  pendingReview: 'https://admin.google.com/ac/owl/list?tab=pendingReviewApps',
  accessedApps: 'https://admin.google.com/ac/owl/list?tab=apps',
  configuredApps: 'https://admin.google.com/ac/owl/list?tab=configuredApps',
  guideId: 'guide-app-access-safeguard',
  /** Where an admin authorises Helios's scopes, including the optional Policy API one. */
  domainWideDelegation: 'https://admin.google.com/ac/owl/domainwidedelegation',
  /** The Cloud Identity API page in Google Cloud, for when the API is off in the project. */
  cloudIdentityApi: 'https://console.cloud.google.com/apis/library/cloudidentity.googleapis.com',
  /** The scope the setting read needs (optional, read-only). */
  policyScope: googleScopesForPath('GET', 'v1/policies').scopes[0],
} as const;

/**
 * @openapi
 * /organization/security/app-access/summary:
 *   get:
 *     summary: App register summary (workspace posture, access requests, refused sign-ins, app decisions)
 *     description: Read from Google's report events stored by the app access pull. Admin only.
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Register summary
 */
router.get('/app-access/summary', requirePermission('security:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }
    const [events, pull, denyGroups, policy] = await Promise.all([
      appAccessActivitySync.loadEvents(organizationId),
      appAccessActivitySync.loadPullState(organizationId),
      appAccessActivitySync.loadDenyGroups(organizationId),
      appAccessActivitySync.loadPolicyState(organizationId),
    ]);
    // Org units named in setting changes; a name missing from the cached list
    // makes the service ask Google again.
    const named = [...new Set(events
      .filter((e: any) => e.eventName === 'CHANGE_UNCONFIGURED_APPS_ACCESS' && e.orgUnit)
      .map((e: any) => e.orgUnit as string))];
    const orgUnits = await appAccessActivitySync.loadOrgUnitTree(organizationId, Date.now(), named);
    return ok(res, {
      ...buildRegisterSummary(events, pull, new Date(), { orgUnits, denyGroups, policy }),
      links: APP_ACCESS_LINKS,
    });
  } catch {
    logger.error('Failed to build app register summary', orgOf(req));
    return serverError(res, 'Failed to load the app register');
  }
});

/**
 * @openapi
 * /organization/security/app-access/sync:
 *   post:
 *     summary: Read Google's app access events now
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Pull result
 */
router.post('/app-access/sync', requirePermission('security:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }
    const result = await appAccessActivitySync.pull(organizationId);
    // `success` here is the pull's outcome, inside `data`; the request itself succeeded.
    return ok(res, {
      success: result.success,
      fetched: result.fetched,
      stored: result.stored,
      truncated: result.truncated,
      ...(result.error ? { error: result.error } : {}),
      ...(result.policy ? { policy: result.policy } : {}),
    });
  } catch {
    logger.error('Failed to pull app access events', orgOf(req));
    return serverError(res, 'Failed to read app access events');
  }
});

/**
 * @openapi
 * /organization/users/{email}/oauth-tokens:
 *   get:
 *     summary: Get OAuth tokens for a specific user
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: User's OAuth tokens
 */
router.get('/users/:email/oauth-tokens', async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const { email } = req.params;

    // Admins may read any user's security details; everyone else only their own.
    // Your own, or anyone's with security:read.
    if (!sessionHolds(req.user, 'security:read') && (req.user?.email || '').toLowerCase() !== String(email).toLowerCase()) {
      return refuseForbidden(res, 'You can only view your own security details');
    }
    const q = readListQuery(req, res);
    if (!q) return;
    const tokens = await oauthTokenSyncService.getUserTokens(organizationId, email, { limit: q.limit + 1, offset: q.offset });

    return listReply(res, tokens.map(token => ({
      id: token.id,
      clientId: token.clientId,
      displayName: token.displayName,
      scopes: token.scopes,
      nativeApp: token.nativeApp,
      lastTimeUsed: token.lastTimeUsed,
      syncedAt: token.syncedAt
    })), q);
  } catch {
    logger.error('Failed to get user tokens', orgOf(req));
    return serverError(res, 'Failed to get user tokens');
  }
});

/**
 * @openapi
 * /organization/users/{email}/oauth-tokens/{clientId}:
 *   delete:
 *     summary: Revoke a specific OAuth token for a user
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: clientId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Token revoked successfully
 *       404:
 *         description: Token not found
 */
router.delete('/users/:email/oauth-tokens/:clientId', requirePermission('security:write'), guardTarget('email'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const { email, clientId } = req.params;

    // As for the all-users revoke above: record the request first (refuse if
    // that fails), revoke, then record the real outcome under the same request
    // id. The record names the app as well as the person.
    const audit = {
      organizationId,
      actorId: req.user?.userId,
      actorEmail: req.user?.email || 'unknown',
      targetType: 'oauth_token',
      targetIdentifier: email,
      changesBefore: { clientId },
      requestId: req.requestId || randomUUID(),
    };
    try {
      await securityAudit.logRequired({
        ...audit,
        action: AuditActions.SECURITY_TOKEN_REVOKE_REQUESTED,
        outcome: 'success',
      });
    } catch {
      return fail(res, 500, 'audit_failed',
        'Not revoked: the action could not be recorded in the audit log. Nothing was changed.');
    }

    const result = await oauthTokenSyncService.revokeToken(organizationId, email, clientId);

    await securityAudit.log({
      ...audit,
      action: AuditActions.SECURITY_TOKEN_REVOKE,
      outcome: result.success ? 'success' : 'failure',
      ...(result.success ? {} : { errorMessage: result.error }),
      ...(result.cleanupError ? { changesAfter: { cleanupError: result.cleanupError } } : {}),
    });

    if (!result.success) {
      // What Google said is in the audit row above; the reply is fixed text.
      return fail(res, 500, 'revoke_failed', 'The token could not be revoked. Nothing was changed in Helios.');
    }

    return ok(res, {
      revoked: true,
      email,
      clientId
    });
  } catch {
    logger.error('Failed to revoke token', orgOf(req));
    return serverError(res, 'Failed to revoke token');
  }
});

/**
 * @openapi
 * /organization/users/{email}/security:
 *   get:
 *     summary: Get security overview for a specific user
 *     description: Returns unified 2FA status (Helios + Google), passkeys, and connected apps for a user
 *     tags: [Security]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: User security information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     email:
 *                       type: string
 *                     twoFactor:
 *                       type: object
 *                       properties:
 *                         helios:
 *                           type: object
 *                           properties:
 *                             isEnrolled:
 *                               type: boolean
 *                         google:
 *                           type: object
 *                           properties:
 *                             isEnrolled:
 *                               type: boolean
 *                             isEnforced:
 *                               type: boolean
 *                         anyEnrolled:
 *                           type: boolean
 *                         allEnrolled:
 *                           type: boolean
 *                     passkeys:
 *                       type: object
 *                       properties:
 *                         count:
 *                           type: integer
 *                         devices:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               id:
 *                                 type: string
 *                               name:
 *                                 type: string
 *                               createdAt:
 *                                 type: string
 *                                 format: date-time
 *                     connectedApps:
 *                       type: array
 *                       items:
 *                         type: object
 *       404:
 *         description: User not found
 */
router.get('/users/:email/security', async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const { email } = req.params;

    // Admins may read any user's security details; everyone else only their own.
    // Your own, or anyone's with security:read.
    if (!sessionHolds(req.user, 'security:read') && (req.user?.email || '').toLowerCase() !== String(email).toLowerCase()) {
      return refuseForbidden(res, 'You can only view your own security details');
    }

    // Get unified 2FA status
    const unified2FA = await oauthTokenSyncService.getUserUnified2FAStatus(organizationId, email);

    // Get legacy security data (for OAuth tokens)
    const security = await oauthTokenSyncService.getUserSecurity(organizationId, email);

    // Get passkeys for this user
    const passkeys = await oauthTokenSyncService.getUserPasskeys(organizationId, email);

    // If neither source has data, user not found
    if (!unified2FA && !security) {
      return notFound(res, 'User not found.');
    }

    // Build unified twoFactor response
    const heliosSource = unified2FA?.sources.find(s => s.source === 'helios');
    const googleSource = unified2FA?.sources.find(s => s.source === 'google');

    return ok(res, {
      email,
      twoFactor: {
        helios: heliosSource ? {
          isEnrolled: heliosSource.isEnrolled,
          updatedAt: heliosSource.updatedAt
        } : null,
        google: googleSource ? {
          isEnrolled: googleSource.isEnrolled,
          isEnforced: googleSource.isEnforced,
          updatedAt: googleSource.updatedAt
        } : (security?.twoFactor || null),
        anyEnrolled: unified2FA?.anyEnrolled || false,
        allEnrolled: unified2FA?.allEnrolled || false
      },
      passkeys: passkeys ? {
        count: passkeys.count,
        devices: passkeys.devices
      } : null,
      connectedApps: (security?.tokens || []).map(token => ({
        id: token.id,
        clientId: token.clientId,
        displayName: token.displayName,
        scopes: token.scopes,
        nativeApp: token.nativeApp,
        lastTimeUsed: token.lastTimeUsed
      }))
    });
  } catch {
    logger.error('Failed to get user security', orgOf(req));
    return serverError(res, 'Failed to get user security');
  }
});

export default router;
