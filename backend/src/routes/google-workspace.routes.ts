import { requirePermission } from '../middleware/require-permission.js';
import { guardKnownTarget } from '../lib/account-guard.js';
import { Router, Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { logger } from '../utils/logger.js';
import { db } from '../database/connection.js';
import { AUDIT_REFUSAL, beginAudit } from '../lib/audited-change.js';
import { addGroupMember, googleMemberRole, peopleByEmail, removeGroupMember, requestActor, requestContext } from '../lib/group-members.js';
import { syncScheduler } from '../services/sync-scheduler.service.js';
import { authenticateToken } from '../middleware/auth.js';
import { decodeServiceAccountKey } from '../services/gw-credentials.js';
import { securityAudit, AuditActions } from '../services/security-audit.service.js';
import { activityTracker } from '../services/activity-tracker.service.js';
import { created, fail, listReply, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { serviceFailure, serviceReply } from '../lib/service-reply.js';
import { googleScopeGrants } from '../services/google-scope-grants.service.js';
import { upsertPlatformAccount } from '../lib/person-store.js';
import { disconnectPlatform, GOOGLE_DISCONNECTED } from '../lib/directory-link.js';

const router = Router();

/**
 * AUDIT TRAIL: every mutating directory operation in this router (create/update
 * user, group create/update, group membership changes, and credential setup)
 * must land in the compliance audit trail (core's `audit_logs`). Historically these Google-side
 * mutations wrote nothing of their own, so only the generic app-wide
 * auditMiddleware row (low-detail, wrong target_type) recorded them.
 *
 * `securityAudit.log()` writes a semantic, hash-chained row to
 * `audit_logs` and swallows its own errors, so a logging failure can
 * never break the mutation it records. Derive the actor from the authenticated
 * session (this whole router is behind `authenticateToken`).
 */
function auditActor(req: Request): {
  actorId?: string;
  actorEmail?: string;
  actorIp?: string;
  actorUserAgent?: string;
  organizationId?: string;
} {
  const user = (req as any).user || {};
  return {
    actorId: user.userId || user.id || undefined,
    actorEmail: user.email || undefined,
    actorIp: req.ip || undefined,
    actorUserAgent: req.get('User-Agent') || undefined,
    organizationId: user.organizationId || undefined,
  };
}

/**
 * SECURITY: deny by default.
 *
 * Every route in this router requires an authenticated session. Previously
 * `authenticateToken` was imported but applied to only 4 of 23 handlers, which
 * made the file *read* as guarded while leaving 19 routes open — including
 * `POST /setup`, which accepts a Google service-account credential blob and an
 * arbitrary organizationId and writes it with ON CONFLICT DO UPDATE. That
 * allowed an unauthenticated caller to overwrite any organization's Google
 * credentials.
 *
 * Do NOT add a route to this router that bypasses this. If a genuinely public
 * endpoint is ever needed, it belongs in a separate router with an explicit
 * justification, not an exception here.
 */
router.use(authenticateToken);

/**
 * Single-organization portal: the caller's organization IS the organization.
 * Several handlers below were written to read organizationId from the body
 * and the UI never sends it (Groups -> Create Group 400'd on 2026-09-07 with a
 * blank "Failed to create group"). Default it from the session; a body value
 * that disagrees with the session is refused rather than trusted.
 */
router.use((req: Request, res: Response, next: NextFunction) => {
  const sessionOrg = req.user?.organizationId;
  if (!sessionOrg) {
    return fail(res, 403, 'no_organization', 'No organization on this session');
  }
  const queryOrg = req.query?.organizationId;
  if (queryOrg !== undefined && queryOrg !== sessionOrg) {
    return fail(res, 403, 'organization_mismatch', 'organizationId does not match your session');
  }
  if (req.body && typeof req.body === 'object') {
    if (req.body.organizationId && req.body.organizationId !== sessionOrg) {
      return fail(res, 403, 'organization_mismatch', 'organizationId does not match your session');
    }
    if (!req.body.organizationId) req.body.organizationId = sessionOrg;
  }
  return next();
});

/**
 * Route parameters are only known once a route matches, so the body/query check
 * above cannot see them. Every `:organizationId` path parameter must equal the
 * session organization as well, so every route stays scoped to the caller's own
 * organization.
 */
router.param('organizationId', (req: Request, res: Response, next: NextFunction, value: string) => {
  if (!req.user?.organizationId || value !== req.user.organizationId) {
    return fail(res, 403, 'organization_mismatch', 'organizationId does not match your session');
  }
  return next();
});

/**
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`; lists (users,
 * cached users, org units, groups, group members, buildings, calendar
 * resources, calendar sharing) `{ data: [...], next_cursor }` with `limit`
 * (1 to 500, default 100) and `cursor`; errors `{ error: { code, message,
 * details? } }`. A Google service result keeps the status picked from its
 * error text (lib/service-reply.ts): 409 `not_configured`, 404 `not_found`,
 * 400 `invalid_request`, otherwise 502 `upstream_error`.
 *
 * Validation middleware: 400 `validation_failed`, the rules broken as the
 * message so the UI can show the reason, and the field names in
 * `details.fields`. Never the submitted values (one is a private key).
 */
const validateRequest = (req: Request, res: Response, next: NextFunction) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const list = errors.array();
    return fail(res, 400, 'validation_failed', list.map((e: any) => e.msg).join('; '), {
      fields: list.map((e: any) => ({ field: e.path ?? e.param, message: e.msg })),
    });
  }
  return next();
};

