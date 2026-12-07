import { logger } from '../utils/logger.js';
import { cacheService } from './cache.service.js';
import { db } from '../database/connection.js';
import { googleWorkspaceService } from './google-workspace.service.js';
import { decodeServiceAccountKey } from './gw-credentials.js';
import { OAuthTokenSyncService } from './oauth-token-sync.service.js';
import { loadSyncSettings } from '../lib/sync-settings.js';
import { microsoftSyncService } from './microsoft-sync.service.js';
import { fieldDriftService } from './field-drift.service.js';
import { purposeFromGoogle } from '../lib/account-purpose.js';
import { loginActivitySync } from './login-activity-sync.service.js';
import { appAccessActivitySync } from './app-access-activity-sync.service.js';
import { googleScopeGrants } from './google-scope-grants.service.js';
import { ABSENT_FROM_GOOGLE, shouldMarkDeleted, withinAbsenceGrace } from '../lib/sync-absence.js';

interface SyncConfig {
  minInterval: number; // Platform minimum in seconds
  defaultInterval: number; // Default for new organizations in seconds
  maxInterval: number; // Maximum allowed in seconds
  tokenSyncInterval: number; // OAuth token sync interval in seconds (less frequent)
}


/**
 * The scheduled directory and OAuth-token syncs can be switched off with
 * GOOGLE_BACKGROUND_SYNC_ENABLED=false (default on). Scripted browser tests
 * that replay recorded Google answers turn them off so background calls do not
 * use up the recorded answers a test is waiting for. Manual syncs still run.
 */
export function backgroundGoogleSyncDisabled(): boolean {
  return process.env['GOOGLE_BACKGROUND_SYNC_ENABLED'] === 'false';
}

export class SyncSchedulerService {
  private syncIntervals: Map<string, NodeJS.Timeout> = new Map();
  /** When the next automatic sync is due, per organization. Absent = none scheduled. */
  private nextSyncAt: Map<string, Date> = new Map();
  private tokenSyncIntervals: Map<string, NodeJS.Timeout> = new Map();
  private lastTokenSync: Map<string, Date> = new Map();
  private config: SyncConfig;
  private oauthTokenSyncService: OAuthTokenSyncService;

  constructor() {
    this.config = {
      minInterval: parseInt(process.env.MIN_SYNC_INTERVAL_SECONDS || '300'),  // 5 minutes
      defaultInterval: parseInt(process.env.DEFAULT_SYNC_INTERVAL_SECONDS || '900'),  // 15 minutes
      maxInterval: parseInt(process.env.MAX_SYNC_INTERVAL_SECONDS || '86400'),  // 24 hours
      tokenSyncInterval: parseInt(process.env.TOKEN_SYNC_INTERVAL_SECONDS || '21600')  // 6 hours default
    };

    this.oauthTokenSyncService = new OAuthTokenSyncService();
    logger.info('Sync scheduler initialized', this.config);
  }

  /**
   * Start automatic sync for an organization, using ITS settings.
   *
   * The interval used to be `this.config.defaultInterval` with a comment saying
   * "use default for now"; the organization's setting was never read, automatic
   * sync could not be turned off, and Microsoft 365 was never synced on a
   * schedule at all. Now the saved settings decide, and every connected platform
   * runs on the same tick.
   */
  async startOrganizationSync(organizationId: string): Promise<void> {
    if (backgroundGoogleSyncDisabled()) {
      logger.info('Background Google sync is off (GOOGLE_BACKGROUND_SYNC_ENABLED=false)', { organizationId });
      return;
    }
    try {
      await this.scheduleFromSettings(organizationId);
      // Run initial sync so a freshly started server is current.
      await this.runScheduledSync(organizationId);
    } catch (error) {
      logger.error('Failed to start organization sync', { organizationId, error });
    }
  }

