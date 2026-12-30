import { requirePermission } from '../middleware/require-permission.js';
import { guardTarget } from '../lib/account-guard.js';
import { Router, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { sessionHolds } from '../utils/roles.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { oauthTokenSyncService } from '../services/oauth-token-sync.service.js';
import { securityAudit, AuditActions, type AuditLogEntry } from '../services/security-audit.service.js';
import { appAccessActivitySync } from '../services/app-access-activity-sync.service.js';
import { buildRegisterSummary } from '../lib/app-access-register.js';
import { googleScopesForPath } from '../config/google-scopes.js';
import { fail, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { refuseForbidden, refuseSignedOut } from '../lib/refusals.js';
import { orgOf } from '../lib/signature-replies.js';
import { refuseRetiredNames, retiredValueCheck } from '../lib/retired-names.js';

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

const refuseOldAppNames = refuseRetiredNames({ riskLevel: 'risk_level', sortBy: 'sort_by', sortOrder: 'sort_order' });
/** The old values of `sort_by`: an unknown one would sort by the default and look right. */
const refusedOldSort = retiredValueCheck({ userCount: 'person_count', lastSeen: 'last_seen_at' });
/** `sort_by`, as the service takes it. */
const APP_SORTS = { person_count: 'userCount', last_seen_at: 'lastSeen', name: 'name' } as const;

type AuditOutcome = Omit<AuditLogEntry, 'organizationId'>;

/** Writes the audit rows of one revoke: the caller, the target, and one request id on every row. */
function revokeAudit(
  req: Request,
  organizationId: string,
  target: Pick<AuditLogEntry, 'targetType' | 'targetIdentifier' | 'changesBefore'>,
) {
  const requestId = req.requestId || randomUUID();
  const row = <T>(write: (entry: AuditLogEntry) => Promise<T>) => (outcome: AuditOutcome) =>
    write({ organizationId, actorId: req.user?.userId, actorEmail: req.user?.email || 'unknown', ...target, requestId, ...outcome });
  return {
    /** Rejects when the row cannot be written, so the act can be refused. */
    required: row((entry) => securityAudit.logRequired(entry)),
    /** Best-effort: never rejects. */
    log: row((entry) => securityAudit.log(entry)),
  };
}

// All routes require authentication
router.use(authenticateToken);

/**
 * @openapi
 * /organization/security/2fa-status:
 *   get:
 *     summary: Get 2FA enrollment status for all users
 *     description: Returns 2FA enrollment summary and per-user status. Legacy endpoint (Google Workspace only). Use /unified-2fa for multi-source status.
 *     tags: [Security]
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
 *                         not_enrolled:
 *                           type: integer
 *                         percentage:
 *                           type: number
 *                     people:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           email:
 *                             type: string
 *                           first_name:
 *                             type: string
 *                           last_name:
 *                             type: string
 *                           is_enrolled_2sv:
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
      filteredUsers = data.users.filter(u => u.is_enrolled_2sv);
    } else if (filter === 'not-enrolled') {
      filteredUsers = data.users.filter(u => !u.is_enrolled_2sv);
    }

    // A report: the organization's summary and the people it counts, together.
    return ok(res, {
      summary: data.summary,
      people: filteredUsers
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
 *                         not_enrolled:
 *                           type: integer
 *                         percentage:
 *                           type: number
 *                         by_source:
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
 *                     people:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           email:
 *                             type: string
 *                           first_name:
 *                             type: string
 *                           last_name:
 *                             type: string
 *                           source:
 *                             type: string
 *                             enum: [helios, google, m365]
 *                           is_enrolled:
 *                             type: boolean
 *                           is_enforced:
 *                             type: boolean
 *                           updated_at:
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

    return ok(res, {
      summary: {
        total: data.summary.total,
        enrolled: data.summary.enrolled,
        not_enrolled: data.summary.notEnrolled,
        percentage: data.summary.percentage,
        by_source: data.summary.bySource
      },
      people: data.users.map(user => ({
        email: user.email,
        first_name: user.firstName,
        last_name: user.lastName,
        source: user.source,
        is_enrolled: user.isEnrolled,
        is_enforced: user.isEnforced,
        updated_at: user.updatedAt
      }))
    });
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
 *                           is_enrolled:
 *                             type: boolean
 *                           is_enforced:
 *                             type: boolean
 *                           updated_at:
 *                             type: string
 *                             format: date-time
 *                     any_enrolled:
 *                       type: boolean
 *                     all_enrolled:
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
      two_factor: security.two_factor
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
 *     parameters:
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search by app name
 *       - in: query
 *         name: risk_level
 *         schema:
 *           type: string
 *           enum: [low, medium, high, unknown]
 *         description: Filter by risk level
 *       - in: query
 *         name: sort_by
 *         schema:
 *           type: string
 *           enum: [person_count, last_seen_at, name]
 *         default: person_count
 *       - in: query
 *         name: sort_order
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
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       client_id:
 *                         type: string
 *                       display_name:
 *                         type: string
 *                       scopes:
 *                         type: array
 *                         items:
 *                           type: string
 *                       risk_level:
 *                         type: string
 *                       person_count:
 *                         type: integer
 *                       first_seen_at:
 *                         type: string
 *                         format: date-time
 *                       last_seen_at:
 *                         type: string
 *                         format: date-time
 *                 next_cursor:
 *                   type: string
 *                   nullable: true
 */
router.get('/oauth-apps', requirePermission('security:read'), refuseOldAppNames, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    if (refusedOldSort(res, req.query.sort_by)) return;
    const q = readListQuery(req, res, 50);
    if (!q) return;

    const data = await oauthTokenSyncService.getConnectedApps(organizationId, {
      search: req.query.search as string,
      riskLevel: req.query.risk_level as string,
      sortBy: APP_SORTS[req.query.sort_by as keyof typeof APP_SORTS],
      sortOrder: req.query.sort_order as 'asc' | 'desc',
      // One row more than asked for says whether there is another page.
      limit: q.limit + 1,
      offset: q.offset
    });

    return listReply(res, data.apps.map(app => ({
      client_id: app.clientId,
      display_name: app.displayName,
      scopes: app.scopes,
      risk_level: app.riskLevel,
      person_count: app.userCount,
      first_seen_at: app.firstSeenAt,
      last_seen_at: app.lastSeenAt
    })), q);
  } catch {
    logger.error('Failed to get connected apps', orgOf(req));
    return serverError(res, 'Failed to get connected apps');
  }
});