/**
 * @openapi
 * /api/v1/google-workspace/setup:
 *   post:
 *     summary: Setup Google Workspace integration
 *     description: |
 *       Upload service account credentials and configure Domain-Wide Delegation.
 *       Triggers initial sync after successful setup.
 *     tags: [Google Workspace]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [organizationId, domain, credentials]
 *             properties:
 *               organizationId:
 *                 type: string
 *                 format: uuid
 *               domain:
 *                 type: string
 *                 example: example.com
 *               adminEmail:
 *                 type: string
 *                 format: email
 *               credentials:
 *                 type: object
 *                 required: [client_email, private_key, client_id]
 *                 properties:
 *                   client_email:
 *                     type: string
 *                   private_key:
 *                     type: string
 *                   client_id:
 *                     type: string
 *     responses:
 *       200:
 *         description: Setup successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     message:
 *                       type: string
 *                     delegationInfo:
 *                       type: object
 *                     syncTriggered:
 *                       type: boolean
 *       400:
 *         description: "A field is missing (`validation_failed`, field names in `details.fields`), the organization is unknown (`organization_not_found`) or the credentials were not stored (`setup_failed`). Body: `{ error: { code, message, details? } }`."
 */
router.post('/setup', requirePermission('admin:full'), [
  body('organizationId').notEmpty().withMessage('Organization ID is required'),
  body('domain').notEmpty().withMessage('Domain is required'),
  body('organizationName').optional().notEmpty().withMessage('Organization name required if provided'),
  body('adminEmail').optional().isEmail().withMessage('Valid admin email required if provided'),
  body('credentials').isObject().withMessage('Service account credentials are required'),
  body('credentials.client_email').isEmail().withMessage('Valid service account email is required'),
  body('credentials.private_key').notEmpty().withMessage('Private key is required'),
  body('credentials.client_id').notEmpty().withMessage('Client ID is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organizationId, domain, adminEmail, credentials } = req.body;

    logger.info('Setting up Google Workspace DWD', { organizationId, domain });

    // Check if organization exists
    const orgResult = await db.query(
      'SELECT id FROM organizations WHERE id = $1',
      [organizationId]
    );

    if (orgResult.rows.length === 0) {
      return fail(res, 400, 'organization_not_found', 'Organization not found');
    }

    const result = await googleWorkspaceService.storeServiceAccountCredentials(
      organizationId,
      domain,
      credentials,
      adminEmail
    );

    if (result.success) {
      // AUDIT: storing/overwriting service-account credentials is a
      // security-critical credential change — record it in the audit trail.
      const actor = auditActor(req);
      await securityAudit.log({
        action: AuditActions.SERVICE_ACCOUNT_CONFIGURE,
        actionCategory: 'security',
        actorId: actor.actorId,
        actorEmail: actor.actorEmail,
        actorIp: actor.actorIp,
        actorUserAgent: actor.actorUserAgent,
        targetType: 'service_account',
        targetIdentifier: `google_workspace:${domain}`,
        organizationId,
        outcome: 'success',
        changesAfter: {
          domain,
          adminEmail: adminEmail || null,
          serviceAccountEmail: credentials?.client_email || null,
        },
      });

      // Start the periodic sync now. It used to be started only when the
      // backend booted, so an install that connected Google after start-up
      // (every new install) got one sync and then none until its next restart.
      syncScheduler.scheduleFromSettings(organizationId).catch((err) => {
        logger.error('Failed to schedule the periodic Google Workspace sync', { organizationId, error: err?.message });
      });
      syncScheduler.startTokenSync(organizationId).catch((err) => {
        logger.error('Failed to start the OAuth token sync', { organizationId, error: err?.message });
      });

      // Trigger initial sync after successful setup (do not wait for it)
      logger.info('Triggering initial sync after Google Workspace setup', { organizationId, domain });
      syncScheduler.manualSync(organizationId).then((syncResult) => {
        if (syncResult.success) {
          logger.info('Initial Google Workspace sync completed', {
            organizationId,
            domain,
            userCount: syncResult.stats?.total_users || 0
          });
        } else {
          logger.warn('Initial Google Workspace sync failed', {
            organizationId,
            domain,
            error: syncResult.message
          });
        }
      }).catch((err) => {
        logger.error('Initial Google Workspace sync error', {
          organizationId,
          domain,
          error: err.message
        });
      }).finally(() => {
        // Then the first login activity pull (the last 7 days), so the Login
        // Locations block has data without anyone opening Home.
        syncScheduler.pullLoginActivity(organizationId);
        // And which features Google granted, so Settings can show it from day one.
        googleScopeGrants.check(organizationId).catch((): void => undefined);
      });

      ok(res, {
        message: result.message,
        delegationInfo: googleWorkspaceService.getDomainWideDelegationInfo(),
        syncTriggered: true
      });
    } else {
      fail(res, 400, 'setup_failed', result.message || 'The credentials could not be stored.');
    }
  } catch (error: any) {
    logger.error('Google Workspace setup failed', { error: error.message });
    serverError(res, 'Internal server error during setup');
  }
});

/**
 * @openapi
 * /api/v1/google-workspace/test-connection:
 *   post:
 *     summary: Test connection with stored credentials
 *     description: Test Domain-Wide Delegation connection using credentials stored in the database.
 *     tags: [Google Workspace]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [organizationId, domain]
 *             properties:
 *               organizationId:
 *                 type: string
 *                 format: uuid
 *               domain:
 *                 type: string
 *               adminEmail:
 *                 type: string
 *                 format: email
 *     responses:
 *       200:
 *         description: The connection works
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     message:
 *                       type: string
 *                     details:
 *                       type: object
 *       400:
 *         description: "A field is missing (`validation_failed`) or Google refused the request (`invalid_request`). `error.message` explains it for people."
 *       409:
 *         description: Google Workspace is not configured (`not_configured`)
 *       502:
 *         description: Google refused the connection (`upstream_error`)
 */