  /**
   * Re-read the settings and reschedule, WITHOUT running a sync. Called when an
   * admin saves the Advanced settings, so a change takes effect immediately.
   */
  async scheduleFromSettings(organizationId: string): Promise<void> {
    this.stopOrganizationSync(organizationId);
    const settings = await loadSyncSettings(organizationId);
    if (!settings.autoSyncEnabled) {
      logger.info('Automatic sync is off for organization', { organizationId });
      return;
    }
    const seconds = Math.max(this.config.minInterval, Math.min(settings.intervalSeconds, this.config.maxInterval));
    const intervalMs = seconds * 1000;
    this.nextSyncAt.set(organizationId, new Date(Date.now() + intervalMs));
    const timeout = setInterval(() => {
      this.nextSyncAt.set(organizationId, new Date(Date.now() + intervalMs));
      this.runScheduledSync(organizationId).catch((error) => {
        logger.error('Scheduled sync failed for organization', { organizationId, error });
      });
    }, intervalMs);
    this.syncIntervals.set(organizationId, timeout);
    logger.info('Scheduled sync for organization', { organizationId, intervalSeconds: seconds });
  }

  /** Every connected platform, on one tick. Each is independent: one failing does not stop the other. */
  private async runScheduledSync(organizationId: string): Promise<void> {
    await this.syncOrganizationData(organizationId).catch((error) =>
      logger.error('Scheduled Google sync failed', { organizationId, error: error?.message }),
    );
    // Login events for the Login Locations block, at most once an hour. Not
    // awaited, so it never delays the rest of the tick; it never throws.
    this.pullLoginActivity(organizationId);
    // App access events for the app register: only while the register is
    // switched on, at most once an hour. Never throws.
    appAccessActivitySync.pullIfEnabledAndDue(organizationId).catch((error: any) =>
      logger.warn('App access pull failed', { organizationId, reason: error?.message }),
    );
    // Which features Google has granted Helios, once a day. Never throws.
    googleScopeGrants.checkIfDue(organizationId).catch((): void => undefined);
    try {
      const ms = await db.query(
        'SELECT 1 FROM ms_credentials WHERE organization_id = $1 AND is_active = true',
        [organizationId],
      );
      if (ms.rows.length > 0) await microsoftSyncService.syncAll(organizationId);
    } catch (error: any) {
      logger.error('Scheduled Microsoft 365 sync failed', { organizationId, error: error?.message });
    }
  }

  /**
   * Start a login activity pull if one is due (at most once an hour). Returns the
   * pull so a caller may wait for it; it resolves even when the pull fails.
   */
  pullLoginActivity(organizationId: string): Promise<unknown> {
    return loginActivitySync.pullIfDue(organizationId).catch((error: any): null => {
      logger.warn('Login activity pull failed', { organizationId, reason: error?.message });
      return null;
    });
  }

  /** For the header stamp: the schedule as it actually is, not as a setting says it should be. */
  getSchedule(organizationId: string): { scheduled: boolean; nextSyncAt: string | null } {
    const next = this.nextSyncAt.get(organizationId);
    return { scheduled: this.syncIntervals.has(organizationId), nextSyncAt: next ? next.toISOString() : null };
  }

  /**
   * Stop sync for an organization
   */
  stopOrganizationSync(organizationId: string): void {
    const interval = this.syncIntervals.get(organizationId);
    this.nextSyncAt.delete(organizationId);
    if (interval) {
      clearInterval(interval);
      this.syncIntervals.delete(organizationId);
      logger.info('Stopped sync for organization', { organizationId });
    }
  }

  /**
   * Stop all syncs (for graceful shutdown)
   */
  stopAll(): void {
    for (const [organizationId, interval] of this.syncIntervals) {
      clearInterval(interval);
      logger.info('Stopped sync for organization', { organizationId });
    }
    this.syncIntervals.clear();

    // Also stop token sync intervals
    for (const [organizationId, interval] of this.tokenSyncIntervals) {
      clearInterval(interval);
      logger.info('Stopped token sync for organization', { organizationId });
    }
    this.tokenSyncIntervals.clear();

    logger.info('All sync schedulers stopped');
  }

