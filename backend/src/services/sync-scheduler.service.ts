import { logger } from '../utils/logger.js';
import { inBackground } from '../lib/background.js';
import { cacheService } from './cache.service.js';
import { db } from '../database/connection.js';
import { googleWorkspaceService } from './google-workspace.service.js';
import { googleLicenseSyncService } from './google-license-sync.service.js';
import { OAuthTokenSyncService } from './oauth-token-sync.service.js';
import {
  loadSyncSettings,
  syncSettingsNeedSaving,
  SyncSettingsNeedSavingError,
  SYNC_SETTINGS_NEED_SAVING_CODE,
} from '../lib/sync-settings.js';
import { microsoftSyncService } from './microsoft-sync.service.js';
import { fieldDriftService } from './field-drift.service.js';
import { purposeFromGoogle } from '../lib/account-purpose.js';
import { loginActivitySync } from './login-activity-sync.service.js';
import { appAccessActivitySync } from './app-access-activity-sync.service.js';
import { googleScopeGrants } from './google-scope-grants.service.js';
import { ABSENT_FROM_GOOGLE, shouldMarkDeleted, withinAbsenceGrace } from '../lib/sync-absence.js';
import { correctStaleCopies } from '../lib/account-address.js';
import { linkDirectoryAccount, markPlatformAccountGone } from '../lib/directory-link.js';
import { isGoogleGuest } from '../lib/google-classification.js';
import { fromGoogleAccount } from '../lib/google-user.js';

/** People in the directory per platform. Each count is of people, not of the platform's accounts. */
export interface OrganizationStats {
  google: { connected: boolean; person_count: number; suspended_count: number; admin_count: number; last_synced_at: string | null };
  microsoft: {
    connected: boolean; person_count: number; suspended_count: number; admin_count: number; last_synced_at: string | null; licenses: null;
  };
  /** People with neither a Google nor a Microsoft 365 account. */
  helios: { person_count: number; active_count: number };
}

interface SyncConfig {
  minInterval: number; // Platform minimum in seconds
  defaultInterval: number; // Default for new organizations in seconds
  maxInterval: number; // Maximum allowed in seconds
  tokenSyncInterval: number; // OAuth token sync interval in seconds (less frequent)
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
    if (settings.needs_saving) return; // logged by the read; the next save schedules it
    if (!settings.auto_sync_enabled) {
      logger.info('Automatic sync is off for organization', { organizationId });
      return;
    }
    const seconds = Math.max(this.config.minInterval, Math.min(settings.interval_seconds, this.config.maxInterval));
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
    if (await syncSettingsNeedSaving(organizationId)) return;
    await this.syncOrganizationData(organizationId).catch((error) =>
      logger.error('Scheduled Google sync failed', { organizationId, error: error?.message }),
    );
    // Login events for the Login Locations block, at most once an hour. Not
    // awaited, so it never delays the rest of the tick; it never throws.
    inBackground('Login activity pull', this.pullLoginActivity(organizationId));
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
  getSchedule(organizationId: string): { scheduled: boolean; next_sync_at: string | null } {
    const next = this.nextSyncAt.get(organizationId);
    return { scheduled: this.syncIntervals.has(organizationId), next_sync_at: next ? next.toISOString() : null };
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
   * Sync data for a specific organization. Refused before anything is read or
   * recorded while the sync settings need saving again: they say who owns each
   * profile field. Answers the accounts it left unlinked because their
   * addresses belong to more than one person, or their person has another one.
   */
  async syncOrganizationData(organizationId: string): Promise<{ not_linked: string[] }> {
    const settings = await loadSyncSettings(organizationId);
    if (settings.needs_saving) throw new SyncSettingsNeedSavingError();
    const fieldOwnership = settings.field_ownership;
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
      const ownershipTotals = { pulled: 0, drifted: 0, converged: 0 };
      const notLinked: string[] = [];

      // Clear existing synced users for this organization
      await db.query('DELETE FROM gw_synced_users WHERE organization_id = $1', [organizationId]);

      // Cache every user in gw_synced_users, and file each one into the directory
      for (const user of users) {
        const account = { ...fromGoogleAccount(user), email: user.primaryEmail };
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
          account.email,
          account.given_name || '',
          account.family_name || '',
          account.full_name || '',
          account.is_admin || account.is_delegated_admin || false,
          account.is_suspended || false,
          account.org_unit_path || '/',
          account.creation_time || null,
          account.last_login_time || null,
          JSON.stringify(user),
          // 2SV status is already fetched (getUsers uses projection:'full'); persist
          // it so the primary sync no longer resets 2FA-adoption to 0 every run.
          account.is_enrolled_2sv || false,
          account.is_enforced_2sv || false
        ]);

        // The person and their Google account (lib/directory-link.ts): matched on
        // the Google id first, email second, so a rename in Google never makes a
        // second person and a person linked to a different Google account is never
        // taken over. A person this sync (or a disconnect) deleted comes back when
        // Google lists the same account again; one an admin deleted stays deleted.
        // Suspended in Google: the platform account says so and the person's
        // Helios account follows (database trigger). No Helios account is made.
        // Account purpose set in Google (Helios.AccountPurpose) reaches Helios; an
        // absent attribute changes nothing. A Workspace guest (isGuestUser) is
        // recorded on the Google account and the person is filed from all their
        // accounts: a person whose only accounts are guest accounts is a contact.
        const link = await linkDirectoryAccount({
          organizationId,
          source: 'google_workspace',
          externalId: user.id,
          email: account.email,
          otherAddresses: [...(user.aliases ?? []), ...(user.nonEditableAliases ?? [])],
          fields: {
            first_name: account.given_name || '',
            last_name: account.family_name || '',
          },
          platformState: account.is_suspended ? 'suspended' : 'active',
          accountPurpose: purposeFromGoogle(user.customSchemas),
          isGuestAccount: isGoogleGuest(user),
        });
        if (link.restored) {
          logger.warn('Person the sync had marked deleted is listed by Google again; restored in Helios', { email: account.email, googleId: user.id });
        }
        if (link.created) {
          logger.info('Person added from Google Workspace', { email: account.email, googleId: user.id });
        }
        if (link.skipped === 'several_people' || link.skipped === 'person_has_another') notLinked.push(account.email);
        const heliosUserId: string | null = link.personId;

        // Profile fields: pull what Google owns, record what differs. Before this the
        // sync copied back only names and suspended status, so edits made in Google to
        // title, department, manager, phones or location never reached Helios.
        if (heliosUserId) {
          try {
            const r = await fieldDriftService.reconcileUser(organizationId, heliosUserId, user, fieldOwnership);
            ownershipTotals.pulled += r.pulled; ownershipTotals.drifted += r.drifted; ownershipTotals.converged += r.converged;
          } catch (e: any) {
            logger.warn('Field ownership reconcile failed for a user', { email: account.email, error: e?.message });
          }
        }
      }
      // An address Helios changed while this sync was writing.
      await correctStaleCopies(organizationId, 'google_workspace');
      const closed = await fieldDriftService.closeUnknownFields(organizationId);
      logger.info('Field ownership applied', { organizationId, ...ownershipTotals, closedUnknownFields: closed });