router.post('/test-connection', requirePermission('admin:full'), [
  body('organizationId').notEmpty().withMessage('Organization ID is required'),
  body('domain').notEmpty().withMessage('Domain is required'),
  body('adminEmail').optional().isEmail().withMessage('Admin email must be valid if provided'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organizationId, domain } = req.body;
    let { adminEmail } = req.body;

    logger.info('Testing Google Workspace DWD connection', { organizationId, domain });

    // If adminEmail not provided, get it from the database
    if (!adminEmail) {
      const credResult = await db.query(
        'SELECT admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (credResult.rows.length > 0) {
        adminEmail = credResult.rows[0].admin_email;
      }
    }

    const result = await googleWorkspaceService.testConnection(organizationId, domain, adminEmail);

    serviceReply(res, result, 'The connection test failed.');
  } catch (error: any) {
    logger.error('Google Workspace connection test failed', { error: error.message });
    serverError(res, 'Internal server error during connection test');
  }
});

/**
 * POST /api/v1/google-workspace/test-credentials
 * Test Domain-Wide Delegation connection with inline credentials (for wizard)
 */
router.post('/test-credentials', requirePermission('admin:full'), [
  body('serviceAccount').isObject().withMessage('Service account credentials are required'),
  body('serviceAccount.client_email').isEmail().withMessage('Valid service account email is required'),
  body('serviceAccount.private_key').notEmpty().withMessage('Private key is required'),
  body('domain').notEmpty().withMessage('Domain is required'),
  body('adminEmail').isEmail().withMessage('Valid admin email is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { serviceAccount, domain, adminEmail } = req.body;

    logger.info('Testing Google Workspace DWD with inline credentials', { domain });

    const result = await googleWorkspaceService.testConnectionWithCredentials(
      serviceAccount,
      domain,
      adminEmail
    );

    serviceReply(res, result, 'The credential test failed.');
  } catch (error: any) {
    logger.error('Google Workspace credential test failed', { error: error.message });
    serverError(res, 'Internal server error during credential test');
  }
});

/**
 * GET /api/v1/google-workspace/users
 * Get Google Workspace users via Domain-Wide Delegation
 */
router.get('/users', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const { organizationId, domain, adminEmail } = req.query;

    if (!organizationId || !domain) {
      return fail(res, 400, 'fields_required', 'organizationId and domain are required');
    }
    const q = readListQuery(req, res);
    if (!q) return;

    logger.info('Fetching Google Workspace users via DWD', { organizationId, domain });

    // Every user, every page: one page was returned as if it were the list.
    const result = await googleWorkspaceService.getUsers(
      organizationId as string,
      domain as string,
      adminEmail as string,
      500,
      { allPages: true }
    );

    if (!result.success) return serviceFailure(res, result, 'The users could not be read.');
    pageOf(res, result.users ?? [], q);
  } catch (error: any) {
    logger.error('Failed to fetch Google Workspace users', { error: error.message });
    serverError(res, 'Internal server error while fetching users');
  }
});

/**
 * GET /api/v1/google-workspace/delegation-info
 * Get Domain-Wide Delegation setup information
 */
router.get('/delegation-info', requirePermission('settings:read'), async (req: Request, res: Response) => {
  try {
    const info = googleWorkspaceService.getDomainWideDelegationInfo();

    ok(res, info);
  } catch (error: any) {
    logger.error('Failed to get delegation info', { error: error.message });
    serverError(res, 'Internal server error');
  }
});

/**
 * GET /api/v1/google-workspace/permissions
 * Which features Google has granted Helios, from the last permission check.
 * Admin only.
 */
router.get('/permissions', requirePermission('settings:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return fail(res, 400, 'no_organization', 'Organization not found');
    ok(res, await googleScopeGrants.load(organizationId));
  } catch (error: any) {
    logger.error('Failed to load Google permissions', { error: error.message });
    serverError(res, 'Failed to load Google permissions');
  }
});

/**
 * POST /api/v1/google-workspace/permissions/check
 * Ask Google now, one scope at a time, which scopes it granted. Admin only.
 */
router.post('/permissions/check', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return fail(res, 400, 'no_organization', 'Organization not found');
    const status = await googleScopeGrants.check(organizationId);
    if (!status) return fail(res, 409, 'not_connected', 'Google Workspace is not connected, or the check could not run');
    ok(res, status);
  } catch (error: any) {
    logger.error('Google permission check failed', { error: error.message });
    serverError(res, 'Google permission check failed');
  }
});

/**
 * POST /api/v1/google-workspace/sync-now
 * Trigger manual sync for an organization
 */
router.post('/sync-now', requirePermission('sync:write'), [
  body('organizationId').notEmpty().withMessage('Organization ID is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.body;

    logger.info('Manual sync triggered', { organizationId });

    const result = await syncScheduler.manualSync(organizationId);

    // A failed sync answered 200 with success:false in the body, so every caller that
    // checked only the status code read it as success (2026-09-13). 502: Helios is
    // fine, the platform upstream refused.
    if (!result.success) return fail(res, 502, 'sync_failed', result.message || 'Sync failed');
    ok(res, { message: result.message, stats: result.stats ?? null });
  } catch (error: any) {
    logger.error('Manual sync failed', { error: error.message });
    serverError(res, 'Manual sync failed');
  }
});

/**
 * GET /api/v1/google-workspace/organization-stats/:organizationId
 * Get dashboard stats for an organization
 */
router.get('/organization-stats/:organizationId', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.params;

    const stats = await syncScheduler.getOrganizationStats(organizationId);

    ok(res, stats);
  } catch (error: any) {
    logger.error('Failed to get organization stats', { error: error.message });
    serverError(res, 'Failed to get organization stats');
  }
});

/**
 * GET /api/v1/google-workspace/cached-users/:organizationId
 * Get cached Google Workspace users for an organization
 */
router.get('/cached-users/:organizationId', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.params;
    const q = readListQuery(req, res);
    if (!q) return;

    const users = await syncScheduler.getCachedUsers(organizationId, { limit: q.limit + 1, offset: q.offset });

    listReply(res, users, q);
  } catch (error: any) {
    logger.error('Failed to get cached users', { error: error.message });
    serverError(res, 'Failed to get cached users');
  }
});

/**
 * GET /api/v1/google-workspace/org-units/:organizationId
 * Get organizational units from Google Workspace
 */
