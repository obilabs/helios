import { requirePermission } from '../middleware/require-permission.js';
import { checkKnownTarget, guardKnownTarget } from '../lib/account-guard.js';
import { refuseTarget } from '../lib/refusals.js';
import { Router, Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { logger } from '../utils/logger.js';
import { inBackground } from '../lib/background.js';
import { db } from '../database/connection.js';
import { AUDIT_REFUSAL, beginAudit } from '../lib/audited-change.js';
import { addGroupMember, googleMemberRole, peopleByEmail, removeGroupMember, requestActor, requestContext } from '../lib/group-members.js';
import { syncScheduler } from '../services/sync-scheduler.service.js';
import { syncSettingsNeedSaving } from '../lib/sync-settings.js';
import { authenticateToken } from '../middleware/auth.js';
import { decodeServiceAccountKey } from '../services/gw-credentials.js';
import { securityAudit, AuditActions } from '../services/security-audit.service.js';
import { activityTracker } from '../services/activity-tracker.service.js';
import { created, fail, isUuid, listReply, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { serviceFailure, serviceReply } from '../lib/service-reply.js';
import { googleScopeGrants } from '../services/google-scope-grants.service.js';
import { upsertPlatformAccount, type PersonContactBody } from '../lib/person-store.js';
import { retiredJobTitleName, retiredJobTitleMessage } from '../lib/job-title.js';
import { disconnectPlatform, GOOGLE_DISCONNECTED } from '../lib/directory-link.js';
import { googleLicenseSyncService } from '../services/google-license-sync.service.js';
import { sessionActor } from '../lib/audit-actor.js';
import { GOOGLE_WORKSPACE_NAMES } from '../lib/platform-names.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import type { GoogleModuleConfig } from '../lib/google-user.js';
import { delegationSubject, forgetAllowedImpersonationDomains } from '../lib/google-delegation-subject.js';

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
 * never break the mutation it records. The actor is the authenticated session
 * (this whole router is behind `authenticateToken`).
 */
const auditActor = sessionActor;

/**
 * SECURITY: deny by default.
 *
 * Every route in this router requires an authenticated session. Previously
 * `authenticateToken` was imported but applied to only 4 of 23 handlers, which
 * made the file *read* as guarded while leaving 19 routes open — including
 * `POST /setup`, which accepts a Google service-account credential blob and an
 * arbitrary organization id and writes it with ON CONFLICT DO UPDATE. That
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
 * Several handlers below were written to read the organization from the body
 * and the UI never sends it (Groups -> Create Group 400'd on 2026-09-07 with a
 * blank "Failed to create group"). Default it from the session; a body value
 * that disagrees with the session is refused rather than trusted.
 */
router.use((req: Request, res: Response, next: NextFunction) => {
  const sessionOrg = req.user?.organizationId;
  if (!sessionOrg) {
    return fail(res, 403, 'no_organization', 'No organization on this session');
  }
  const queryOrg = req.query?.organization_id;
  if (queryOrg !== undefined && queryOrg !== sessionOrg) {
    return fail(res, 403, 'organization_mismatch', 'organization_id does not match your session');
  }
  if (req.body && typeof req.body === 'object') {
    if (req.body.organization_id && req.body.organization_id !== sessionOrg) {
      return fail(res, 403, 'organization_mismatch', 'organization_id does not match your session');
    }
    if (!req.body.organization_id) req.body.organization_id = sessionOrg;
  }
  return next();
});

/**
 * Route parameters are only known once a route matches, so the body/query check
 * above cannot see them. Every `:organization_id` path parameter must equal the
 * session organization as well, so every route stays scoped to the caller's own
 * organization.
 */
router.param('organization_id', (req: Request, res: Response, next: NextFunction, value: string) => {
  if (!req.user?.organizationId || value !== req.user.organizationId) {
    return fail(res, 403, 'organization_mismatch', 'organization_id does not match your session');
  }
  return next();
});

/**
 * The names these fields had before they became snake_case: 400 naming the new
 * one, after the permission (and target) check and before validation.
 */
const refuseOldNames = refuseRetiredNames(GOOGLE_WORKSPACE_NAMES);

/**
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`; lists (users,
 * cached users, org units, groups, group members, buildings, calendar
 * resources) `{ data: [...], next_cursor }` with `limit`
 * (1 to 500, default 100) and `cursor`; errors `{ error: { code, message,
 * details? } }`. A Google service result keeps the status picked from its
 * error text (lib/service-reply.ts): 409 `not_configured`, 404 `not_found`,
 * 400 `invalid_request`, otherwise 502 `upstream_error`. A field under its old
 * name is 400 `invalid_request`. What Google calls its own fields is read in
 * lib/google-user.ts only.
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
 *     operationId: set_up_google_workspace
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
 *             required: [organization_id, domain, admin_email, credentials]
 *             properties:
 *               organization_id:
 *                 type: string
 *                 format: uuid
 *               domain:
 *                 type: string
 *                 example: example.com
 *               admin_email:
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
 *                     delegation_info:
 *                       type: object
 *                     sync_triggered:
 *                       type: boolean
 *       400:
 *         description: "A field is missing (`validation_failed`, field names in `details.fields`), the organization is unknown (`organization_not_found`) or the credentials were not stored (`setup_failed`). Body: `{ error: { code, message, details? } }`."
 */
router.post('/setup', requirePermission('admin:full'), refuseOldNames, [
  body('organization_id').notEmpty().withMessage('Organization ID is required'),
  body('domain').notEmpty().withMessage('Domain is required'),
  body('organization_name').optional().notEmpty().withMessage('Organization name required if provided'),
  body('admin_email').isEmail().withMessage('The admin email to act as is required'),
  body('credentials').isObject().withMessage('Service account credentials are required'),
  body('credentials.client_email').isEmail().withMessage('Valid service account email is required'),
  body('credentials.private_key').notEmpty().withMessage('Private key is required'),
  body('credentials.client_id').notEmpty().withMessage('Client ID is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId, domain, admin_email: adminEmail, credentials } = req.body;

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
    // A new binding may be another workspace: its domains are read afresh.
    forgetAllowedImpersonationDomains(organizationId);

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

      // Trigger initial sync after successful setup (do not wait for it). It is
      // refused, and the reply says so, while the sync settings need saving again.
      const syncTriggered = !(await syncSettingsNeedSaving(organizationId));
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
        inBackground('First login activity pull', syncScheduler.pullLoginActivity(organizationId));
        // And which features Google granted, so Settings can show it from day one.
        googleScopeGrants.check(organizationId).catch((): void => undefined);
      });

      ok(res, {
        message: result.message,
        delegation_info: googleWorkspaceService.getDomainWideDelegationInfo(),
        sync_triggered: syncTriggered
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
 *             required: [organization_id, domain]
 *             properties:
 *               organization_id:
 *                 type: string
 *                 format: uuid
 *               domain:
 *                 type: string
 *               admin_email:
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
 *       403:
 *         description: "`admin_email` is not in one of this organization's verified Workspace domains (`impersonation_refused`); nothing is sent to Google"
 *       409:
 *         description: Google Workspace is not configured (`not_configured`)
 *       502:
 *         description: Google refused the connection (`upstream_error`)
 */
router.post('/test-connection', requirePermission('admin:full'), refuseOldNames, [
  body('organization_id').notEmpty().withMessage('Organization ID is required'),
  body('domain').notEmpty().withMessage('Domain is required'),
  body('admin_email').optional().isEmail().withMessage('Admin email must be valid if provided'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId, domain } = req.body;

    logger.info('Testing Google Workspace DWD connection', { organizationId, domain });

    // The stored admin, or a named address inside this workspace's domains.
    const who = await delegationSubject(organizationId, req.body.admin_email);
    if (who.refusal) return fail(res, who.refusal.status, who.refusal.code, who.refusal.message);

    const result = await googleWorkspaceService.testConnection(organizationId, domain, who.subject);

    serviceReply(res, result, 'The connection test failed.');
  } catch {
    logger.error('Google Workspace connection test failed', { organizationId: req.user?.organizationId });
    serverError(res, 'Internal server error during connection test');
  }
});

/**
 * POST /api/v1/google-workspace/test-credentials
 * Test Domain-Wide Delegation connection with inline credentials (for wizard)
 */
router.post('/test-credentials', requirePermission('admin:full'), refuseOldNames, [
  body('service_account').isObject().withMessage('Service account credentials are required'),
  body('service_account.client_email').isEmail().withMessage('Valid service account email is required'),
  body('service_account.private_key').notEmpty().withMessage('Private key is required'),
  body('domain').notEmpty().withMessage('Domain is required'),
  body('admin_email').isEmail().withMessage('Valid admin email is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { service_account: serviceAccount, domain, admin_email: adminEmail } = req.body;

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
 * GET /api/v1/google-workspace/delegation-info
 * Get Domain-Wide Delegation setup information
 */
router.get('/delegation-info', requirePermission('settings:read'), refuseOldNames, async (req: Request, res: Response) => {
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
router.get('/permissions', requirePermission('settings:read'), refuseOldNames, async (req: Request, res: Response) => {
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
router.post('/permissions/check', requirePermission('settings:write'), refuseOldNames, async (req: Request, res: Response) => {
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
router.post('/sync-now', requirePermission('sync:write'), refuseOldNames, [
  body('organization_id').notEmpty().withMessage('Organization ID is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.body;

    logger.info('Manual sync triggered', { organizationId });

    const result = await syncScheduler.manualSync(organizationId);

    // A failed sync answered 200 with success:false in the body, so every caller that
    // checked only the status code read it as success (2026-09-13). 502: Helios is
    // fine, the platform upstream refused.
    // 409: Helios refused it before asking the platform.
    if (result.code) return fail(res, 409, result.code, result.message);
    if (!result.success) return fail(res, 502, 'sync_failed', result.message || 'Sync failed');
    ok(res, { message: result.message, stats: result.stats ?? null, not_linked: result.not_linked ?? [] });
  } catch (error: any) {
    logger.error('Manual sync failed', { error: error.message });
    serverError(res, 'Manual sync failed');
  }
});

/**
 * GET /api/v1/google-workspace/organization-stats/:organization_id
 * Get dashboard stats for an organization
 */
router.get('/organization-stats/:organization_id', requirePermission('people:read'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.params;

    const stats = await syncScheduler.getOrganizationStats(organizationId);

    ok(res, stats);
  } catch (error: any) {
    logger.error('Failed to get organization stats', { error: error.message });
    serverError(res, 'Failed to get organization stats');
  }
});

/**
 * GET /api/v1/google-workspace/cached-users/:organization_id
 * Get cached Google Workspace users for an organization
 */
router.get('/cached-users/:organization_id', requirePermission('people:read'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.params;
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
 * GET /api/v1/google-workspace/org-units/:organization_id
 * Get organizational units from Google Workspace
 */
router.get('/org-units/:organization_id', requirePermission('organization:read'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.params;
    const q = readListQuery(req, res);
    if (!q) return;

    logger.info('Fetching Google Workspace organizational units', { organizationId });

    const result = await googleWorkspaceService.getOrgUnits(organizationId);

    if (!result?.success) return serviceFailure(res, result, 'The organizational units could not be read.');
    pageOf(res, result.data?.org_units ?? [], q);
  } catch (error: any) {
    logger.error('Failed to fetch org units', { error: error.message });
    serverError(res, 'Failed to fetch organizational units');
  }
});

/**
 * POST /api/v1/google-workspace/sync-org-units
 * Sync organizational units from Google Workspace to database
 */
router.post('/sync-org-units', requirePermission('sync:write'), refuseOldNames, [
  body('organization_id').notEmpty().withMessage('Organization ID is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.body;

    logger.info('Syncing Google Workspace org units', { organizationId });

    const result = await googleWorkspaceService.syncOrgUnits(organizationId);

    serviceReply(res, result, 'The organizational units could not be synced.');
  } catch (error: any) {
    logger.error('Org units sync failed', { error: error.message });
    serverError(res, 'Failed to sync organizational units');
  }
});

/**
 * GET /api/v1/google-workspace/module-status/:organization_id
 * Get Google Workspace module status for an organization
 */
// Admin only: the answer names the Google Cloud project, the service account and
// the delegated admin. A signed-in employee could read it (2026-12-01).
router.get('/module-status/:organization_id', requirePermission('settings:read'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.params;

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

    // How many of Google's accounts Helios holds a synced copy of
    const accountCountResult = await db.query(
      'SELECT COUNT(*) as count FROM gw_synced_users WHERE organization_id = $1',
      [organizationId]
    );

    // The connection's settings: the stored credentials when they can be read,
    // else what the module row holds under the names Helios stores.
    const stored: Partial<GoogleModuleConfig> | null = moduleRow?.config || null;
    let configuration: Partial<GoogleModuleConfig> | null = stored && {
      domain: stored.domain, admin_email: stored.admin_email, project_id: stored.project_id, client_email: stored.client_email,
    };
    if (credRow) {
      try {
        const key = decodeServiceAccountKey(credRow.service_account_key);
        configuration = { domain: credRow.domain, admin_email: credRow.admin_email, project_id: key.project_id, client_email: key.client_email };
      } catch {
        // The key cannot be read: the module row's settings stand.
      }
    }

    ok(res, {
        is_enabled: moduleRow?.is_enabled === true,
        is_configured: moduleRow?.is_configured === true || hasCredentials,
        has_credentials: hasCredentials,
        platform_account_count: parseInt(accountCountResult.rows[0]?.count || '0'),
        last_sync: moduleRow?.last_sync_at || null,
        sync_status: moduleRow?.sync_status || null,
        configuration,
        updated_at: moduleRow?.updated_at || null
    });
  } catch (error: any) {
    logger.error('Failed to get module status', { error: error.message });
    serverError(res, 'Failed to get module status');
  }
});

/**
 * GET /api/v1/google-workspace/groups/:organization_id
 * Get Google Workspace groups
 */
router.get('/groups/:organization_id', requirePermission('groups:read'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.params;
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
router.post('/sync-groups', requirePermission('sync:write'), refuseOldNames, [
  body('organization_id').notEmpty().withMessage('Organization ID is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.body;

    logger.info('Syncing Google Workspace groups', { organizationId });

    const result = await googleWorkspaceService.syncGroups(organizationId);

    serviceReply(res, result, 'The groups could not be synced.');
  } catch (error: any) {
    logger.error('Groups sync failed', { error: error.message });
    serverError(res, 'Failed to sync groups');
  }
});

/**
 * GET /api/v1/google-workspace/groups/:group_id/members
 * Get members of a specific group
 */
router.get('/groups/:group_id/members', requirePermission('groups:read'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { group_id: groupId } = req.params;
    const { organization_id: organizationId } = req.query;

    if (!organizationId) {
      return fail(res, 400, 'fields_required', 'organization_id is required');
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
 * POST /api/v1/google-workspace/groups/:group_id/members
 * Add a member to a group
 */
router.post('/groups/:group_id/members', requirePermission('groups:write'), guardKnownTarget((r) => r.body?.email), refuseOldNames, [
  body('organization_id').notEmpty().withMessage('Organization ID is required'),
  body('email').isEmail().withMessage('Valid email is required'),
  body('role').optional().isIn(['MEMBER', 'MANAGER', 'OWNER']).withMessage('Invalid role')
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { group_id: groupId } = req.params;
    const { organization_id: organizationId, email, role } = req.body;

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
 * DELETE /api/v1/google-workspace/groups/:group_id/members/:member_email
 * Remove a member from a group (groups:delete, as on the Groups page)
 */
router.delete('/groups/:group_id/members/:member_email', requirePermission('groups:delete'), guardKnownTarget((r) => r.params.member_email), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { group_id: groupId, member_email: memberEmail } = req.params;
    const { organization_id: organizationId } = req.query;

    if (!organizationId) {
      return fail(res, 400, 'fields_required', 'organization_id is required');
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
router.post('/groups', requirePermission('groups:write'), refuseOldNames, [
  body('organization_id').notEmpty().withMessage('Organization ID is required'),
  body('email').isEmail().withMessage('Valid email is required'),
  body('name').notEmpty().withMessage('Group name is required'),
  body('description').optional().isString()
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId, email, name, description } = req.body;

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
        const heliosGroupId = await googleWorkspaceService.recordCreatedGroup(organizationId, (result as any)?.data?.group ?? {});
        if (heliosGroupId && (result as any)?.data?.group) (result as any).data.group.helios_group_id = heliosGroupId;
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
 * PATCH /api/v1/google-workspace/groups/:group_id
 * Update group settings
 */
router.patch('/groups/:group_id', requirePermission('groups:write'), refuseOldNames, [
  body('organization_id').notEmpty().withMessage('Organization ID is required'),
  body('name').optional().isString(),
  body('description').optional().isString()
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { group_id: groupId } = req.params;
    const { organization_id: organizationId, name, description } = req.body;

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
 * POST /api/v1/google-workspace/disable/:organization_id
 * Disable Google Workspace module for an organization
 */
router.post('/disable/:organization_id', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.params;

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
 * POST /api/v1/google-workspace/disconnect/:organization_id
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
 * everything. Pass ?clear_credentials=true to also forget the stored SA/domain
 * (default keeps them so a re-bind to the SAME workspace can enable-in-place).
 */
router.post('/disconnect/:organization_id', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response) => {
  const { organization_id: organizationId } = req.params;
  const clearCredentials =
    req.query.clear_credentials === 'true' || req.body?.clear_credentials === true;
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
    counts.google_unlinked_from_m365 = disconnected.accountsRemoved - disconnected.peopleDeleted;
    counts.google_users_removed = disconnected.peopleDeleted;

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

    // The old workspace's licences, removed by the sync that owns them. The
    // rest of the disconnect goes on if this fails, and the reply says so.
    let licencesLeft = false;
    try {
      counts.platform_licenses = await googleLicenseSyncService.forgetLicenses(organizationId);
    } catch (e: any) {
      licencesLeft = true;
      logger.warn('disconnect: could not clear platform_licenses', { error: e?.message });
    }

    // 5. Reset the stale migration plan — its Google destinations belonged to the
    //    old tenant. It regenerates on next read from the newly-synced directory.
    const plan = await db.query(
      `DELETE FROM organization_settings WHERE organization_id = $1 AND key = 'migration.plan'`,
      [organizationId]
    );
    counts.migration_plan_reset = plan.rowCount || 0;

    // 6. Optionally forget the stored workspace binding.
    if (clearCredentials) {
      const cred = await db.query(
        `DELETE FROM gw_credentials WHERE organization_id = $1`,
        [organizationId]
      );
      counts.credentials_cleared = cred.rowCount || 0;
    }

    // The old workspace's domains no longer count for this organization.
    // After the binding is gone, so a lookup in between cannot refill it.
    forgetAllowedImpersonationDomains(organizationId);

    logger.info('Google Workspace disconnected + directory cache wiped', {
      organizationId,
      clearCredentials,
      counts,
    });

    if (licencesLeft) {
      return fail(res, 502, 'partially_applied',
        'Google Workspace was disconnected, but its licences could not be removed from Helios and still show on the Licenses page. Disconnect again to remove them.',
        { failed_steps: ['google_licences'], counts });
    }
    return ok(res, { disconnected: true, cleared_credentials: clearCredentials, counts });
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
router.post('/enable', requirePermission('admin:full'), refuseOldNames, [
  body('organization_id').notEmpty().withMessage('Organization ID is required'),
], validateRequest, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.body;

    const credResult = await db.query(
      'SELECT domain, admin_email, is_valid FROM gw_credentials WHERE organization_id = $1',
      [organizationId]
    );

    if (credResult.rows.length === 0) {
      // No stored credentials — the caller must run the full setup wizard.
      return fail(res, 400, 'not_configured', 'No stored Google Workspace credentials. Run setup first.');
    }

    const cred = credResult.rows[0];
    const syncTriggered = !(await syncSettingsNeedSaving(organizationId));

    await googleWorkspaceService.markModuleEnabled(
      organizationId,
      { domain: cred.domain, admin_email: cred.admin_email },
      syncTriggered ? 'syncing' : 'pending'
    );

    logger.info('Google Workspace module enabled from stored credentials', { organizationId });

    // Refresh the directory in the background (best-effort, do not block).
    syncScheduler.manualSync(organizationId).catch((err) => {
      logger.error('Re-enable sync error', { organizationId, error: err.message });
    });

    return ok(res, { enabled: true, sync_triggered: syncTriggered });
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
 *             required: [email, first_name, last_name]
 *             properties:
 *               person_id:
 *                 type: string
 *                 format: uuid
 *                 description: The person the new Google account belongs to
 *               email:
 *                 type: string
 *                 format: email
 *               first_name:
 *                 type: string
 *               last_name:
 *                 type: string
 *               job_title_name:
 *                 type: string
 *               department:
 *                 type: string
 *               org_unit_path:
 *                 type: string
 *                 default: /
 *               mobile_phone:
 *                 type: string
 *     responses:
 *       201:
 *         description: User created successfully
 *       400:
 *         description: Invalid request
 *       403:
 *         description: You may not change this person, or someone the address already names
 *       404:
 *         description: The person this account is for was not found
 *       409:
 *         description: The person already has a linked Google Workspace account (`already_linked`)
 *       500:
 *         description: Server error
 */
router.post('/users', requirePermission(['people:write', 'passwords:write']), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const organizationId = (req as any).user?.organizationId;
    if (!organizationId) {
      return fail(res, 401, 'unauthorized', 'Organization ID not found');
    }

    const {
      person_id: personId,
      email,
      first_name: firstName,
      last_name: lastName,
      job_title_name,
      department,
      org_unit_path: orgUnitPath
    } = req.body;
    const { mobile_phone }: PersonContactBody = req.body;

    // Validate required fields
    if (!email || !firstName || !lastName) {
      return fail(res, 400, 'fields_required', 'Email, first name, and last name are required');
    }
    const retiredTitle = retiredJobTitleName(req.body);
    if (retiredTitle) return fail(res, 400, 'invalid_request', retiredJobTitleMessage(retiredTitle));

    // Check if Google Workspace is enabled
    const gwStatus = await googleWorkspaceService.getSetupStatus(organizationId);
    if (!gwStatus.isConfigured) {
      return fail(res, 400, 'not_configured', 'Google Workspace integration is not enabled');
    }

    // The person the account is for, and anyone the new address already names,
    // are checked before Google makes the account.
    if (personId) {
      const person = isUuid(personId) && (await db.query(
        'SELECT google_workspace_id FROM person_directory WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL',
        [personId, organizationId]
      )).rows[0];
      if (!person) return fail(res, 404, 'not_found', 'The person this account is for was not found.');
      if (person.google_workspace_id) {
        return fail(res, 409, 'already_linked', 'This person is already linked to a Google Workspace account. Nothing was created.');
      }
    }
    for (const target of [personId, email]) {
      const decision = target ? await checkKnownTarget(req.user!.userId, String(target)) : { ok: true };
      if (!decision.ok) return refuseTarget(res, decision);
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
      job_title_name: job_title_name || undefined,
      department: department || undefined,
      changePasswordAtNextLogin: true,
      phones: mobile_phone ? [{ type: 'mobile', value: mobile_phone }] : undefined
    });

    if (!gwResult.success) {
      return fail(res, 400, 'google_refused', gwResult.error || 'Failed to create user in Google Workspace');
    }

    // If a Helios user ID was provided, link the Google Workspace user
    if (personId && gwResult.userId) {
      await upsertPlatformAccount({
        organization_id: organizationId,
        source: 'google_workspace',
        external_id: gwResult.userId,
        person_id: personId,
        email: email.toLowerCase(),
        platform_state: 'active',
        sync_status: 'synced',
        last_synced_at: new Date(),
      });

      logger.info('Linked existing Helios user to Google Workspace', {
        personId,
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
      targetId: gwResult.userId || personId || undefined,
      targetIdentifier: email.toLowerCase(),
      organizationId,
      outcome: 'success',
      changesAfter: {
        provider: 'google_workspace',
        email: email.toLowerCase(),
        firstName,
        lastName,
        orgUnitPath: orgUnitPath || '/',
        linkedHeliosUserId: personId || null,
      },
    });

    created(res, {
      google_workspace_id: gwResult.userId,
      email,
      first_name: firstName,
      last_name: lastName,
      linked_to_person: !!personId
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
 * /google-workspace/resources/buildings/{organization_id}:
 *   get:
 *     operationId: list_google_workspace_buildings
 *     summary: List all buildings
 *     description: List all buildings configured in Google Workspace Admin Console.
 *     tags: [Google Workspace]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: organization_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: List of buildings
 */
router.get('/resources/buildings/:organization_id', requirePermission('organization:read'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.params;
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
 * /google-workspace/resources/calendars/{organization_id}:
 *   get:
 *     operationId: list_google_workspace_calendar_resources
 *     summary: List calendar resources (rooms, equipment)
 *     description: List all calendar resources like meeting rooms and equipment.
 *     tags: [Google Workspace]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: organization_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: building_id
 *         schema:
 *           type: string
 *         description: Filter by building ID
 *       - in: query
 *         name: resource_type
 *         schema:
 *           type: string
 *           enum: [room, equipment]
 *         description: Filter by resource type
 *     responses:
 *       200:
 *         description: List of calendar resources
 */
router.get('/resources/calendars/:organization_id', requirePermission('organization:read'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { organization_id: organizationId } = req.params;
    const q = readListQuery(req, res);
    if (!q) return;
    const { building_id: buildingId, resource_type: resourceType } = req.query;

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

export default router;