import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { cacheService } from '../services/cache.service.js';
import { activityTracker } from '../services/activity-tracker.service.js';
import { oauthTokenSyncService } from '../services/oauth-token-sync.service.js';
import {
  successResponse,
  errorResponse,
  validationErrorResponse
} from '../utils/response.js';
import { ErrorCode } from '../types/error-codes.js';

const router = Router();
router.use(authenticateToken);

/**
 * @openapi
 * /dashboard/stats:
 *   get:
 *     summary: Get dashboard statistics
 *     description: |
 *       Returns aggregated statistics for the organization dashboard.
 *       Includes user counts by status, Google Workspace sync status,
 *       and integration connection states.
 *     tags: [Dashboard]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Dashboard statistics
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
 *                     google:
 *                       type: object
 *                       properties:
 *                         connected:
 *                           type: boolean
 *                         totalUsers:
 *                           type: integer
 *                         suspendedUsers:
 *                           type: integer
 *                         adminUsers:
 *                           type: integer
 *                         lastSync:
 *                           type: string
 *                           format: date-time
 *                           nullable: true
 *                     helios:
 *                       type: object
 *                       properties:
 *                         totalUsers:
 *                           type: integer
 *                         guestUsers:
 *                           type: integer
 *                         orphanedUsers:
 *                           type: integer
 *                     microsoft:
 *                       type: object
 *                       properties:
 *                         connected:
 *                           type: boolean
 *                         totalUsers:
 *                           type: integer
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/stats', requirePermission('people:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      validationErrorResponse(res, [{ field: 'organizationId', message: 'Organization ID not found' }]);
      return;
    }

    const cacheKey = cacheService.keys.dashboardStats(organizationId);

    const stats = await cacheService.remember(cacheKey, async () => {
      // Get real statistics from database
      const [
        googleSuspendedUsers,
        googleUsers,
        localUsers,
        guestUsers,
        admins,
        orphanedUsers
      ] = await Promise.all([
        // Suspended IN GOOGLE, which is a different question from inactive in
        // Helios. The Google card used the org-wide inactive count, so it read
        // "13 suspended users in Google Workspace" on a tenant where Google had
        // three users and none suspended: local users, guests and already-deleted
        // rows were all counted as Google suspensions.
        db.query(
          `SELECT COUNT(*) as count FROM person_directory
            WHERE organization_id = $1 AND is_active = false
              AND google_workspace_id IS NOT NULL AND deleted_at IS NULL
              -- An invited person is suspended in Google BY DESIGN until they accept
              -- and set a password. Counting them made the card and its "review and
              -- restore or remove" alert steer admins toward unsuspending accounts
              -- that have no password yet. Proven live 2026-09-11: two fresh invites
              -- showed as two suspensions.
              AND COALESCE(status, '') <> 'invited'`,
          [organizationId],
        ),
        db.query('SELECT COUNT(*) as count FROM person_directory WHERE organization_id = $1 AND google_workspace_id IS NOT NULL AND deleted_at IS NULL', [organizationId]),
        // Local = not in Google. Contacts (shared mailboxes, external people) were
        // never part of this count.
        db.query("SELECT COUNT(*) as count FROM person_directory WHERE organization_id = $1 AND google_workspace_id IS NULL AND deleted_at IS NULL AND user_type <> 'contact'", [organizationId]),
        // Guest users are classified by user_type ('guest'); the legacy is_guest
        // boolean is not maintained by the sync path, so count on user_type.
        db.query("SELECT COUNT(*) as count FROM person_directory WHERE organization_id = $1 AND user_type = 'guest' AND deleted_at IS NULL", [organizationId]),
        db.query('SELECT COUNT(*) as count FROM person_directory WHERE organization_id = $1 AND role = \'admin\' AND deleted_at IS NULL', [organizationId]),
        // Orphaned users: no manager assigned, not CEO. Counted from the org chart's own
        // definition of who belongs on it, so guests, contacts, shared mailboxes and
        // service accounts (who have no manager by design) are not reported as orphans.
        db.query(`
          SELECT COUNT(*) as count FROM org_chart_members
          WHERE organization_id = $1
            AND is_active = true
            AND status != 'deleted'
            AND reports_to_id IS NULL
            AND job_title NOT LIKE '%Chief Executive%'
            AND COALESCE(job_title, '') NOT IN ('CEO', '')
        `, [organizationId])
      ]);

      // Check if Google Workspace is configured
      const gwConfig = await db.query(
        'SELECT COUNT(*) as count FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      const isGoogleConfigured = gwConfig.rows[0].count > 0;

      // Check if Microsoft 365 is configured, and count its synced users.
      // Mirrors the Google branch: the M365 population is the directory (person_directory)
      // keyed by microsoft_365_id (written by the M365 reconcile). The creds live
      // in ms_credentials (NOT microsoft365_credentials — that helper is stale).
      let isMicrosoftConfigured = false;
      let microsoftStats = { total: 0, suspended: 0, admins: 0, lastSync: null as string | null };
      try {
        const msConfig = await db.query(
          'SELECT COUNT(*) as count FROM ms_credentials WHERE organization_id = $1',
          [organizationId]
        );
        isMicrosoftConfigured = parseInt(msConfig.rows[0].count) > 0;
        if (isMicrosoftConfigured) {
          const msUsers = await db.query(
            `SELECT COUNT(*) as total,
                    COUNT(*) FILTER (WHERE is_active = false) as suspended,
                    COUNT(*) FILTER (WHERE role = 'admin') as admins,
                    MAX(microsoft_365_last_sync) as last_sync
             FROM person_directory
             WHERE organization_id = $1 AND microsoft_365_id IS NOT NULL`,
            [organizationId]
          );
          const r = msUsers.rows[0];
          microsoftStats = {
            total: parseInt(r.total) || 0,
            suspended: parseInt(r.suspended) || 0,
            admins: parseInt(r.admins) || 0,
            lastSync: r.last_sync || null,
          };
        }
      } catch (err) {
        logger.debug('Failed to get Microsoft 365 stats for dashboard', { error: (err as Error).message });
      }

      // Get last sync time if Google Workspace is configured
      // Use gw_synced_users updated_at as a proxy for last sync
      let lastSync: string | null = null;
      if (isGoogleConfigured) {
        const syncResult = await db.query(`
          SELECT MAX(updated_at) as last_sync
          FROM gw_synced_users
          WHERE organization_id = $1
        `, [organizationId]);
        lastSync = syncResult.rows[0]?.last_sync || null;
      }

      // License detection + configurable per-platform limits. `licenses.total` is
      // the admin-configured available-seat limit when set, else the provider-
      // reported total (real for M365 via Graph subscribedSkus; not reliably
      // reported for Google, so its limit must be configured). Display-only —
      // Helios never enforces a hard cap.
      let licenseLimits: { google: number | null; microsoft: number | null } = { google: null, microsoft: null };
      try {
        const ll = await db.query(
          `SELECT value FROM organization_settings WHERE organization_id = $1 AND key = 'license_limits'`,
          [organizationId]
        );
        if (ll.rows[0]?.value) licenseLimits = { ...licenseLimits, ...JSON.parse(ll.rows[0].value) };
      } catch (err) {
        logger.debug('Failed to read license_limits for dashboard', { error: (err as Error).message });
      }

      // Google: assigned seats = users with a Google account (matches the
      // directory). Provider total is unreliable, so the configured limit is the
      // denominator when present (null otherwise -> card shows N/A, no banner).
      let googleLicenses: { used: number; total: number | null; providerTotal: number | null; reportDate: string | null } | null = null;
      if (isGoogleConfigured) {
        googleLicenses = {
          used: parseInt(googleUsers.rows[0].count) || 0,
          total: licenseLimits.google ?? null,
          providerTotal: null,
          reportDate: lastSync,
        };
      }

      // Microsoft: each SKU is a SEPARATE license pool, so we must NOT sum across
      // them — a huge auto-provisioned free SKU (FLOW_FREE ~10k, Power BI ~1M
      // seats) would dilute the ratio and mask an exhausted paid SKU (the "healthy
      // 0%" silent-failure). Default headline = the MOST-CONSTRAINED SKU by
      // utilization, so free pools (near-0% used) can never win over a full paid
      // pool. If the admin sets an explicit aggregate limit, honor that instead.
      let microsoftLicenses:
        | { used: number; total: number | null; providerTotal: number | null; reportDate: string | null; skuName?: string | null; skus?: Array<{ name: string; used: number; total: number; available: number }> }
        | null = null;
      if (isMicrosoftConfigured) {
        try {
          const msl = await db.query(
            `SELECT sku_part_number, display_name, total_units, consumed_units, last_sync_at
             FROM ms_licenses WHERE organization_id = $1`,
            [organizationId]
          );
          const skus: Array<{ name: string; used: number; total: number; available: number }> = msl.rows.map((r: any) => {
            const total = parseInt(r.total_units) || 0;
            const used = parseInt(r.consumed_units) || 0;
            return { name: r.display_name || r.sku_part_number || 'Unknown SKU', total, used, available: Math.max(0, total - used) };
          });
          let reportDate: string | null = null;
          for (const r of msl.rows) {
            if (r.last_sync_at && (!reportDate || r.last_sync_at > reportDate)) reportDate = r.last_sync_at;
          }
          if (licenseLimits.microsoft != null) {
            // Admin chose to track an explicit aggregate seat total.
            const used = skus.reduce((n, s) => n + s.used, 0);
            const providerTotal = skus.reduce((n, s) => n + s.total, 0);
            microsoftLicenses = { used, total: licenseLimits.microsoft, providerTotal: providerTotal > 0 ? providerTotal : null, reportDate, skus };
          } else {
            const withTotals = skus.filter(s => s.total > 0);
            const tightest = withTotals.length
              ? withTotals.reduce((a, b) => (b.used / b.total > a.used / a.total ? b : a))
              : null;
            microsoftLicenses = tightest
              ? { used: tightest.used, total: tightest.total, providerTotal: tightest.total, reportDate, skuName: tightest.name, skus }
              : { used: 0, total: null, providerTotal: null, reportDate, skus };
          }
        } catch (err) {
          logger.debug('Failed to aggregate ms_licenses for dashboard', { error: (err as Error).message });
        }
      }

      // Get security stats (unified 2FA across all sources + OAuth apps).
      // 2FA and OAuth-apps are collected independently so a failure in one
      // source (e.g. a missing table) doesn't blank BOTH cards. Failures are
      // logged at warn — a silently-swallowed error here previously showed as
      // an unexplained "N/A" on the dashboard.
      let twoFactorStats = null;
      try {
        const unified2FAData = await oauthTokenSyncService.getUnified2FAStatus(organizationId);
        twoFactorStats = {
          total: unified2FAData.summary.total,
          enrolled: unified2FAData.summary.enrolled,
          notEnrolled: unified2FAData.summary.notEnrolled,
          percentage: unified2FAData.summary.percentage,
          bySource: unified2FAData.summary.bySource
        };
      } catch (err) {
        logger.warn('Failed to get 2FA stats for dashboard', { organizationId, error: (err as Error).message });
      }

      let oauthAppsStats = null;
      if (isGoogleConfigured) {
        try {
          const oauthAppsData = await oauthTokenSyncService.getOAuthApps(organizationId, {
            sortBy: 'userCount',
            sortOrder: 'desc',
            limit: 5
          });
          if (oauthAppsData) {
            oauthAppsStats = {
              totalApps: oauthAppsData.total,
              totalGrants: oauthAppsData.totalGrants,
              topApps: oauthAppsData.apps.map(app => ({
                displayName: app.displayName || 'Unknown App',
                userCount: app.userCount
              }))
            };
          }
        } catch (err) {
          logger.warn('Failed to get OAuth apps stats for dashboard', { organizationId, error: (err as Error).message });
        }
      }

      const securityStats = (twoFactorStats || oauthAppsStats)
        ? { twoFactor: twoFactorStats, oauthApps: oauthAppsStats }
        : null;

      // Cards that need action: recently deleted, inactive, failed syncs and
      // pending lifecycle work. Each is counted on its own so one failing query
      // shows as "unavailable" on its card rather than blanking the others.
      const countOrNull = async (label: string, sql: string, params: unknown[]): Promise<number | null> => {
        try {
          const r = await db.query(sql, params);
          return parseInt(r.rows[0]?.count) || 0;
        } catch (err) {
          logger.warn(`Failed to count ${label} for dashboard`, { organizationId, error: (err as Error).message });
          return null;
        }
      };

      // Google keeps a deleted account restorable for 20 days.
      const googleRecentlyDeleted = isGoogleConfigured
        ? await countOrNull('recently deleted users', `
            SELECT COUNT(*) as count FROM person_directory
             WHERE organization_id = $1 AND google_workspace_id IS NOT NULL
               AND deleted_at > NOW() - INTERVAL '20 days'`, [organizationId])
        : null;

      // Active (not suspended) Google accounts with no sign-in for 30 days,
      // including accounts that have never signed in. These still hold licences.
      const googleInactive30d = isGoogleConfigured
        ? await countOrNull('inactive users', `
            SELECT COUNT(*) as count FROM gw_synced_users
             WHERE organization_id = $1 AND COALESCE(is_suspended, false) = false
               AND (last_login_time IS NULL OR last_login_time < NOW() - INTERVAL '30 days')`, [organizationId])
        : null;

      // The last sync outcome per connected platform.
      const syncErrors: Array<{ platform: 'google' | 'microsoft'; error: string | null; at: string | null }> = [];
      let syncErrorsKnown = true;
      for (const [platform, table, configured] of [
        ['google', 'gw_credentials', isGoogleConfigured],
        ['microsoft', 'ms_credentials', isMicrosoftConfigured],
      ] as const) {
        if (!configured) continue;
        try {
          const r = await db.query(
            `SELECT sync_status, sync_error, last_sync_at FROM ${table} WHERE organization_id = $1 LIMIT 1`,
            [organizationId]
          );
          const row = r.rows[0];
          if (row && (row.sync_status === 'failed' || row.sync_status === 'error')) {
            syncErrors.push({ platform, error: row.sync_error || null, at: row.last_sync_at || null });
          }
        } catch (err) {
          syncErrorsKnown = false;
          logger.warn('Failed to read sync status for dashboard', { organizationId, platform, error: (err as Error).message });
        }
      }

      const scheduledActionsPending = await countOrNull('scheduled actions', `
        SELECT COUNT(*) as count FROM scheduled_user_actions
         WHERE organization_id = $1 AND status IN ('pending', 'in_progress')`, [organizationId]);
      const offboardingPending = await countOrNull('pending offboarding', `
        SELECT COUNT(*) as count FROM scheduled_user_actions
         WHERE organization_id = $1 AND action_type = 'offboard' AND status IN ('pending', 'in_progress')`, [organizationId]);

      return {
        google: isGoogleConfigured ? {
          connected: true,
          totalUsers: parseInt(googleUsers.rows[0].count),
          suspendedUsers: parseInt(googleSuspendedUsers.rows[0].count),
          adminUsers: parseInt(admins.rows[0].count),
          lastSync: lastSync,
          licenses: googleLicenses,
          recentlyDeleted: googleRecentlyDeleted,
          inactive30d: googleInactive30d
        } : {
          connected: false,
          totalUsers: 0,
          suspendedUsers: 0,
          adminUsers: 0,
          lastSync: null as string | null,
          licenses: null as typeof googleLicenses,
          recentlyDeleted: null as number | null,
          inactive30d: null as number | null
        },
        helios: {
          totalUsers: parseInt(localUsers.rows[0].count),
          guestUsers: parseInt(guestUsers.rows[0].count),
          orphanedUsers: parseInt(orphanedUsers.rows[0].count)
        },
        microsoft: {
          connected: isMicrosoftConfigured,
          totalUsers: microsoftStats.total,
          disabledUsers: microsoftStats.suspended,
          adminUsers: microsoftStats.admins,
          lastSync: microsoftStats.lastSync,
          licenses: microsoftLicenses
        },
        security: securityStats,
        sync: {
          // null when the status could not be read, so the card can say so.
          errors: syncErrorsKnown ? syncErrors : null
        },
        lifecycle: {
          scheduledActions: scheduledActionsPending,
          pendingOffboarding: offboardingPending
        }
      };
    }, 60); // Cache for 1 minute

    successResponse(res, stats);
  } catch (error: any) {
    logger.error('Failed to get dashboard stats', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get dashboard statistics');
  }
});

/**
 * @openapi
 * /dashboard/activity:
 *   get:
 *     summary: Get recent activity
 *     description: Returns the 10 most recent activity events for the organization.
 *     tags: [Dashboard]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Recent activity events
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       action:
 *                         type: string
 *                       actor:
 *                         type: string
 *                       target:
 *                         type: string
 *                       timestamp:
 *                         type: string
 *                         format: date-time
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/activity', requirePermission('audit:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      validationErrorResponse(res, [{ field: 'organizationId', message: 'Organization ID not found' }]);
      return;
    }

    const activity = await activityTracker.getRecentActivity(organizationId, 10);

    successResponse(res, activity);
  } catch (error: any) {
    logger.error('Failed to get activity', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get activity');
  }
});

/**
 * @openapi
 * /dashboard/alerts:
 *   get:
 *     summary: Get system alerts
 *     description: |
 *       Returns actionable system alerts such as suspended users,
 *       sync failures, and configuration recommendations.
 *     tags: [Dashboard]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: System alerts
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       severity:
 *                         type: string
 *                         enum: [info, warning, error]
 *                       title:
 *                         type: string
 *                       description:
 *                         type: string
 *                       link:
 *                         type: string
 *                       action:
 *                         type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/alerts', requirePermission('security:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      validationErrorResponse(res, [{ field: 'organizationId', message: 'Organization ID not found' }]);
      return;
    }

    const alerts = [];

    // Check for suspended users
    const suspendedResult = await db.query(
`SELECT COUNT(*) as count FROM person_directory
        WHERE organization_id = $1 AND is_active = false
          AND google_workspace_id IS NOT NULL AND deleted_at IS NULL
          AND COALESCE(status, '') <> 'invited'`,
      [organizationId]
    );
    const suspendedCount = parseInt(suspendedResult.rows[0].count);

    if (suspendedCount > 0) {
      alerts.push({
        id: 'suspended-users',
        severity: 'warning',
        title: `${suspendedCount} suspended users`,
        description: 'Review and restore or remove suspended users',
        link: '/users?status=suspended'
      });
    }

    // Check for sync issues
    const syncResult = await db.query(`
      SELECT COUNT(*) as count
      FROM security_events
      WHERE organization_id = $1
      AND event_type = 'sync.failed'
      AND created_at > NOW() - INTERVAL '24 hours'
    `, [organizationId]);
    const failedSyncs = parseInt(syncResult.rows[0].count);

    if (failedSyncs > 0) {
      alerts.push({
        id: 'sync-failures',
        severity: 'error',
        title: `${failedSyncs} sync failures in last 24 hours`,
        description: 'Check Google Workspace configuration',
        link: '/settings'
      });
    }

    // Check if Google Workspace needs initial sync
    const gwCheck = await db.query(`
      SELECT gc.created_at,
             (SELECT COUNT(*) FROM person_directory WHERE organization_id = $1 AND google_workspace_id IS NOT NULL) as synced_users
      FROM gw_credentials gc
      WHERE gc.organization_id = $1
    `, [organizationId]);

    if (gwCheck.rows.length > 0 && gwCheck.rows[0].synced_users === '0') {
      alerts.push({
        id: 'initial-sync',
        severity: 'info',
        title: 'Initial Google Workspace sync recommended',
        description: 'Sync users from Google Workspace to get started',
        link: '/settings',
        action: 'Sync Now'
      });
    }

    successResponse(res, alerts);
  } catch (error: any) {
    logger.error('Failed to get alerts', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get alerts');
  }
});

/**
 * @openapi
 * /dashboard/widgets:
 *   get:
 *     summary: Get widget preferences
 *     description: Returns the user's dashboard widget configuration and layout.
 *     tags: [Dashboard]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Widget preferences
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       widgetId:
 *                         type: string
 *                       position:
 *                         type: integer
 *                       isVisible:
 *                         type: boolean
 *                       config:
 *                         type: object
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/widgets', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      validationErrorResponse(res, [{ field: 'userId', message: 'User ID not found' }]);
      return;
    }

    const cacheKey = cacheService.keys.dashboardWidgets(userId);

    const widgets = await cacheService.remember(cacheKey, async () => {
      const result = await db.query(`
        SELECT widget_id, position, is_visible, config
        FROM user_dashboard_widgets
        WHERE user_id = $1
        ORDER BY position
      `, [userId]);

      // Nothing saved: an empty list, and the frontend shows the default cards
      // from its widget registry (frontend/src/config/widgets.tsx), the one
      // place defaults are defined. A second list here used to override it.
      return result.rows.map((row: any) => ({
        widgetId: row.widget_id,
        position: row.position,
        isVisible: row.is_visible,
        config: row.config
      }));
    }, 300); // Cache for 5 minutes

    successResponse(res, widgets);
  } catch (error: any) {
    logger.error('Failed to get widgets', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get widget preferences');
  }
});

/**
 * @openapi
 * /dashboard/widgets:
 *   put:
 *     summary: Save widget preferences
 *     description: Saves the user's dashboard widget configuration and layout.
 *     tags: [Dashboard]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               widgets:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     widgetId:
 *                       type: string
 *                     isVisible:
 *                       type: boolean
 *                     config:
 *                       type: object
 *     responses:
 *       200:
 *         description: Preferences saved
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.put('/widgets', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    const widgets = req.body.widgets;

    if (!userId) {
      validationErrorResponse(res, [{ field: 'userId', message: 'User ID not found' }]);
      return;
    }

    if (!Array.isArray(widgets)) {
      validationErrorResponse(res, [{ field: 'widgets', message: 'Invalid widget data' }]);
      return;
    }

    // Begin transaction
    await db.inTransaction(async () => {
      // Clear existing widgets
      await db.query('DELETE FROM user_dashboard_widgets WHERE user_id = $1', [userId]);

      // Insert new widget preferences
      for (let i = 0; i < widgets.length; i++) {
        const widget = widgets[i];
        await db.query(`
          INSERT INTO user_dashboard_widgets (user_id, widget_id, position, is_visible, config)
          VALUES ($1, $2, $3, $4, $5)
        `, [userId, widget.widgetId, i, widget.isVisible !== false, JSON.stringify(widget.config || {})]);
      }
    });

    // Clear cache
    await cacheService.del(cacheService.keys.dashboardWidgets(userId));

    successResponse(res, { message: 'Widget preferences saved' });
  } catch (error: any) {
    logger.error('Failed to save widgets', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to save widget preferences');
  }
});

export default router;