router.get('/org-units/:organizationId', requirePermission('organization:read'), async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.params;
    const q = readListQuery(req, res);
    if (!q) return;

    logger.info('Fetching Google Workspace organizational units', { organizationId });

    const result = await googleWorkspaceService.getOrgUnits(organizationId);

    if (!result?.success) return serviceFailure(res, result, 'The organizational units could not be read.');
    pageOf(res, result.data?.orgUnits ?? [], q);
  } catch (error: any) {
    logger.error('Failed to fetch org units', { error: error.message });
    serverError(res, 'Failed to fetch organizational units');
  }
});

/**
 * POST /api/v1/google-workspace/sync-org-units
 * Sync organizational units from Google Workspace to database
 */
router.post('/sync-org-units', requirePermission('sync:write'), [
  body('organizationId').notEmpty().withMessage('Organization ID is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.body;

    logger.info('Syncing Google Workspace org units', { organizationId });

    const result = await googleWorkspaceService.syncOrgUnits(organizationId);

    serviceReply(res, result, 'The organizational units could not be synced.');
  } catch (error: any) {
    logger.error('Org units sync failed', { error: error.message });
    serverError(res, 'Failed to sync organizational units');
  }
});

/**
 * GET /api/v1/google-workspace/module-status/:organizationId
 * Get Google Workspace module status for an organization
 */
// Admin only: the answer names the Google Cloud project, the service account and
// the delegated admin. A signed-in employee could read it (2026-12-01).
router.get('/module-status/:organizationId', requirePermission('settings:read'), async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.params;

    // Module enable-state (may be absent if the module was never enabled). Note
    // the canonical slug is 'google_workspace' (underscore) — the value seeded
    // into `modules` and used by every other read/write path.
    const result = await db.query(`
      SELECT
        om.is_enabled,
        om.is_configured,
        om.config,
        om.updated_at,
        om.last_sync_at,
        om.sync_status
      FROM organization_modules om
      JOIN modules m ON m.id = om.module_id
      WHERE om.organization_id = $1 AND m.slug = 'google_workspace'
    `, [organizationId]);
    const moduleRow = result.rows[0] || null;

    // Stored credentials are the source of truth for "is Google Workspace
    // configured". They can exist even when the enable-row does not (e.g. a
    // legacy install where the enable-write was skipped), so the frontend can
    // offer a one-click enable / re-sync instead of forcing a full re-upload of
    // the service-account key.
    const credentialsResult = await db.query(
      'SELECT service_account_key, admin_email, domain, is_valid FROM gw_credentials WHERE organization_id = $1',
      [organizationId]
    );
    const credRow = credentialsResult.rows[0] || null;
    const hasCredentials = !!(credRow && credRow.is_valid);

    // Get actual user count from gw_synced_users
    const userCountResult = await db.query(
      'SELECT COUNT(*) as count FROM gw_synced_users WHERE organization_id = $1',
      [organizationId]
    );
    const userCount = parseInt(userCountResult.rows[0]?.count || '0');

    // Build configuration details, preferring the decoded service account.
    let configuration: any = moduleRow?.config || null;
    if (credRow) {
      try {
        const serviceAccount = decodeServiceAccountKey(credRow.service_account_key);
        configuration = {
          ...(moduleRow?.config || {}),
          domain: credRow.domain,
          projectId: serviceAccount.project_id,
          clientEmail: serviceAccount.client_email,
          adminEmail: credRow.admin_email
        };
      } catch (error) {
        // If parsing fails, fall back to whatever config the module row holds.
        configuration = moduleRow?.config || null;
      }
    }

    ok(res, {
        isEnabled: moduleRow?.is_enabled === true,
        isConfigured: moduleRow?.is_configured === true || hasCredentials,
        hasCredentials,
        userCount: userCount,
        lastSync: moduleRow?.last_sync_at || null,
        syncStatus: moduleRow?.sync_status || null,
        configuration,
        updatedAt: moduleRow?.updated_at || null
    });
  } catch (error: any) {
    logger.error('Failed to get module status', { error: error.message });
    serverError(res, 'Failed to get module status');
  }
});

/**
 * GET /api/v1/google-workspace/groups/:organizationId
 * Get Google Workspace groups
 */
router.get('/groups/:organizationId', requirePermission('groups:read'), async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.params;
    const q = readListQuery(req, res);
    if (!q) return;

    logger.info('Fetching Google Workspace groups', { organizationId });

    const result = await googleWorkspaceService.getGroups(organizationId);

    if (!result?.success) return serviceFailure(res, result, 'The groups could not be read.');
    pageOf(res, result.data?.groups ?? [], q);
  } catch (error: any) {
    logger.error('Failed to fetch groups', { error: error.message });
    serverError(res, 'Failed to fetch groups');
  }
});

/**
 * POST /api/v1/google-workspace/sync-groups
 * Sync groups from Google Workspace to database
 */
router.post('/sync-groups', requirePermission('sync:write'), [
  body('organizationId').notEmpty().withMessage('Organization ID is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.body;

    logger.info('Syncing Google Workspace groups', { organizationId });

    const result = await googleWorkspaceService.syncGroups(organizationId);

    serviceReply(res, result, 'The groups could not be synced.');
  } catch (error: any) {
    logger.error('Groups sync failed', { error: error.message });
    serverError(res, 'Failed to sync groups');
  }
});

/**
 * GET /api/v1/google-workspace/groups/:groupId/members
 * Get members of a specific group
 */
router.get('/groups/:groupId/members', requirePermission('groups:read'), async (req: Request, res: Response) => {
  try {
    const { groupId } = req.params;
    const { organizationId } = req.query;

    if (!organizationId) {
      return fail(res, 400, 'fields_required', 'organizationId is required');
    }
    const q = readListQuery(req, res);
    if (!q) return;

    logger.info('Fetching group members', { groupId, organizationId });

    const result = await googleWorkspaceService.getGroupMembers(
      organizationId as string,
      groupId
    );

    if (!result?.success) return serviceFailure(res, result, 'The group members could not be read.');
    pageOf(res, result.data?.members ?? [], q);
  } catch (error: any) {
    logger.error('Failed to fetch group members', { error: error.message });
    serverError(res, 'Failed to fetch group members');
  }
});