  /**
   * Start OAuth token sync for an organization
   */
  async startTokenSync(organizationId: string): Promise<void> {
    if (backgroundGoogleSyncDisabled()) return;
    try {
      // Stop existing token sync if any
      this.stopTokenSync(organizationId);

      const intervalMs = this.config.tokenSyncInterval * 1000;

      // Set up new interval for token sync
      const timeout = setInterval(() => {
        this.syncOAuthTokens(organizationId).catch(error => {
          logger.error('OAuth token sync failed for organization', { organizationId, error });
        });
      }, intervalMs);

      this.tokenSyncIntervals.set(organizationId, timeout);

      // Run initial token sync
      await this.syncOAuthTokens(organizationId);

      logger.info('Started OAuth token sync for organization', {
        organizationId,
        intervalSeconds: this.config.tokenSyncInterval
      });
    } catch (error) {
      logger.error('Failed to start token sync', { organizationId, error });
    }
  }

  /**
   * Stop OAuth token sync for an organization
   */
  stopTokenSync(organizationId: string): void {
    const interval = this.tokenSyncIntervals.get(organizationId);
    if (interval) {
      clearInterval(interval);
      this.tokenSyncIntervals.delete(organizationId);
      logger.info('Stopped token sync for organization', { organizationId });
    }
  }

  /**
   * Sync OAuth tokens for an organization
   */
  async syncOAuthTokens(organizationId: string): Promise<{ success: boolean; message: string; stats?: any }> {
    try {
      logger.info('Starting OAuth token sync for organization', { organizationId });

      const result = await this.oauthTokenSyncService.syncAllTokens(organizationId);

      this.lastTokenSync.set(organizationId, new Date());

      logger.info('OAuth token sync completed', {
        organizationId,
        usersProcessed: result.usersProcessed,
        tokensProcessed: result.tokensProcessed,
        appsFound: result.appsFound
      });

      return {
        success: true,
        message: 'OAuth token sync completed successfully',
        stats: result
      };
    } catch (error: any) {
      logger.error('OAuth token sync failed', { organizationId, error: error.message });
      return {
        success: false,
        message: error.message || 'OAuth token sync failed'
      };
    }
  }

  /**
   * Get last token sync time for an organization
   */
  getLastTokenSyncTime(organizationId: string): Date | null {
    return this.lastTokenSync.get(organizationId) || null;
  }