      // Users that no longer exist in Google (deleted in the Admin console, or
      // by another tool) used to stay Active in Helios forever, so they are
      // marked deleted: the Users list shows them under Deleted and Restore can
      // still undelete them in Google for 20 days. Absence from the list alone
      // is not enough (lib/sync-absence.ts): a person linked in the last few
      // minutes is left alone, and anyone else is marked only when Google
      // answers "not found" for their account.
      const presentIds = users.map((u) => u.id).filter(Boolean);
      const missing = await db.query(
        `SELECT pa.person_id AS id, pd.email, pa.external_id AS google_workspace_id,
                GREATEST(pd.created_at, COALESCE(pa.last_synced_at, pa.created_at)) AS linked_at
           FROM platform_accounts pa
           JOIN person_directory pd ON pd.id = pa.person_id
          WHERE pa.organization_id = $1
            AND pa.source = 'google_workspace'
            AND pa.platform_state <> 'deleted'
            AND NOT (pa.external_id = ANY($2::text[]))
            AND pd.deleted_at IS NULL`,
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
        await markPlatformAccountGone(organizationId, 'google_workspace', row.google_workspace_id, row.id, ABSENT_FROM_GOOGLE);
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

      // The licences Google reports. An optional permission: the step stores its
      // own outcome and never fails the directory sync.
      await googleLicenseSyncService.syncLicenses(organizationId);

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
        `, [organizationId, moduleId, JSON.stringify({ platform_account_count: users.length })]);
      }

      logger.info('Sync completed successfully', {
        organizationId,
        domain: workspaceDomain,
        userCount: users.length,
        markedDeleted,
        notLinked: notLinked.length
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
      return { not_linked: notLinked };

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
   * Manual sync trigger for immediate sync. `code` is set when Helios refused it
   * (the sync settings need saving again) rather than the platform.
   */
  async manualSync(organizationId: string): Promise<{ success: boolean; message: string; code?: string; stats?: any; not_linked?: string[] }> {
    try {
      const outcome = await this.syncOrganizationData(organizationId);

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
        stats: statsResult.rows[0] || null,
        not_linked: outcome.not_linked
      };
    } catch (error: any) {
      return {
        success: false,
        ...(error instanceof SyncSettingsNeedSavingError ? { code: SYNC_SETTINGS_NEED_SAVING_CODE } : {}),
        message: error.message || 'Sync failed'
      };
    }
  }

  /**
   * People counts per platform. Licences are in `platform_licenses`
   * (GET /organization/licenses), so nothing here calls Google. The names are
   * the reply's own (GET /organization/stats) and those of GET /dashboard/stats.
   */
  async getOrganizationStats(organizationId: string): Promise<OrganizationStats> {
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
  async getGoogleWorkspaceStats(organizationId: string): Promise<OrganizationStats['google']> {
    // Check if Google Workspace is connected
    const gwCredsResult = await db.query(
      `SELECT id FROM gw_credentials WHERE organization_id = $1`,
      [organizationId]
    );

    if (gwCredsResult.rows.length === 0) {
      return {
        connected: false,
        person_count: 0,
        suspended_count: 0,
        admin_count: 0,
        last_synced_at: null
      };
    }

    // Google Workspace people in the directory
    const result = await db.query(
      `SELECT COUNT(*) as total_users,
              COUNT(CASE WHEN status = 'suspended' AND deleted_at IS NULL THEN 1 END) as suspended_users
       FROM person_directory
       WHERE organization_id = $1
         AND google_workspace_id IS NOT NULL
         AND deleted_at IS NULL`,
      [organizationId]
    );

    // Helios administrators among them
    const adminResult = await db.query(
      `SELECT COUNT(*) as admin_count
       FROM person_directory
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

    const row = result.rows[0];
    const adminRow = adminResult.rows[0];

    return {
      connected: true,
      person_count: parseInt(row.total_users) || 0,
      suspended_count: parseInt(row.suspended_users) || 0,
      admin_count: parseInt(adminRow.admin_count) || 0,
      last_synced_at: syncResult.rows.length > 0 ? syncResult.rows[0].last_sync : null
    };
  }