/** Helios's copy of a Google group, by Google id or address. */
async function heliosGoogleGroup(organizationId: string, googleGroupKey: string): Promise<any | null> {
  const g = await db.query(
    `SELECT id, name, email, is_system FROM groups
      WHERE organization_id = $1 AND external_source = 'google_workspace'
        AND (external_id = $2 OR lower(email) = lower($2)) LIMIT 1`,
    [organizationId, googleGroupKey]
  );
  return g.rows[0] ?? null;
}

/**
 * Follow a member change Google accepted in Helios's copy of the group, as a
 * synced member, through the audited member functions. True when the
 * function changed a row (and wrote the audit row for it); false when Helios
 * does not have the group or the person, or nothing changed. Errors are
 * thrown to the caller.
 */
async function mirrorGoogleMember(
  req: Request, organizationId: string, group: { id: string } | null, memberEmail: string,
  change: 'add' | 'remove', role?: string,
): Promise<boolean> {
  const personId = (await peopleByEmail(organizationId, [memberEmail])).get(memberEmail.toLowerCase());
  if (!group || !personId) return false;
  if (change === 'add') {
    return addGroupMember({ groupId: group.id, personId, actorId: requestActor(req), source: 'synced',
                            role: googleMemberRole(role), context: requestContext(req) });
  }
  return removeGroupMember({ groupId: group.id, personId, actorId: requestActor(req), context: requestContext(req) });
}

/**
 * A member change through the Google group routes, shaped like the Groups
 * page: the request is recorded first (refused when it cannot be), then
 * Google, then Helios's copy. Every change Google accepts has an outcome row:
 * the member function's when it changed Helios's copy, otherwise one here.
 */
async function changeGoogleMember(
  req: Request, res: Response, change: 'add' | 'remove',
  organizationId: string, googleGroupKey: string, memberEmail: string, role: string | undefined,
  callGoogle: () => Promise<any>,
): Promise<void> {
  const group = await heliosGoogleGroup(organizationId, googleGroupKey);
  if (group?.is_system) {
    fail(res, 409, 'system_group', 'This is a system group (mail forwarding). Its members are managed by Helios.');
    return;
  }
  const audit = await beginAudit(req, {
    action: change === 'add' ? AuditActions.GROUP_MEMBER_ADD : AuditActions.GROUP_MEMBER_REMOVE,
    targetType: 'group',
    targetId: group?.id,
    targetIdentifier: `${group?.email || group?.name || googleGroupKey}, member ${memberEmail}`,
    changesBefore: { googleGroup: googleGroupKey, memberEmail, ...(role ? { role } : {}) },
  });
  if (!audit) {
    serverError(res, AUDIT_REFUSAL);
    return;
  }

  const result = await callGoogle();
  if (!result?.success) {
    await audit.done('failure', { errorMessage: result?.error || 'Google Workspace did not accept the change' });
    serviceFailure(res, result, 'Google Workspace did not accept the change');
    return;
  }

  let wrote = false;
  try {
    wrote = await mirrorGoogleMember(req, organizationId, group, memberEmail, change, role);
  } catch (error: any) {
    logger.warn('Group member changed in Google but not in Helios; the next sync brings it', { error: error?.message });
    await audit.done('partial', { errorMessage: 'Changed in Google Workspace; Helios\'s copy follows at the next sync' });
    serviceReply(res, result, 'Google Workspace did not accept the change');
    return;
  }
  if (!wrote) {
    await audit.done('success', {
      changesAfter: { memberEmail, ...(role ? { role } : {}), heliosCopy: group ? 'unchanged' : 'group not in Helios yet' },
    });
  }
  serviceReply(res, result, 'Google Workspace did not accept the change');
}

/**
 * POST /api/v1/google-workspace/groups/:groupId/members
 * Add a member to a group
 */
router.post('/groups/:groupId/members', requirePermission('groups:write'), guardKnownTarget((r) => r.body?.email), [
  body('organizationId').notEmpty().withMessage('Organization ID is required'),
  body('email').isEmail().withMessage('Valid email is required'),
  body('role').optional().isIn(['MEMBER', 'MANAGER', 'OWNER']).withMessage('Invalid role')
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { groupId } = req.params;
    const { organizationId, email, role } = req.body;

    logger.info('Adding member to group', { groupId, email, role });

    await changeGoogleMember(req, res, 'add', organizationId, groupId, email, role || 'MEMBER',
      () => googleWorkspaceService.addGroupMember(organizationId, groupId, email, role || 'MEMBER'));
  } catch (error: any) {
    logger.error('Failed to add group member', { error: error.message });
    if (!res.headersSent) {
      serverError(res, 'Failed to add member to group');
    }
  }
});

/**
 * DELETE /api/v1/google-workspace/groups/:groupId/members/:memberEmail
 * Remove a member from a group (groups:delete, as on the Groups page)
 */
router.delete('/groups/:groupId/members/:memberEmail', requirePermission('groups:delete'), guardKnownTarget((r) => r.params.memberEmail), async (req: Request, res: Response) => {
  try {
    const { groupId, memberEmail } = req.params;
    const { organizationId } = req.query;

    if (!organizationId) {
      return fail(res, 400, 'fields_required', 'organizationId is required');
    }

    logger.info('Removing member from group', { groupId, memberEmail });

    await changeGoogleMember(req, res, 'remove', organizationId as string, groupId, memberEmail, undefined,
      () => googleWorkspaceService.removeGroupMember(organizationId as string, groupId, memberEmail));
  } catch (error: any) {
    logger.error('Failed to remove group member', { error: error.message });
    if (!res.headersSent) {
      serverError(res, 'Failed to remove member from group');
    }
  }
});