  /**
   * Sync data for a specific organization
   */
  async syncOrganizationData(organizationId: string): Promise<void> {
    try {
      // Get organization info and admin email from credentials
      const orgResult = await db.query(`
        SELECT o.domain, o.name, gc.admin_email, gc.domain AS workspace_domain
        FROM organizations o
        LEFT JOIN gw_credentials gc ON o.id = gc.organization_id
        WHERE o.id = $1
      `, [organizationId]);

      if (orgResult.rows.length === 0) {
        throw new Error('Organization not found');
      }

      const org = orgResult.rows[0];

      if (!org.admin_email) {
        throw new Error('Admin email not configured for organization');
      }

      // The Google Workspace domain this sync reads (the one the connection
      // was set up with). The organisation's own domain can be a different
      // one, and naming it here made the log point at the wrong directory.
      const workspaceDomain: string = org.workspace_domain || org.domain;

      logger.info('Starting sync for organization', { organizationId, domain: workspaceDomain });

      // Get every user from Google Workspace, all pages. A failed page fails
      // the sync, so nothing below acts on a partial list.
      const usersResult = await googleWorkspaceService.getUsers(
        organizationId,
        workspaceDomain,
        org.admin_email,
        500,
        { allPages: true }
      );

      if (!usersResult.success || !usersResult.users) {
        throw new Error(usersResult.error || 'Failed to fetch users from Google Workspace');
      }

      const users = usersResult.users;
      const { fieldOwnership } = await loadSyncSettings(organizationId);
      const ownershipTotals = { pulled: 0, drifted: 0, converged: 0 };

      // Clear existing synced users for this organization
      await db.query('DELETE FROM gw_synced_users WHERE organization_id = $1', [organizationId]);

      // Insert all users into gw_synced_users table AND create/update organization_users
      for (const user of users) {
        // Insert into gw_synced_users (cache table)
        await db.query(`
          INSERT INTO gw_synced_users (
            organization_id, google_id, email,
            given_name, family_name, full_name,
            is_admin, is_suspended, org_unit_path,
            creation_time, last_login_time, raw_data,
            is_enrolled_2sv, is_enforced_2sv,
            last_sync_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
        `, [
          organizationId,
          user.id,
          user.primaryEmail,
          user.name?.givenName || '',
          user.name?.familyName || '',
          user.name?.fullName || '',
          user.isAdmin || user.isDelegatedAdmin || false,
          user.suspended || false,
          user.orgUnitPath || '/',
          user.creationTime || null,
          user.lastLoginTime || null,
          JSON.stringify(user),
          // 2SV status is already fetched (getUsers uses projection:'full'); persist
          // it so the primary sync no longer resets 2FA-adoption to 0 every run.
          (user as any).isEnrolledIn2Sv || false,
          (user as any).isEnforcedIn2Sv || false
        ]);

        // Match on the Google id first, email second.
        //
        // Matching on email alone made a rename in Google look like a new person:
        // the old row kept the old address and a second row was created (the
        // release-address test left three rows for one person). Email is only a
        // fallback, for a row with no Google id yet, or a deleted row whose address a
        // re-created account now uses. A live row that belongs to a DIFFERENT Google
        // account is never taken over.
        const existingUser = await db.query(
          `SELECT id, google_workspace_id, email, deleted_at, deleted_reason FROM organization_users
            WHERE organization_id = $1
              AND (google_workspace_id = $2
                   OR (lower(email) = lower($3)
                       AND (google_workspace_id IS NULL OR google_workspace_id = $2 OR deleted_at IS NOT NULL)))
            ORDER BY (google_workspace_id = $2) DESC NULLS LAST
            LIMIT 1`,
          [organizationId, user.id, user.primaryEmail]
        );

        // Renamed in Google: carry the new address, unless another row already holds it.
        if (existingUser.rows.length > 0 && existingUser.rows[0].email.toLowerCase() !== String(user.primaryEmail).toLowerCase()) {
          const taken = await db.query('SELECT id FROM organization_users WHERE lower(email) = lower($1) AND id <> $2', [user.primaryEmail, existingUser.rows[0].id]);
          if (taken.rows.length === 0) {
            await db.query('UPDATE organization_users SET email = $1, updated_at = NOW() WHERE id = $2', [user.primaryEmail, existingUser.rows[0].id]);
            logger.info('User renamed in Google; email updated in Helios', { from: existingUser.rows[0].email, to: user.primaryEmail });
          } else {
            logger.warn('User renamed in Google but the new address is held by another Helios row; left unchanged', {
              googleId: user.id, from: existingUser.rows[0].email, to: user.primaryEmail, conflictingRow: taken.rows[0].id,
            });
          }
        }
        // A deleted row whose address a new Google account now uses: bring it back.
        if (existingUser.rows.length > 0 && existingUser.rows[0].deleted_at && existingUser.rows[0].google_workspace_id !== user.id) {
          await db.query(`UPDATE organization_users SET deleted_at = NULL, deleted_reason = NULL, status = 'active', updated_at = NOW() WHERE id = $1`, [existingUser.rows[0].id]);
        }
        // Marked deleted by an earlier sync because Google did not list the
        // account, and Google lists it again: bring the person back. A person an
        // admin deleted has no reason recorded and stays deleted.
        if (existingUser.rows.length > 0 && existingUser.rows[0].deleted_at
            && existingUser.rows[0].google_workspace_id === user.id
            && existingUser.rows[0].deleted_reason === ABSENT_FROM_GOOGLE) {
          await db.query(
            `UPDATE organization_users SET deleted_at = NULL, deleted_reason = NULL, status = $2, updated_at = NOW() WHERE id = $1`,
            [existingUser.rows[0].id, user.suspended ? 'suspended' : 'active'],
          );
          logger.warn('Person the sync had marked deleted is listed by Google again; restored in Helios', { email: user.primaryEmail, googleId: user.id });
        }

        let heliosUserId: string | null = existingUser.rows[0]?.id ?? null;
        if (existingUser.rows.length > 0) {
          // Update existing user with Google Workspace ID
          await db.query(`
            UPDATE organization_users
            SET google_workspace_id = $1,
                first_name = $2,
                last_name = $3,
                -- A deleted row stays inactive even while Google still lists
                -- the account.
                is_active = CASE WHEN deleted_at IS NOT NULL THEN false ELSE $4 END,
                updated_at = NOW()
            WHERE id = $5
          `, [
            user.id,
            user.name?.givenName || '',
            user.name?.familyName || '',
            !user.suspended,
            existingUser.rows[0].id
          ]);
          logger.info('Updated existing user with Google Workspace ID', {
            email: user.primaryEmail,
            googleId: user.id
          });
        } else {
          // Create new user from Google Workspace
          // Google Workspace users authenticate via Google, so they don't need a password
          // We set a placeholder hash that cannot be used for login
          const placeholderHash = 'GOOGLE_WORKSPACE_AUTH';

          const inserted = await db.query(`
            INSERT INTO organization_users (
              organization_id, email, first_name, last_name,
              google_workspace_id, is_active, role, password_hash, user_type, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'staff', NOW(), NOW())
            RETURNING id
          `, [
            organizationId,
            user.primaryEmail,
            user.name?.givenName || '',
            user.name?.familyName || '',
            user.id,
            !user.suspended,
            'user', // Default role for synced users
            placeholderHash
          ]);
          heliosUserId = inserted.rows[0]?.id ?? null;
          logger.info('Created new user from Google Workspace', {
            email: user.primaryEmail,
            googleId: user.id
          });
        }

        // Profile fields: pull what Google owns, record what differs. Before this the
        // sync copied back only names and suspended status, so edits made in Google to
        // title, department, manager, phones or location never reached Helios.
        // Account purpose set in Google (Helios.AccountPurpose) reaches Helios. An
        // absent attribute changes nothing: it is not a request to reset to person.
        const googlePurpose = purposeFromGoogle(user.customSchemas);
        if (heliosUserId && googlePurpose) {
          const changed = await db.query(
            `UPDATE organization_users SET account_purpose = $1, updated_at = NOW()
              WHERE id = $2 AND account_purpose IS DISTINCT FROM $1 RETURNING id`,
            [googlePurpose, heliosUserId],
          );
          if (changed.rows.length) logger.info('Account purpose taken from Google', { email: user.primaryEmail, purpose: googlePurpose });
        }

        if (heliosUserId) {
          try {
            const r = await fieldDriftService.reconcileUser(organizationId, heliosUserId, user, fieldOwnership);
            ownershipTotals.pulled += r.pulled; ownershipTotals.drifted += r.drifted; ownershipTotals.converged += r.converged;
          } catch (e: any) {
            logger.warn('Field ownership reconcile failed for a user', { email: user.primaryEmail, error: e?.message });
          }
        }
      }
      logger.info('Field ownership applied', { organizationId, ...ownershipTotals });

      // Users that no longer exist in Google (deleted in the Admin console, or
      // by another tool) used to stay Active in Helios forever, so they are
      // marked deleted: the Users list shows them under Deleted and Restore can
      // still undelete them in Google for 20 days. Absence from the list alone
      // is not enough (lib/sync-absence.ts): a person linked in the last few
      // minutes is left alone, and anyone else is marked only when Google
      // answers "not found" for their account.
      const presentIds = users.map((u) => u.id).filter(Boolean);
      const missing = await db.query(
        `SELECT id, email, google_workspace_id,
                GREATEST(created_at, COALESCE(google_workspace_last_sync, created_at)) AS linked_at
           FROM organization_users
          WHERE organization_id = $1
            AND google_workspace_id IS NOT NULL
            AND NOT (google_workspace_id = ANY($2::text[]))
            AND COALESCE(status, 'active') <> 'deleted'`,
        [organizationId, presentIds]
      );
      const goneEmails: string[] = [];
      const keptEmails: { email: string; why: string }[] = [];
      for (const row of missing.rows) {
        if (withinAbsenceGrace(row.linked_at)) {
          keptEmails.push({ email: row.email, why: 'linked to Google in the last few minutes' });
          continue;
        }
        const answer = await googleWorkspaceService.googleAccountExists(organizationId, row.google_workspace_id);
        if (!shouldMarkDeleted(answer)) {
          keptEmails.push({ email: row.email, why: answer === 'present' ? 'Google still has the account' : 'Google could not confirm it is gone' });
          continue;
        }
        await db.query(
          `UPDATE organization_users
              SET status = 'deleted', is_active = false, deleted_at = COALESCE(deleted_at, NOW()),
                  deleted_reason = $2, updated_at = NOW()
            WHERE id = $1`,
          [row.id, ABSENT_FROM_GOOGLE]
        );
        goneEmails.push(row.email);
      }
      const markedDeleted = goneEmails.length;
      if (markedDeleted > 0) {
        logger.warn('Users Google no longer has marked deleted in Helios', {
          organizationId,
          count: markedDeleted,
          emails: goneEmails
        });
      }
      if (keptEmails.length > 0) {
        logger.info('Users missing from the Google list left as they are', { organizationId, people: keptEmails });
      }

      // Update organization_modules table with last sync
      const moduleResult = await db.query(
        `SELECT id FROM modules WHERE slug = 'google_workspace' LIMIT 1`
      );

      if (moduleResult.rows.length > 0) {
        const moduleId = moduleResult.rows[0].id;
        await db.query(`
          UPDATE organization_modules
          SET last_sync_at = NOW(),
              config = config || $3::jsonb,
              updated_at = NOW()
          WHERE organization_id = $1 AND module_id = $2
        `, [organizationId, moduleId, JSON.stringify({ user_count: users.length })]);
      }

      logger.info('Sync completed successfully', {
        organizationId,
        domain: workspaceDomain,
        userCount: users.length,
        markedDeleted
      });

      // Record the outcome where the admin screens can read it. Google never did
      // this (Microsoft always has), so a broken connection looked healthy: the
      // deleted-workspace failure on 2026-09-13 still showed "synced 21m ago".
      await db.query(
        `UPDATE gw_credentials SET last_sync_at = NOW(), sync_status = 'completed', sync_error = NULL, updated_at = NOW()
          WHERE organization_id = $1`,
        [organizationId],
      ).catch((e: any) => logger.warn('Could not record the Google sync outcome', { organizationId, error: e?.message }));

      // The directory just changed; anything summarising it is now wrong.
      await cacheService.invalidateDirectory(organizationId).catch((e: any) =>
        logger.warn('Could not invalidate directory caches after sync', { organizationId, error: e?.message }),
      );

    } catch (error: any) {
      logger.error('Sync failed for organization', { organizationId, error: error.message });
      await db.query(
        `UPDATE gw_credentials SET sync_status = 'failed', sync_error = $2, updated_at = NOW()
          WHERE organization_id = $1`,
        [organizationId, String(error?.message || error).slice(0, 1000)],
      ).catch((e: any) => logger.warn('Could not record the Google sync failure', { organizationId, error: e?.message }));
      throw error;
    }
  }