  /**
   * Get Microsoft 365 specific stats
   */
  async getMicrosoft365Stats(organizationId: string): Promise<OrganizationStats['microsoft']> {
    try {
      // Check if Microsoft 365 is connected
      const m365CredsResult = await db.query(
        `SELECT id FROM microsoft365_credentials WHERE organization_id = $1`,
        [organizationId]
      );

      if (m365CredsResult.rows.length === 0) {
        return {
          connected: false,
          person_count: 0,
          suspended_count: 0,
          admin_count: 0,
          last_synced_at: null,
          licenses: null
        };
      }
    } catch (error: any) {
      // Table doesn't exist yet or other DB error - Microsoft 365 not set up
      logger.debug('Microsoft 365 credentials table not found or error querying', { error: error.message });
      return {
        connected: false,
        person_count: 0,
        suspended_count: 0,
        admin_count: 0,
        last_synced_at: null,
        licenses: null
      };
    }

    // Microsoft 365 people in the directory
    const result = await db.query(
      `SELECT COUNT(*) as total_users,
              COUNT(CASE WHEN is_active = false AND deleted_at IS NULL THEN 1 END) as disabled_users,
              COUNT(CASE WHEN role = 'admin' AND deleted_at IS NULL THEN 1 END) as admin_users
       FROM person_directory
       WHERE organization_id = $1
         AND microsoft_365_id IS NOT NULL
         AND deleted_at IS NULL`,
      [organizationId]
    );

    // Get last sync time
    const syncResult = await db.query(
      `SELECT MAX(microsoft_365_last_sync) as last_sync
       FROM person_directory
       WHERE organization_id = $1 AND microsoft_365_id IS NOT NULL`,
      [organizationId]
    );

    const row = result.rows[0];

    return {
      connected: true,
      person_count: parseInt(row.total_users) || 0,
      suspended_count: parseInt(row.disabled_users) || 0,
      admin_count: parseInt(row.admin_users) || 0,
      last_synced_at: syncResult.rows.length > 0 ? syncResult.rows[0].last_sync : null,
      licenses: null // TODO: Get from Microsoft Graph subscribedSkus API
    };
  }

  /**
   * Get Helios-only stats (users not in external platforms)
   */
  async getHeliosStats(organizationId: string): Promise<OrganizationStats['helios']> {
    const result = await db.query(
      `SELECT COUNT(*) as total_users,
              COUNT(CASE WHEN is_active = true THEN 1 END) as active_users
       FROM person_directory
       WHERE organization_id = $1
         AND google_workspace_id IS NULL
         AND microsoft_365_id IS NULL
         AND deleted_at IS NULL`,
      [organizationId]
    );

    const row = result.rows[0];

    return {
      person_count: parseInt(row.total_users) || 0,
      active_count: parseInt(row.active_users) || 0
    };
  }

  /**
   * Get cached users for an organization
   */
  /** One page of the cached Google users, by name, ties broken by id. */
  async getCachedUsers(organizationId: string, page: { limit: number; offset: number }): Promise<any[]> {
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
        job_title_name,
        is_admin,
        is_suspended,
        last_login_time,
        creation_time,
        last_sync_at
       FROM gw_synced_users
       WHERE organization_id = $1
       ORDER BY full_name, id
       LIMIT $2 OFFSET $3`,
      [organizationId, page.limit, page.offset]
    );

    return result.rows;
  }
}

export const syncScheduler = new SyncSchedulerService();