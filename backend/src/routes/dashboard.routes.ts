import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { googleLicenseCard, type GoogleLicenseCard } from '../lib/google-license-summary.js';
import { cacheService } from '../services/cache.service.js';
import { activityTracker } from '../services/activity-tracker.service.js';
import { oauthTokenSyncService } from '../services/oauth-token-sync.service.js';
import { fail, listReply, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { orgOf } from '../lib/signature-replies.js';
import { retiredNamesCheck } from '../lib/retired-names.js';

const router = Router();
router.use(authenticateToken);

/**
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`, the activity and
 * alert lists as `{ data, next_cursor }`, and `{ error: { code, message,
 * details? } }`. The widget layout is one reply (`{ data: [...] }`): it is
 * written whole by PUT /widgets and read whole. A failure is logged with fixed
 * text and the organization id only, and a server error sends fixed text.
 */
const noOrganization = (res: Response) => fail(res, 400, 'no_organization', 'Organization ID not found');
const noUser = (res: Response) => fail(res, 400, 'no_user', 'User ID not found');
const refusedOldWidgetName = retiredNamesCheck({ widgetId: 'widget_id', isVisible: 'is_visible' });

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
 *                 data:
 *                   type: object
 *                   properties:
 *                     google:
 *                       type: object
 *                       properties:
 *                         connected:
 *                           type: boolean
 *                         person_count:
 *                           type: integer
 *                         suspended_count:
 *                           type: integer
 *                         admin_count:
 *                           type: integer
 *                         last_synced_at:
 *                           type: string
 *                           format: date-time
 *                           nullable: true
 *                     helios:
 *                       type: object
 *                       properties:
 *                         person_count:
 *                           type: integer
 *                         guest_count:
 *                           type: integer
 *                         orphaned_count:
 *                           type: integer
 *                     microsoft:
 *                       type: object
 *                       properties:
 *                         connected:
 *                           type: boolean
 *                         person_count:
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
      noOrganization(res);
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
        // Staff not in Google. Contacts (guests among them) are not part of this count.
        db.query("SELECT COUNT(*) as count FROM person_directory WHERE organization_id = $1 AND google_workspace_id IS NULL AND deleted_at IS NULL AND person_type = 'staff'", [organizationId]),
        // Guests: contacts whose Google Workspace or Microsoft 365 account the
        // vendor reports as a guest (the Users screen's Guests tab).
        db.query("SELECT COUNT(*) as count FROM person_directory WHERE organization_id = $1 AND person_type = 'contact' AND has_guest_account AND deleted_at IS NULL", [organizationId]),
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
            AND job_title_name NOT LIKE '%Chief Executive%'
            AND COALESCE(job_title_name, '') NOT IN ('CEO', '')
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
      let microsoftStats = { total: 0, suspended: 0, admins: 0, last_synced_at: null as string | null };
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
            last_synced_at: r.last_sync || null,
          };
        }
      } catch {
        logger.debug('Failed to get Microsoft 365 stats for dashboard', { organizationId });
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

      // The limits an administrator entered (Settings, License limits). For
      // Microsoft a limit replaces the reported total; for Google it is answered
      // beside Google's own total as `admin_limit`. Display-only: Helios never
      // enforces a hard cap.
      let licenseLimits: { google: number | null; microsoft: number | null } = { google: null, microsoft: null };
      try {
        const ll = await db.query(
          `SELECT value FROM organization_settings WHERE organization_id = $1 AND key = 'license_limits'`,
          [organizationId]
        );
        if (ll.rows[0]?.value) licenseLimits = { ...licenseLimits, ...JSON.parse(ll.rows[0].value) };
      } catch {
        logger.debug('Failed to read license_limits for dashboard', { organizationId });
      }

      // Google: the stored licences (lib/google-license-summary.ts). A failed read
      // leaves the card without licences, never with a made-up number.
      let googleLicenses: GoogleLicenseCard | null = null;
      if (isGoogleConfigured) {
        try {
          googleLicenses = await googleLicenseCard(organizationId, licenseLimits.google ?? null);
        } catch {
          logger.warn('Failed to read Google licences for dashboard', { organizationId });
        }
      }

      // Microsoft: each SKU is a SEPARATE license pool, so we must NOT sum across
      // them — a huge auto-provisioned free SKU (FLOW_FREE ~10k, Power BI ~1M
      // seats) would dilute the ratio and mask an exhausted paid SKU (the "healthy
      // 0%" silent-failure). Default headline = the MOST-CONSTRAINED SKU by
      // utilization, so free pools (near-0% used) can never win over a full paid
      // pool. If the admin sets an explicit aggregate limit, honor that instead.
      let microsoftLicenses:
        | { used: number; total: number | null; provider_total: number | null; last_synced_at: string | null; sku_name?: string | null; skus?: Array<{ name: string; used: number; total: number; available: number }> }
        | null = null;
      if (isMicrosoftConfigured) {
        try {
          const msl = await db.query(
            `SELECT name, seat_count, seats_assigned, last_synced_at
             FROM platform_licenses WHERE organization_id = $1 AND source = 'microsoft_365'`,
            [organizationId]
          );
          const skus: Array<{ name: string; used: number; total: number; available: number }> = msl.rows.map((r: any) => {
            const total = parseInt(r.seat_count) || 0;
            const used = parseInt(r.seats_assigned) || 0;
            return { name: r.name, total, used, available: Math.max(0, total - used) };
          });
          let lastSyncedAt: string | null = null;
          for (const r of msl.rows) {
            if (r.last_synced_at && (!lastSyncedAt || r.last_synced_at > lastSyncedAt)) lastSyncedAt = r.last_synced_at;
          }
          if (licenseLimits.microsoft != null) {
            // Admin chose to track an explicit aggregate seat total.
            const used = skus.reduce((n, s) => n + s.used, 0);
            const providerTotal = skus.reduce((n, s) => n + s.total, 0);
            microsoftLicenses = { used, total: licenseLimits.microsoft, provider_total: providerTotal > 0 ? providerTotal : null, last_synced_at: lastSyncedAt, skus };
          } else {
            const withTotals = skus.filter(s => s.total > 0);
            const tightest = withTotals.length
              ? withTotals.reduce((a, b) => (b.used / b.total > a.used / a.total ? b : a))
              : null;
            microsoftLicenses = tightest
              ? { used: tightest.used, total: tightest.total, provider_total: tightest.total, last_synced_at: lastSyncedAt, sku_name: tightest.name, skus }
              : { used: 0, total: null, provider_total: null, last_synced_at: lastSyncedAt, skus };
          }
        } catch {
          logger.debug('Failed to aggregate platform_licenses for dashboard', { organizationId });
        }
      }

      // Get security stats (unified 2FA across all sources + connected apps).
      // 2FA and connected apps are collected independently so a failure in one
      // source (e.g. a missing table) doesn't blank BOTH cards. Failures are
      // logged at warn — a silently-swallowed error here previously showed as
      // an unexplained "N/A" on the dashboard.
      let twoFactorStats = null;
      try {
        const unified2FAData = await oauthTokenSyncService.getUnified2FAStatus(organizationId);
        twoFactorStats = {
          total: unified2FAData.summary.total,
          enrolled: unified2FAData.summary.enrolled,
          not_enrolled: unified2FAData.summary.notEnrolled,
          percentage: unified2FAData.summary.percentage,
          by_source: unified2FAData.summary.bySource
        };
      } catch {
        logger.warn('Failed to get 2FA stats for dashboard', { organizationId });
      }

      let connectedAppsStats = null;
      if (isGoogleConfigured) {
        try {
          const connectedApps = await oauthTokenSyncService.getConnectedApps(organizationId, {
            sortBy: 'userCount',
            sortOrder: 'desc',
            limit: 5
          });
          if (connectedApps) {
            connectedAppsStats = {
              total_apps: connectedApps.total,
              total_grants: connectedApps.totalGrants,
              top_apps: connectedApps.apps.map(app => ({
                display_name: app.displayName || 'Unknown App',
                person_count: app.userCount
              }))
            };
          }
        } catch {
          logger.warn('Failed to get connected apps stats for dashboard', { organizationId });
        }
      }

      const securityStats = (twoFactorStats || connectedAppsStats)
        ? { two_factor: twoFactorStats, connected_apps: connectedAppsStats }
        : null;

      // Cards that need action: recently deleted, inactive, failed syncs and
      // pending lifecycle work. Each is counted on its own so one failing query
      // shows as "unavailable" on its card rather than blanking the others.
      const countOrNull = async (label: string, sql: string, params: unknown[]): Promise<number | null> => {
        try {
          const r = await db.query(sql, params);
          return parseInt(r.rows[0]?.count) || 0;
        } catch {
          logger.warn(`Failed to count ${label} for dashboard`, { organizationId });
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
        } catch {
          syncErrorsKnown = false;
          logger.warn('Failed to read sync status for dashboard', { organizationId });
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
          person_count: parseInt(googleUsers.rows[0].count),
          suspended_count: parseInt(googleSuspendedUsers.rows[0].count),
          admin_count: parseInt(admins.rows[0].count),
          last_synced_at: lastSync,
          licenses: googleLicenses,
          recently_deleted: googleRecentlyDeleted,
          inactive_30d: googleInactive30d
        } : {
          connected: false,
          person_count: 0,
          suspended_count: 0,
          admin_count: 0,
          last_synced_at: null as string | null,
          licenses: null as typeof googleLicenses,
          recently_deleted: null as number | null,
          inactive_30d: null as number | null
        },
        helios: {
          person_count: parseInt(localUsers.rows[0].count),
          guest_count: parseInt(guestUsers.rows[0].count),
          orphaned_count: parseInt(orphanedUsers.rows[0].count)
        },
        microsoft: {
          connected: isMicrosoftConfigured,
          person_count: microsoftStats.total,
          suspended_count: microsoftStats.suspended,
          admin_count: microsoftStats.admins,
          last_synced_at: microsoftStats.last_synced_at,
          licenses: microsoftLicenses
        },
        security: securityStats,
        sync: {
          // null when the status could not be read, so the card can say so.
          errors: syncErrorsKnown ? syncErrors : null
        },
        lifecycle: {
          scheduled_actions: scheduledActionsPending,
          pending_offboarding: offboardingPending
        }
      };
    }, 60); // Cache for 1 minute

    ok(res, stats);
  } catch {
    logger.error('Failed to get dashboard stats', orgOf(req));
    serverError(res, 'Failed to get dashboard statistics');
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
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       type:
 *                         type: string
 *                       severity:
 *                         type: string
 *                       title:
 *                         type: string
 *                       actor_email:
 *                         type: string
 *                       person_id:
 *                         type: string
 *                       created_at:
 *                         type: string
 *                         format: date-time
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/activity', requirePermission('audit:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    // Ten by default, as before; paged in the query, newest first.
    const q = readListQuery(req, res, 10);
    if (!q) return;

    const activity = await activityTracker.getRecentActivity(organizationId, q.limit + 1, q.offset);

    listReply(res, activity, q);
  } catch {
    logger.error('Failed to get activity', orgOf(req));
    serverError(res, 'Failed to get activity');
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
      noOrganization(res);
      return;
    }

    const q = readListQuery(req, res);
    if (!q) return;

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

    // At most three, worked out here: paged in memory.
    pageOf(res, alerts, q);
  } catch {
    logger.error('Failed to get alerts', orgOf(req));
    serverError(res, 'Failed to get alerts');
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
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       widget_id:
 *                         type: string
 *                       position:
 *                         type: integer
 *                       is_visible:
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
      noUser(res);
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
        widget_id: row.widget_id,
        position: row.position,
        is_visible: row.is_visible,
        config: row.config
      }));
    }, 300); // Cache for 5 minutes

    ok(res, widgets);
  } catch {
    logger.error('Failed to get widgets', orgOf(req));
    serverError(res, 'Failed to get widget preferences');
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
 *                     widget_id:
 *                       type: string
 *                     is_visible:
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
      noUser(res);
      return;
    }

    if (!Array.isArray(widgets)) {
      fail(res, 400, 'validation_failed', 'Validation failed', {
        fields: [{ field: 'widgets', message: 'Invalid widget data' }],
      });
      return;
    }
    if (refusedOldWidgetName(res, widgets)) return;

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
        `, [userId, widget.widget_id, i, widget.is_visible !== false, JSON.stringify(widget.config || {})]);
      }
    });

    // Clear cache
    await cacheService.del(cacheService.keys.dashboardWidgets(userId));

    ok(res, { updated: true });
  } catch {
    logger.error('Failed to save widgets', orgOf(req));
    serverError(res, 'Failed to save widget preferences');
  }
});

export default router;