  /**
   * Manual sync trigger for immediate sync
   */
  async manualSync(organizationId: string): Promise<{ success: boolean; message: string; stats?: any }> {
    try {
      await this.syncOrganizationData(organizationId);

      // Get updated stats from gw_synced_users
      const statsResult = await db.query(
        `SELECT COUNT(*) as total_users,
                COUNT(CASE WHEN is_suspended = false THEN 1 END) as active_users,
                COUNT(CASE WHEN is_suspended = true THEN 1 END) as suspended_users,
                COUNT(CASE WHEN is_admin = true THEN 1 END) as admin_users,
                MAX(last_sync_at) as last_sync
         FROM gw_synced_users WHERE organization_id = $1`,
        [organizationId]
      );

      return {
        success: true,
        message: 'Sync completed successfully',
        stats: statsResult.rows[0] || null
      };
    } catch (error: any) {
      return {
        success: false,
        message: error.message || 'Sync failed'
      };
    }
  }

  /**
   * Get organization dashboard stats
   */
  /**
   * Get license data from Google Workspace Reports API
   * Note: This data is 2+ days behind due to Google's reporting delay
   */
  private async getLicenseData(organizationId: string): Promise<any> {
    try {
      const { JWT } = await import('google-auth-library');
      const { google } = await import('googleapis');

      // Get organization credentials
      const credsResult = await db.query(
        `SELECT gc.service_account_key, gc.admin_email
         FROM gw_credentials gc
         WHERE gc.organization_id = $1`,
        [organizationId]
      );

      if (credsResult.rows.length === 0) {
        return null; // No Google Workspace configured
      }

      const { service_account_key, admin_email } = credsResult.rows[0];
      const serviceAccount = decodeServiceAccountKey(service_account_key);

      // Create JWT client with Reports API scope
      const jwtClient = new JWT({
        email: serviceAccount.client_email,
        key: serviceAccount.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.reports.usage.readonly'],
        subject: admin_email
      });

      const reports = google.admin({ version: 'reports_v1', auth: jwtClient });

      // Get date from 2 days ago (Reports API requirement)
      const twoDaysAgo = new Date();
      twoDaysAgo.setDate(twoDaysAgo.getDate() - 2);
      const dateStr = twoDaysAgo.toISOString().split('T')[0]; // YYYY-MM-DD

      // Fetch license usage data
      const response = await reports.customerUsageReports.get({
        date: dateStr,
        parameters: 'accounts:gsuite_unlimited_total_licenses,accounts:gsuite_unlimited_used_licenses,accounts:gsuite_basic_total_licenses,accounts:gsuite_basic_used_licenses,accounts:gsuite_enterprise_total_licenses,accounts:gsuite_enterprise_used_licenses'
      });

      // Parse the response to extract license data
      const usageReports = response.data.usageReports || [];
      if (usageReports.length === 0) {
        return null;
      }

      const parameters = usageReports[0].parameters || [];
      const licenseData: any = {
        reportDate: dateStr,
        total: 0,
        used: 0,
        byEdition: {}
      };

      // Extract license counts
      parameters.forEach((param: any) => {
        const name = param.name;
        const value = parseInt(param.intValue || '0');

        if (name.includes('_total_licenses')) {
          licenseData.total += value;
          const edition = name.replace('accounts:gsuite_', '').replace('_total_licenses', '');
          if (!licenseData.byEdition[edition]) {
            licenseData.byEdition[edition] = { total: 0, used: 0 };
          }
          licenseData.byEdition[edition].total = value;
        } else if (name.includes('_used_licenses')) {
          licenseData.used += value;
          const edition = name.replace('accounts:gsuite_', '').replace('_used_licenses', '');
          if (!licenseData.byEdition[edition]) {
            licenseData.byEdition[edition] = { total: 0, used: 0 };
          }
          licenseData.byEdition[edition].used = value;
        }
      });

      return licenseData;
    } catch (error: any) {
      logger.error('Failed to fetch license data from Reports API', { organizationId, error: error.message });
      return null;
    }
  }