/**
 * POST /api/v1/google-workspace/groups
 * Create a new group
 */
router.post('/groups', requirePermission('groups:write'), [
  body('organizationId').notEmpty().withMessage('Organization ID is required'),
  body('email').isEmail().withMessage('Valid email is required'),
  body('name').notEmpty().withMessage('Group name is required'),
  body('description').optional().isString()
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organizationId, email, name, description } = req.body;

    logger.info('Creating new group', { email, name });

    const result = await googleWorkspaceService.createGroup(
      organizationId,
      email,
      name,
      description || ''
    );

    if (result?.success) {
      // The Groups page lists Helios's groups. Write the new group from
      // Google's answer to the create: a full sync here read Google's groups
      // list, which can take minutes to include a new group, so the group
      // stayed missing until a later "Sync Groups".
      try {
        const localId = await googleWorkspaceService.recordCreatedGroup(organizationId, (result as any)?.data?.group ?? {});
        if (localId && (result as any)?.data?.group) (result as any).data.group.localId = localId;
      } catch (recordError: any) {
        logger.warn('Group created in Google but not added to the local list', { email, error: recordError?.message });
      }
      const actor = auditActor(req);
      await securityAudit.log({
        action: AuditActions.GROUP_CREATE,
        actionCategory: 'admin',
        actorId: actor.actorId,
        actorEmail: actor.actorEmail,
        actorIp: actor.actorIp,
        actorUserAgent: actor.actorUserAgent,
        targetType: 'group',
        targetId: (result as any)?.data?.id || (result as any)?.group?.id || undefined,
        targetIdentifier: email,
        organizationId,
        outcome: 'success',
        changesAfter: { email, name, description: description || '' },
      });
      // Also shown on the Security Events page.
      await activityTracker.trackGroupChange(organizationId, (result as any)?.data?.group?.id || email, actor.actorId || '', actor.actorEmail || '', 'created', { groupName: name, email });
    }

    serviceReply(res, result, 'Failed to create group');
  } catch (error: any) {
    logger.error('Failed to create group', { error: error.message });
    serverError(res, 'Failed to create group');
  }
});

/**
 * PATCH /api/v1/google-workspace/groups/:groupId
 * Update group settings
 */
router.patch('/groups/:groupId', requirePermission('groups:write'), [
  body('organizationId').notEmpty().withMessage('Organization ID is required'),
  body('name').optional().isString(),
  body('description').optional().isString()
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { groupId } = req.params;
    const { organizationId, name, description } = req.body;

    logger.info('Updating group', { groupId, name, description });

    const result = await googleWorkspaceService.updateGroup(
      organizationId,
      groupId,
      { name, description }
    );

    if (result?.success) {
      const actor = auditActor(req);
      await securityAudit.log({
        action: AuditActions.GROUP_UPDATE,
        actionCategory: 'admin',
        actorId: actor.actorId,
        actorEmail: actor.actorEmail,
        actorIp: actor.actorIp,
        actorUserAgent: actor.actorUserAgent,
        targetType: 'group',
        targetId: groupId,
        targetIdentifier: groupId,
        organizationId,
        outcome: 'success',
        changesAfter: { name, description },
      });
    }

    serviceReply(res, result, 'Failed to update group');
  } catch (error: any) {
    logger.error('Failed to update group', { error: error.message });
    serverError(res, 'Failed to update group');
  }
});

/**
 * POST /api/v1/google-workspace/disable/:organizationId
 * Disable Google Workspace module for an organization
 */
router.post('/disable/:organizationId', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.params;

    logger.info('Disabling Google Workspace module', { organizationId });

    // Get Google Workspace module ID (canonical slug: underscore).
    const moduleResult = await db.query(
      `SELECT id FROM modules WHERE slug = 'google_workspace' LIMIT 1`
    );

    if (moduleResult.rows.length === 0) {
      return fail(res, 404, 'not_found', 'Google Workspace module not found');
    }

    const moduleId = moduleResult.rows[0].id;

    // Disable the module for this organization
    await db.query(`
      UPDATE organization_modules
      SET is_enabled = false,
          updated_at = NOW()
      WHERE organization_id = $1 AND module_id = $2
    `, [organizationId, moduleId]);

    logger.info('Google Workspace module disabled', { organizationId });

    ok(res, { disabled: true });
  } catch (error: any) {
    logger.error('Failed to disable Google Workspace module', { error: error.message });
    serverError(res, 'Failed to disable Google Workspace module');
  }
});

/**
 * POST /api/v1/google-workspace/disconnect/:organizationId
 * Cleanly unbind Google Workspace and WIPE Helios's cached Google directory so
 * the org can be re-bound to a DIFFERENT workspace without the old tenant's
 * users lingering / mixing in the Directory. Use this before rebinding.
 *
 * SAFE BY CONSTRUCTION — Microsoft 365 is never touched:
 *  - Only Google platform accounts are removed. A person is deleted (soft) only
 *    when they came from Google alone and have no Helios account, so a person
 *    with a Microsoft 365 account, and anyone who signs in to Helios (the
 *    requesting admin included), is kept.
 *  - ms_credentials / ms_synced_* and the stored M365 secret are not referenced.
 * RECOVERABLE: Google remains the source of truth; rebinding + a sync repopulates
 * everything. Pass ?clearCredentials=true to also forget the stored SA/domain
 * (default keeps them so a re-bind to the SAME workspace can enable-in-place).
 */