/**
 * @openapi
 * /organization/security/oauth-apps/{client_id}/users:
 *   get:
 *     summary: Get users who have granted access to a specific app
 *     tags: [Security]
 *     parameters:
 *       - in: path
 *         name: client_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: List of users with this app
 */
router.get('/oauth-apps/:client_id/users', requirePermission('security:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const q = readListQuery(req, res);
    if (!q) return;

    const { client_id: clientId } = req.params;
    const users = await oauthTokenSyncService.getAppUsers(organizationId, clientId, { limit: q.limit + 1, offset: q.offset });

    return listReply(res, users, q);
  } catch {
    logger.error('Failed to get app users', orgOf(req));
    return serverError(res, 'Failed to get app users');
  }
});

/**
 * @openapi
 * /organization/security/oauth-apps/{client_id}:
 *   delete:
 *     operationId: revoke_oauth_app_for_all_users
 *     summary: Revoke a connected app from all users
 *     description: >-
 *       Removes the app's access to the Google account of every person who granted it, at
 *       Google.
 *     tags: [Security]
 *     parameters:
 *       - in: path
 *         name: client_id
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
 *                     revoked_count:
 *                       type: integer
 *                     failed_count:
 *                       type: integer
 */
router.delete('/oauth-apps/:client_id', requirePermission('security:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const { client_id: clientId } = req.params;

    // A revocation must not happen without a record. The revoke happens at
    // Google, outside any database transaction, so the request is recorded
    // first and the revoke is refused if that write fails. Both entries carry
    // the same request id. The app is named by its client id in
    // target_name (target_id holds uuids only).
    const audit = revokeAudit(req, organizationId, { targetType: 'oauth_app', targetIdentifier: clientId });
    try {
      await audit.required({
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
    await audit.log({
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
      revoked_count: result.revokedCount,
      failed_count: result.failedCount,
      not_revoked: result.failedUsers ?? [],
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
 *     operationId: sync_security_oauth_apps
 *     summary: Trigger manual OAuth token sync
 *     description: Syncs OAuth tokens from Google Workspace for all users
 *     tags: [Security]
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
      apps_found: result.appsFound,
      tokens_processed: result.tokensProcessed,
      processed_person_count: result.usersProcessed,
      errors: result.errors
    });
  } catch {
    logger.error('Failed to sync OAuth tokens', orgOf(req));
    return serverError(res, 'Failed to sync OAuth tokens');
  }
});

/** Google pages the app register links to (Google Admin console). */
export const APP_ACCESS_LINKS = {
  google_settings: 'https://admin.google.com/ac/owl/settings',
  pending_review: 'https://admin.google.com/ac/owl/list?tab=pendingReviewApps',
  accessed_apps: 'https://admin.google.com/ac/owl/list?tab=apps',
  configured_apps: 'https://admin.google.com/ac/owl/list?tab=configuredApps',
  guide_id: 'guide-app-access-safeguard',
  /** Where an admin authorises Helios's scopes, including the optional Policy API one. */
  domain_wide_delegation: 'https://admin.google.com/ac/owl/domainwidedelegation',
  /** The Cloud Identity API page in Google Cloud, for when the API is off in the project. */
  cloud_identity_api: 'https://console.cloud.google.com/apis/library/cloudidentity.googleapis.com',
  /** The scope the setting read needs (optional, read-only). */
  policy_scope: googleScopesForPath('GET', 'v1/policies').scopes[0],
} as const;

/**
 * @openapi
 * /organization/security/app-access/summary:
 *   get:
 *     summary: App register summary (workspace posture, access requests, refused sign-ins, app decisions)
 *     description: Read from Google's report events stored by the app access pull. Admin only.
 *     tags: [Security]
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
 * /organization/security/users/{email}/oauth-tokens:
 *   get:
 *     summary: Get OAuth tokens for a specific user
 *     tags: [Security]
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
      client_id: token.clientId,
      display_name: token.displayName,
      scopes: token.scopes,
      native_app: token.nativeApp,
      last_time_used: token.lastTimeUsed,
      synced_at: token.syncedAt
    })), q);
  } catch {
    logger.error('Failed to get user tokens', orgOf(req));
    return serverError(res, 'Failed to get user tokens');
  }
});

/**
 * @openapi
 * /organization/security/users/{email}/oauth-tokens/{client_id}:
 *   delete:
 *     operationId: revoke_user_oauth_token
 *     summary: Revoke one app's access to a person's account
 *     description: >-
 *       Removes the app's access to this person's Google account, at Google. Other people's are
 *       not affected.
 *     tags: [Security]
 *     parameters:
 *       - in: path
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: client_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Token revoked successfully
 *       404:
 *         description: Token not found
 */
router.delete('/users/:email/oauth-tokens/:client_id', requirePermission('security:write'), guardTarget('email'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const { email, client_id: clientId } = req.params;

    // As for the all-users revoke above: record the request first (refuse if
    // that fails), revoke, then record the real outcome under the same request
    // id. The record names the app as well as the person.
    const audit = revokeAudit(req, organizationId, { targetType: 'oauth_token', targetIdentifier: email, changesBefore: { clientId } });
    try {
      await audit.required({
        action: AuditActions.SECURITY_TOKEN_REVOKE_REQUESTED,
        outcome: 'success',
      });
    } catch {
      return fail(res, 500, 'audit_failed',
        'Not revoked: the action could not be recorded in the audit log. Nothing was changed.');
    }

    const result = await oauthTokenSyncService.revokeToken(organizationId, email, clientId);

    await audit.log({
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
      client_id: clientId
    });
  } catch {
    logger.error('Failed to revoke token', orgOf(req));
    return serverError(res, 'Failed to revoke token');
  }
});

/**
 * @openapi
 * /organization/security/users/{email}/security:
 *   get:
 *     operationId: get_user_security
 *     summary: Get security overview for a specific user
 *     description: Returns unified 2FA status (Helios + Google), passkeys, and connected apps for a user
 *     tags: [Security]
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
 *                     two_factor:
 *                       type: object
 *                       properties:
 *                         helios:
 *                           type: object
 *                           properties:
 *                             is_enrolled:
 *                               type: boolean
 *                         google:
 *                           type: object
 *                           properties:
 *                             is_enrolled:
 *                               type: boolean
 *                             is_enforced:
 *                               type: boolean
 *                         any_enrolled:
 *                           type: boolean
 *                         all_enrolled:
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
 *                               created_at:
 *                                 type: string
 *                                 format: date-time
 *                     connected_apps:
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

    // Both sources of two-factor sign-in, in one answer
    const heliosSource = unified2FA?.sources.find(s => s.source === 'helios');
    const googleSource = unified2FA?.sources.find(s => s.source === 'google');

    return ok(res, {
      email,
      two_factor: {
        helios: heliosSource ? {
          is_enrolled: heliosSource.is_enrolled,
          updated_at: heliosSource.updated_at
        } : null,
        google: googleSource ? {
          is_enrolled: googleSource.is_enrolled,
          is_enforced: googleSource.is_enforced,
          updated_at: googleSource.updated_at
        } : (security?.two_factor || null),
        any_enrolled: unified2FA?.any_enrolled || false,
        all_enrolled: unified2FA?.all_enrolled || false
      },
      passkeys: passkeys ? {
        count: passkeys.count,
        devices: passkeys.devices
      } : null,
      connected_apps: (security?.tokens || []).map(token => ({
        id: token.id,
        client_id: token.clientId,
        display_name: token.displayName,
        scopes: token.scopes,
        native_app: token.nativeApp,
        last_time_used: token.lastTimeUsed
      }))
    });
  } catch {
    logger.error('Failed to get user security', orgOf(req));
    return serverError(res, 'Failed to get user security');
  }
});

export default router;