  async getOrganizationStats(organizationId: string): Promise<any> {
    // Get platform-specific stats instead of merged stats
    const [googleStats, microsoftStats, heliosStats] = await Promise.all([
      this.getGoogleWorkspaceStats(organizationId),
      this.getMicrosoft365Stats(organizationId),
      this.getHeliosStats(organizationId)
    ]);

    return {
      google: googleStats,
      microsoft: microsoftStats,
      helios: heliosStats
    };
  }

  /**
   * Get Google Workspace specific stats
   */
  async getGoogleWorkspaceStats(organizationId: string): Promise<any> {
    // Check if Google Workspace is connected
    const gwCredsResult = await db.query(
      `SELECT id FROM gw_credentials WHERE organization_id = $1`,
      [organizationId]
    );

    if (gwCredsResult.rows.length === 0) {
      return {
        connected: false,
        totalUsers: 0,
        suspendedUsers: 0,
        adminUsers: 0,
        lastSync: null,
        licenses: null
      };
    }

    // Get stats from organization_users for Google Workspace users
    const result = await db.query(
      `SELECT COUNT(*) as total_users,
              COUNT(CASE WHEN status = 'suspended' AND deleted_at IS NULL THEN 1 END) as suspended_users
       FROM organization_users
       WHERE organization_id = $1
         AND google_workspace_id IS NOT NULL
         AND deleted_at IS NULL`,
      [organizationId]
    );

    // Get admin count from organization_users for Google Workspace users
    const adminResult = await db.query(
      `SELECT COUNT(*) as admin_count
       FROM organization_users
       WHERE organization_id = $1
         AND google_workspace_id IS NOT NULL
         AND role = 'admin'
         AND deleted_at IS NULL`,
      [organizationId]
    );

    // Get last sync time
    const syncResult = await db.query(
      `SELECT MAX(last_sync_at) as last_sync
       FROM gw_synced_users
       WHERE organization_id = $1`,
      [organizationId]
    );

    // Get license data from Reports API
    const licenseData = await this.getLicenseData(organizationId);

    const row = result.rows[0];
    const adminRow = adminResult.rows[0];

    return {
      connected: true,
      totalUsers: parseInt(row.total_users) || 0,
      suspendedUsers: parseInt(row.suspended_users) || 0,
      adminUsers: parseInt(adminRow.admin_count) || 0,
      lastSync: syncResult.rows.length > 0 ? syncResult.rows[0].last_sync : null,
      licenses: licenseData
    };
  }