router.post('/disconnect/:organizationId', requirePermission('admin:full'), async (req: Request, res: Response) => {
  const { organizationId } = req.params;
  const clearCredentials =
    req.query.clearCredentials === 'true' || req.body?.clearCredentials === true;
  try {
    const counts: Record<string, number> = {};

    // 1. Disable the module (canonical slug: underscore).
    const moduleResult = await db.query(
      `SELECT id FROM modules WHERE slug = 'google_workspace' LIMIT 1`
    );
    if (moduleResult.rows.length > 0) {
      await db.query(
        `UPDATE organization_modules SET is_enabled = false, updated_at = NOW()
          WHERE organization_id = $1 AND module_id = $2`,
        [organizationId, moduleResult.rows[0].id]
      );
    }

    // 2. Remove every Google platform account (which also removes the Google
    //    sign-in links to them). People who came only from Google and have no
    //    Helios account are deleted; anyone with a Helios account (the
    //    requesting admin included) or a Microsoft 365 account is kept. A
    //    reconnect brings back exactly the people deleted here, by Google id.
    const disconnected = await disconnectPlatform(organizationId, 'google_workspace', req.user?.userId ?? null, GOOGLE_DISCONNECTED);
    counts.googleUnlinkedFromM365 = disconnected.accountsRemoved - disconnected.peopleDeleted;
    counts.googleUsersRemoved = disconnected.peopleDeleted;

    // 4. Wipe the Google directory caches. Table names are a fixed literal list
    //    (not user input) — safe to interpolate.
    for (const table of ['gw_synced_users', 'gw_groups', 'gw_org_units']) {
      try {
        const r = await db.query(
          `DELETE FROM ${table} WHERE organization_id = $1`,
          [organizationId]
        );
        counts[table] = r.rowCount || 0;
      } catch (e: any) {
        logger.warn(`disconnect: could not clear ${table}`, { error: e?.message });
      }
    }

    // 5. Reset the stale migration plan — its Google destinations belonged to the
    //    old tenant. It regenerates on next read from the newly-synced directory.
    const plan = await db.query(
      `DELETE FROM organization_settings WHERE organization_id = $1 AND key = 'migration.plan'`,
      [organizationId]
    );
    counts.migrationPlanReset = plan.rowCount || 0;

    // 6. Optionally forget the stored workspace binding.
    if (clearCredentials) {
      const cred = await db.query(
        `DELETE FROM gw_credentials WHERE organization_id = $1`,
        [organizationId]
      );
      counts.credentialsCleared = cred.rowCount || 0;
    }

    logger.info('Google Workspace disconnected + directory cache wiped', {
      organizationId,
      clearCredentials,
      counts,
    });

    return ok(res, { disconnected: true, clearedCredentials: clearCredentials, counts });
  } catch (error: any) {
    logger.error('Failed to disconnect Google Workspace', { error: error.message });
    return serverError(res, 'Failed to disconnect Google Workspace');
  }
});

/**
 * POST /api/v1/google-workspace/enable
 * Re-enable the Google Workspace module for an organization that ALREADY has
 * valid stored credentials — without forcing a re-upload of the service-account
 * key. Backs the Settings "Enable" action when credentials already exist, so
 * enabling a previously-configured module never re-opens the full setup wizard.
 */
router.post('/enable', requirePermission('admin:full'), [
  body('organizationId').notEmpty().withMessage('Organization ID is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.body;

    const credResult = await db.query(
      'SELECT domain, admin_email, is_valid FROM gw_credentials WHERE organization_id = $1',
      [organizationId]
    );

    if (credResult.rows.length === 0) {
      // No stored credentials — the caller must run the full setup wizard.
      return fail(res, 400, 'not_configured', 'No stored Google Workspace credentials. Run setup first.');
    }

    const cred = credResult.rows[0];

    await googleWorkspaceService.markModuleEnabled(
      organizationId,
      { domain: cred.domain, adminEmail: cred.admin_email },
      'syncing'
    );

    logger.info('Google Workspace module enabled from stored credentials', { organizationId });

    // Refresh the directory in the background (best-effort, do not block).
    syncScheduler.manualSync(organizationId).catch((err) => {
      logger.error('Re-enable sync error', { organizationId, error: err.message });
    });

    return ok(res, { enabled: true, syncTriggered: true });
  } catch (error: any) {
    logger.error('Failed to enable Google Workspace module', { error: error.message });
    return serverError(res, 'Failed to enable Google Workspace module');
  }
});

/**
 * @openapi
 * /api/v1/google-workspace/users:
 *   post:
 *     summary: Create a user in Google Workspace
 *     description: |
 *       Creates a user in Google Workspace from an existing Helios user,
 *       or creates both a new Helios user and Google Workspace user.
 *     tags: [Google Workspace]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, firstName, lastName]
 *             properties:
 *               heliosUserId:
 *                 type: string
 *                 format: uuid
 *                 description: ID of existing Helios user to link
 *               email:
 *                 type: string
 *                 format: email
 *               firstName:
 *                 type: string
 *               lastName:
 *                 type: string
 *               jobTitle:
 *                 type: string
 *               department:
 *                 type: string
 *               orgUnitPath:
 *                 type: string
 *                 default: /
 *     responses:
 *       201:
 *         description: User created successfully
 *       400:
 *         description: Invalid request
 *       500:
 *         description: Server error
 */