  /**
   * Get Microsoft 365 specific stats
   */
  async getMicrosoft365Stats(organizationId: string): Promise<any> {
    try {
      // Check if Microsoft 365 is connected
      const m365CredsResult = await db.query(
        `SELECT id FROM microsoft365_credentials WHERE organization_id = $1`,
        [organizationId]
      );

      if (m365CredsResult.rows.length === 0) {
        return {
          connected: false,
          totalUsers: 0,
          disabledUsers: 0,
          adminUsers: 0,
          lastSync: null,
          licenses: null
        };
      }
    } catch (error: any) {
      // Table doesn't exist yet or other DB error - Microsoft 365 not set up
      logger.debug('Microsoft 365 credentials table not found or error querying', { error: error.message });
      return {
        connected: false,
        totalUsers: 0,
        disabledUsers: 0,
        adminUsers: 0,
        lastSync: null,
        licenses: null
      };
    }

    // Get stats from organization_users for Microsoft 365 users
    const result = await db.query(
      `SELECT COUNT(*) as total_users,
              COUNT(CASE WHEN is_active = false AND deleted_at IS NULL THEN 1 END) as disabled_users,
              COUNT(CASE WHEN role = 'admin' AND deleted_at IS NULL THEN 1 END) as admin_users
       FROM organization_users
       WHERE organization_id = $1
         AND microsoft_365_id IS NOT NULL
         AND deleted_at IS NULL`,
      [organizationId]
    );

    // Get last sync time
    const syncResult = await db.query(
      `SELECT MAX(microsoft_365_last_sync) as last_sync
       FROM organization_users
       WHERE organization_id = $1 AND microsoft_365_id IS NOT NULL`,
      [organizationId]
    );

    const row = result.rows[0];

    return {
      connected: true,
      totalUsers: parseInt(row.total_users) || 0,
      disabledUsers: parseInt(row.disabled_users) || 0,
      adminUsers: parseInt(row.admin_users) || 0,
      lastSync: syncResult.rows.length > 0 ? syncResult.rows[0].last_sync : null,
      licenses: null // TODO: Get from Microsoft Graph subscribedSkus API
    };
  }