router.post('/users', requirePermission(['people:write', 'passwords:write']), async (req: Request, res: Response) => {
  try {
    const organizationId = (req as any).user?.organizationId;
    if (!organizationId) {
      return fail(res, 401, 'unauthorized', 'Organization ID not found');
    }

    const {
      heliosUserId,
      email,
      firstName,
      lastName,
      jobTitle,
      department,
      orgUnitPath,
      mobilePhone
    } = req.body;

    // Validate required fields
    if (!email || !firstName || !lastName) {
      return fail(res, 400, 'fields_required', 'Email, first name, and last name are required');
    }

    // Check if Google Workspace is enabled
    const gwStatus = await googleWorkspaceService.getSetupStatus(organizationId);
    if (!gwStatus.isConfigured) {
      return fail(res, 400, 'not_configured', 'Google Workspace integration is not enabled');
    }

    // Generate a temporary password
    const crypto = await import('crypto');
    const tempPassword = crypto.randomBytes(16).toString('base64').slice(0, 16) + 'Aa1!';

    // Create the user in Google Workspace
    const gwResult = await googleWorkspaceService.createUser(organizationId, {
      email: email.toLowerCase(),
      firstName,
      lastName,
      password: tempPassword,
      orgUnitPath: orgUnitPath || '/',
      jobTitle: jobTitle || undefined,
      department: department || undefined,
      changePasswordAtNextLogin: true,
      phones: mobilePhone ? [{ type: 'mobile', value: mobilePhone }] : undefined
    });

    if (!gwResult.success) {
      return fail(res, 400, 'google_refused', gwResult.error || 'Failed to create user in Google Workspace');
    }

    // If a Helios user ID was provided, link the Google Workspace user
    if (heliosUserId && gwResult.userId) {
      const person = await db.query(
        'SELECT id FROM person_directory WHERE id = $1 AND organization_id = $2',
        [heliosUserId, organizationId]
      );
      if (person.rows[0]) {
        await upsertPlatformAccount({
          organization_id: organizationId,
          source: 'google_workspace',
          external_id: gwResult.userId,
          person_id: heliosUserId,
          email: email.toLowerCase(),
          platform_state: 'active',
          sync_status: 'synced',
          last_synced_at: new Date(),
        });
      }

      logger.info('Linked existing Helios user to Google Workspace', {
        heliosUserId,
        googleWorkspaceId: gwResult.userId,
        email
      });
    }

    // AUDIT: a new identity was provisioned in the Google directory.
    const actor = auditActor(req);
    await securityAudit.log({
      action: AuditActions.PERSON_CREATE,
      actionCategory: 'admin',
      actorId: actor.actorId,
      actorEmail: actor.actorEmail,
      actorIp: actor.actorIp,
      actorUserAgent: actor.actorUserAgent,
      targetType: 'user',
      targetId: gwResult.userId || heliosUserId || undefined,
      targetIdentifier: email.toLowerCase(),
      organizationId,
      outcome: 'success',
      changesAfter: {
        provider: 'google_workspace',
        email: email.toLowerCase(),
        firstName,
        lastName,
        orgUnitPath: orgUnitPath || '/',
        linkedHeliosUserId: heliosUserId || null,
      },
    });

    created(res, {
      googleWorkspaceId: gwResult.userId,
      email,
      firstName,
      lastName,
      linkedToHeliosUser: !!heliosUserId
    });
  } catch (error: any) {
    logger.error('Failed to create Google Workspace user', { error: error.message });
    serverError(res, 'Failed to create user in Google Workspace');
  }
});

// ============================================================
// GOOGLE WORKSPACE RESOURCES API (Buildings, Rooms, Equipment)
// ============================================================

/**
 * @openapi
 * /google-workspace/resources/buildings/{organizationId}:
 *   get:
 *     summary: List all buildings
 *     description: List all buildings configured in Google Workspace Admin Console.
 *     tags: [Google Workspace]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: List of buildings
 */
router.get('/resources/buildings/:organizationId', requirePermission('organization:read'), async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.params;
    const q = readListQuery(req, res);
    if (!q) return;

    const result = await googleWorkspaceService.listBuildings(organizationId);

    if (!result.success) {
      return fail(res, 400, 'google_refused', result.error || 'The buildings could not be read.');
    }

    pageOf(res, result.buildings || [], q);
  } catch (error: any) {
    logger.error('Failed to list buildings', { error: error.message });
    serverError(res, 'Failed to list buildings');
  }
});

/**
 * @openapi
 * /google-workspace/resources/calendars/{organizationId}:
 *   get:
 *     summary: List calendar resources (rooms, equipment)
 *     description: List all calendar resources like meeting rooms and equipment.
 *     tags: [Google Workspace]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: buildingId
 *         schema:
 *           type: string
 *         description: Filter by building ID
 *       - in: query
 *         name: resourceType
 *         schema:
 *           type: string
 *           enum: [room, equipment]
 *         description: Filter by resource type
 *     responses:
 *       200:
 *         description: List of calendar resources
 */
router.get('/resources/calendars/:organizationId', requirePermission('organization:read'), async (req: Request, res: Response) => {
  try {
    const { organizationId } = req.params;
    const q = readListQuery(req, res);
    if (!q) return;
    const { buildingId, resourceType } = req.query;

    const result = await googleWorkspaceService.listCalendarResources(organizationId, {
      buildingId: buildingId as string,
      resourceType: resourceType as string
    });

    if (!result.success) {
      return fail(res, 400, 'google_refused', result.error || 'The calendar resources could not be read.');
    }

    pageOf(res, result.resources || [], q);
  } catch (error: any) {
    logger.error('Failed to list calendar resources', { error: error.message });
    serverError(res, 'Failed to list calendar resources');
  }
});

/**
 * @openapi
 * /google-workspace/calendar/acl/{organizationId}/{calendarId}:
 *   get:
 *     summary: List calendar ACLs
 *     description: List access control entries for a calendar.
 *     tags: [Google Workspace]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: organizationId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: path
 *         name: calendarId
 *         required: true
 *         schema:
 *           type: string
 *         description: Calendar ID or 'primary'
 *     responses:
 *       200:
 *         description: List of ACL entries
 */
router.get('/calendar/acl/:organizationId/:calendarId', requirePermission('organization:read'), async (req: Request, res: Response) => {
  try {
    const { organizationId, calendarId } = req.params;
    const q = readListQuery(req, res);
    if (!q) return;

    const result = await googleWorkspaceService.listCalendarAcl(organizationId, calendarId);

    if (!result.success) {
      return fail(res, 400, 'google_refused', result.error || 'The calendar sharing could not be read.');
    }

    pageOf(res, result.acl || [], q);
  } catch (error: any) {
    logger.error('Failed to list calendar ACL', { error: error.message });
    serverError(res, 'Failed to list calendar ACL');
  }
});

export default router;