  /**
   * Get Helios-only stats (users not in external platforms)
   */
  async getHeliosStats(organizationId: string): Promise<any> {
    const result = await db.query(
      `SELECT COUNT(*) as total_users,
              COUNT(CASE WHEN is_guest = true THEN 1 END) as guest_users,
              COUNT(CASE WHEN is_active = true THEN 1 END) as active_users
       FROM organization_users
       WHERE organization_id = $1
         AND google_workspace_id IS NULL
         AND microsoft_365_id IS NULL
         AND deleted_at IS NULL`,
      [organizationId]
    );

    const row = result.rows[0];

    return {
      totalUsers: parseInt(row.total_users) || 0,
      guestUsers: parseInt(row.guest_users) || 0,
      activeUsers: parseInt(row.active_users) || 0
    };
  }

  /**
   * Get cached users for an organization
   */
  async getCachedUsers(organizationId: string): Promise<any[]> {
    const result = await db.query(
      `SELECT
        id,
        google_id,
        email,
        full_name,
        given_name,
        family_name,
        org_unit_path,
        department,
        job_title,
        is_admin,
        is_suspended,
        last_login_time,
        creation_time,
        last_sync_at
       FROM gw_synced_users
       WHERE organization_id = $1
       ORDER BY full_name`,
      [organizationId]
    );

    return result.rows;
  }
}

export const syncScheduler = new SyncSchedulerService();