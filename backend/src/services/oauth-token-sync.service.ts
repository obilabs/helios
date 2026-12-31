import { google } from 'googleapis';
import { JWT } from 'google-auth-library';
import { db } from '../database/connection.js';
import { decodeServiceAccountKey } from './gw-credentials.js';
import { logger } from '../utils/logger.js';
import { computeAccessLevel, type AppAccessLevel } from '../lib/oauth-access-level.js';

interface OAuthToken {
  clientId: string;
  displayText: string;
  scopes: string[];
  nativeApp: boolean;
  userKey: string;
}

interface ConnectedApp {
  id: string;
  clientId: string;
  displayName: string | null;
  scopes: string[];
  riskLevel: AppAccessLevel;
  userCount: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

/** A `connected_apps` row as getConnectedApps() selects it. */
interface ConnectedAppRow {
  id: string;
  client_id: string;
  display_name: string | null;
  scopes: string[] | null;
  risk_level: AppAccessLevel;
  person_count: number;
  first_seen_at: Date;
  last_seen_at: Date;
}

interface UserToken {
  id: string;
  clientId: string;
  displayName: string | null;
  scopes: string[];
  nativeApp: boolean;
  lastTimeUsed: Date | null;
  syncedAt: Date;
}

interface SyncResult {
  success: boolean;
  appsFound: number;
  tokensProcessed: number;
  usersProcessed: number;
  errors: number;
  error?: string;
}

interface BulkRevokeResult {
  success: boolean;
  revokedCount: number;
  failedCount: number;
  /** The people Google did not revoke the app from, by address. */
  failedUsers: string[];
  errors: string[];
  /** Revoked at Google, but Helios's own copy could not be updated. */
  cleanupErrors: string[];
}

export class OAuthTokenSyncService {
  /**
   * Get Google Admin SDK client for tokens operations
   */
  private async getAdminClient(organizationId: string): Promise<{ admin: any; domain: string } | null> {
    try {
      const credResult = await db.query(`
        SELECT service_account_key, admin_email, domain
        FROM gw_credentials
        WHERE organization_id = $1
        LIMIT 1
      `, [organizationId]);

      if (credResult.rows.length === 0) {
        logger.warn('No active Google Workspace credentials found', { organizationId });
        return null;
      }

      const { service_account_key, admin_email, domain } = credResult.rows[0];
      const serviceAccount = decodeServiceAccountKey(service_account_key);

      const jwtClient = new JWT({
        email: serviceAccount.client_email,
        key: serviceAccount.private_key,
        scopes: [
          'https://www.googleapis.com/auth/admin.directory.user.security'
        ],
        subject: admin_email
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });
      return { admin, domain };
    } catch (error: any) {
      logger.error('Failed to create admin client for tokens', {
        organizationId,
        error: error.message
      });
      return null;
    }
  }

  /**
   * Sync OAuth tokens for a single user
   */
  async syncUserTokens(organizationId: string, userEmail: string): Promise<{ tokensFound: number; error?: string }> {
    try {
      const clientInfo = await this.getAdminClient(organizationId);
      if (!clientInfo) {
        return { tokensFound: 0, error: 'No Google Workspace credentials configured' };
      }

      const { admin } = clientInfo;
      let tokensFound = 0;

      try {
        const response = await admin.tokens.list({
          userKey: userEmail
        });

        const tokens = response.data.items || [];
        tokensFound = tokens.length;

        for (const token of tokens) {
          const scopes = token.scopes || [];
          // First sight only: the app's level is set from everyone's permissions
          // by rerateApps() at the end of the sync.
          const riskLevel = computeAccessLevel(scopes);

          // Upsert into connected_apps (one row per app)
          await db.query(`
            INSERT INTO connected_apps (
              organization_id, client_id, display_name, scopes, risk_level,
              person_count, first_seen_at, last_seen_at, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, 1, NOW(), NOW(), NOW(), NOW())
            ON CONFLICT (organization_id, client_id) DO UPDATE SET
              display_name = COALESCE(EXCLUDED.display_name, connected_apps.display_name),
              scopes = CASE
                WHEN array_length(EXCLUDED.scopes, 1) > array_length(connected_apps.scopes, 1)
                THEN EXCLUDED.scopes
                ELSE connected_apps.scopes
              END,
              last_seen_at = NOW(),
              updated_at = NOW()
          `, [
            organizationId,
            token.clientId,
            token.displayText || null,
            scopes,
            riskLevel
          ]);

          // Upsert into user_oauth_tokens (per-user association)
          await db.query(`
            INSERT INTO user_oauth_tokens (
              organization_id, user_email, client_id, display_name, scopes,
              native_app, user_key, synced_at, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
            ON CONFLICT (organization_id, user_email, client_id) DO UPDATE SET
              display_name = COALESCE(EXCLUDED.display_name, user_oauth_tokens.display_name),
              scopes = EXCLUDED.scopes,
              native_app = EXCLUDED.native_app,
              user_key = EXCLUDED.user_key,
              synced_at = NOW()
          `, [
            organizationId,
            userEmail.toLowerCase(),
            token.clientId,
            token.displayText || null,
            scopes,
            token.nativeApp || false,
            token.userKey || null
          ]);
        }

        // Remove tokens that no longer exist for this user
        if (tokens.length > 0) {
          const currentClientIds = tokens.map((t: any) => t.clientId);
          await db.query(`
            DELETE FROM user_oauth_tokens
            WHERE organization_id = $1 AND user_email = $2 AND client_id != ALL($3)
          `, [organizationId, userEmail.toLowerCase(), currentClientIds]);
        } else {
          // No tokens - remove all for this user
          await db.query(`
            DELETE FROM user_oauth_tokens
            WHERE organization_id = $1 AND user_email = $2
          `, [organizationId, userEmail.toLowerCase()]);
        }

        logger.debug('Synced tokens for user', { userEmail, tokensFound });
        return { tokensFound };

      } catch (error: any) {
        // Some users may not have any tokens or may have restricted access
        if (error.code === 404 || error.message?.includes('Resource not found')) {
          return { tokensFound: 0 };
        }
        throw error;
      }

    } catch (error: any) {
      logger.error('Failed to sync tokens for user', {
        organizationId,
        userEmail,
        error: error.message
      });
      return { tokensFound: 0, error: error.message };
    }
  }

  /** Whether the organization has Google Workspace credentials saved. */
  async isGoogleConnected(organizationId: string): Promise<boolean> {
    const result = await db.query(
      'SELECT 1 FROM gw_credentials WHERE organization_id = $1 LIMIT 1',
      [organizationId]
    );
    return result.rows.length > 0;
  }

  /**
   * Bulk sync OAuth tokens for all users in the organization
   */
  async syncAllTokens(
    organizationId: string,
    options?: { batchSize?: number; delayBetweenBatches?: number }
  ): Promise<SyncResult> {
    const batchSize = options?.batchSize || 50;
    const delayBetweenBatches = options?.delayBetweenBatches || 1000;

    let appsFound = 0;
    let tokensProcessed = 0;
    let usersProcessed = 0;
    let errors = 0;

    try {
      logger.info('Starting bulk OAuth token sync', { organizationId });

      // Get all synced users from Google Workspace
      const usersResult = await db.query(`
        SELECT email FROM gw_synced_users
        WHERE organization_id = $1 AND is_suspended = false
        ORDER BY email
      `, [organizationId]);

      const users = usersResult.rows;
      const totalUsers = users.length;

      logger.info('Found users to sync tokens for', { organizationId, totalUsers });

      // Process in batches
      for (let i = 0; i < users.length; i += batchSize) {
        const batch = users.slice(i, i + batchSize);

        const results = await Promise.all(
          batch.map((user: any) => this.syncUserTokens(organizationId, user.email))
        );

        for (const result of results) {
          usersProcessed++;
          if (result.error) {
            errors++;
          } else {
            tokensProcessed += result.tokensFound;
          }
        }

        // Delay between batches to respect rate limits
        if (i + batchSize < users.length) {
          await new Promise(resolve => setTimeout(resolve, delayBetweenBatches));
        }
      }

      // Rate every app from all the permissions people currently grant it.
      // A failure here keeps the previous levels and does not fail the sync.
      try {
        await this.rerateApps(organizationId);
      } catch (error: any) {
        errors++;
        logger.error('Failed to rate connected apps', { organizationId, error: error.message });
      }

      // Get unique apps count
      const appsResult = await db.query(`
        SELECT COUNT(*) as count FROM connected_apps WHERE organization_id = $1
      `, [organizationId]);
      appsFound = parseInt(appsResult.rows[0].count, 10);

      logger.info('Bulk OAuth token sync completed', {
        organizationId,
        appsFound,
        tokensProcessed,
        usersProcessed,
        errors
      });

      return {
        success: true,
        appsFound,
        tokensProcessed,
        usersProcessed,
        errors
      };

    } catch (error: any) {
      logger.error('Bulk OAuth token sync failed', {
        organizationId,
        error: error.message
      });

      return {
        success: false,
        appsFound,
        tokensProcessed,
        usersProcessed,
        errors,
        error: error.message
      };
    }
  }

  /**
   * Set each app's access level, and its listed permissions, from the union of
   * the permissions every person currently grants it, so the level and the list
   * shown beside it always agree. An app nobody holds keeps its stored list.
   * Returns how many apps changed.
   */
  async rerateApps(organizationId: string): Promise<number> {
    const result = await db.query(`
      SELECT a.client_id, a.risk_level, a.scopes AS stored_scopes,
             (SELECT array_agg(DISTINCT s ORDER BY s)
                FROM user_oauth_tokens t, unnest(t.scopes) AS s
               WHERE t.organization_id = a.organization_id
                 AND t.client_id = a.client_id) AS granted_scopes
        FROM connected_apps a
       WHERE a.organization_id = $1
    `, [organizationId]);

    let changed = 0;
    for (const row of result.rows) {
      const stored: string[] = row.stored_scopes || [];
      const granted: string[] | null = row.granted_scopes;
      const scopes = granted ?? stored;
      const level = computeAccessLevel(scopes);
      const sameList = [...stored].sort().join('\n') === [...scopes].sort().join('\n');
      if (level !== row.risk_level || !sameList) {
        await db.query(`
          UPDATE connected_apps SET risk_level = $3, scopes = $4, updated_at = NOW()
          WHERE organization_id = $1 AND client_id = $2
        `, [organizationId, row.client_id, level, scopes]);
        changed++;
      }
    }
    if (changed > 0) {
      logger.info('OAuth app access levels updated', { organizationId, changed });
    }
    return changed;
  }

  /**
   * Get the connected apps for the organization
   */
  async getConnectedApps(
    organizationId: string,
    options?: {
      search?: string;
      riskLevel?: string;
      sortBy?: 'userCount' | 'lastSeen' | 'name';
      sortOrder?: 'asc' | 'desc';
      limit?: number;
      offset?: number;
    }
  ): Promise<{ apps: ConnectedApp[]; total: number; totalGrants: number }> {
    const {
      search,
      riskLevel,
      sortBy = 'userCount',
      sortOrder = 'desc',
      limit = 50,
      offset = 0
    } = options || {};

    let whereClause = 'WHERE organization_id = $1';
    const params: any[] = [organizationId];
    let paramIndex = 2;

    if (search) {
      whereClause += ` AND display_name ILIKE $${paramIndex}`;
      params.push(`%${search}%`);
      paramIndex++;
    }

    if (riskLevel) {
      whereClause += ` AND risk_level = $${paramIndex}`;
      params.push(riskLevel);
      paramIndex++;
    }

    // Map sortBy to column names
    const sortColumn = {
      userCount: 'person_count',
      lastSeen: 'last_seen_at',
      name: 'display_name'
    }[sortBy] || 'person_count';

    const order = sortOrder === 'asc' ? 'ASC' : 'DESC';

    // Get apps with pagination
    const appsResult = await db.query(`
      SELECT
        id, client_id, display_name, scopes, risk_level,
        person_count, first_seen_at, last_seen_at
      FROM connected_apps
      ${whereClause}
      ORDER BY ${sortColumn} ${order} NULLS LAST, id
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `, [...params, limit, offset]);

    // Get total count
    const countResult = await db.query(`
      SELECT COUNT(*) as total FROM connected_apps ${whereClause}
    `, params);

    // Get total grants (sum of person_count across all apps)
    const grantsResult = await db.query(`
      SELECT COALESCE(SUM(person_count), 0) as total_grants
      FROM connected_apps
      WHERE organization_id = $1
    `, [organizationId]);

    const apps: ConnectedApp[] = appsResult.rows.map((row: ConnectedAppRow) => ({
      id: row.id,
      clientId: row.client_id,
      displayName: row.display_name,
      scopes: row.scopes || [],
      riskLevel: row.risk_level,
      userCount: row.person_count,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at
    }));

    return {
      apps,
      total: parseInt(countResult.rows[0].total, 10),
      totalGrants: parseInt(grantsResult.rows[0].total_grants, 10)
    };
  }

  /**
   * Get users who have granted access to a specific app
   */
  async getAppUsers(
    organizationId: string,
    clientId: string,
    page: { limit: number; offset: number }
  ): Promise<Array<{ email: string; scopes: string[]; synced_at: Date }>> {
    const result = await db.query(`
      SELECT user_email, scopes, synced_at
      FROM user_oauth_tokens
      WHERE organization_id = $1 AND client_id = $2
      ORDER BY user_email, id
      LIMIT $3 OFFSET $4
    `, [organizationId, clientId, page.limit, page.offset]);

    return result.rows.map((row: any) => ({
      email: row.user_email,
      scopes: row.scopes || [],
      synced_at: row.synced_at
    }));
  }

  /**
   * Get OAuth tokens for a specific user
   */
  async getUserTokens(
    organizationId: string,
    userEmail: string,
    page?: { limit: number; offset: number }
  ): Promise<UserToken[]> {
    // Without a page: every token (the security overview).
    const result = await db.query(`
      SELECT
        id, client_id, display_name, scopes, native_app,
        last_time_used, synced_at
      FROM user_oauth_tokens
      WHERE organization_id = $1 AND user_email = $2
      ORDER BY display_name, id
      ${page ? 'LIMIT $3 OFFSET $4' : ''}
    `, page
      ? [organizationId, userEmail.toLowerCase(), page.limit, page.offset]
      : [organizationId, userEmail.toLowerCase()]);

    return result.rows.map((row: any) => ({
      id: row.id,
      clientId: row.client_id,
      displayName: row.display_name,
      scopes: row.scopes || [],
      nativeApp: row.native_app,
      lastTimeUsed: row.last_time_used,
      syncedAt: row.synced_at
    }));
  }

  /**
   * Revoke a specific OAuth token for a user
   */
  async revokeToken(
    organizationId: string,
    userEmail: string,
    clientId: string
  ): Promise<{ success: boolean; error?: string; cleanupError?: string }> {
    try {
      const clientInfo = await this.getAdminClient(organizationId);
      if (!clientInfo) {
        return { success: false, error: 'No Google Workspace credentials configured' };
      }

      const { admin } = clientInfo;

      // Revoke the token via Google Admin API
      await admin.tokens.delete({
        userKey: userEmail,
        clientId: clientId
      });
    } catch (error: any) {
      logger.error('Failed to revoke OAuth token', {
        organizationId,
        userEmail,
        clientId,
        error: error.message
      });

      return { success: false, error: error.message };
    }

    // The grant is gone at Google from here on. A failure to update Helios's
    // own copy is reported separately; the next token sync drops the grant
    // from the copy.
    try {
      // Remove from our database
      await db.query(`
        DELETE FROM user_oauth_tokens
        WHERE organization_id = $1 AND user_email = $2 AND client_id = $3
      `, [organizationId, userEmail.toLowerCase(), clientId]);

      // Update the app's person count (the trigger does this too)
      await db.query(`
        UPDATE connected_apps
        SET person_count = (
          SELECT COUNT(DISTINCT user_email)
          FROM user_oauth_tokens
          WHERE organization_id = $1 AND client_id = $2
        )
        WHERE organization_id = $1 AND client_id = $2
      `, [organizationId, clientId]);

      logger.info('Revoked OAuth token', { organizationId, userEmail, clientId });

      return { success: true };

    } catch (error: any) {
      logger.error('Revoked OAuth token at Google but could not update the local copy', {
        organizationId,
        userEmail,
        clientId,
        error: error.message
      });

      return { success: true, cleanupError: error.message };
    }
  }

  /**
   * Revoke an OAuth app from all users in the organization
   */
  async revokeAppFromAll(
    organizationId: string,
    clientId: string
  ): Promise<BulkRevokeResult> {
    const errors: string[] = [];
    const failedUsers: string[] = [];
    const cleanupErrors: string[] = [];
    let revokedCount = 0;
    let failedCount = 0;

    try {
      // Get all users who have this app
      const usersResult = await db.query(`
        SELECT user_email FROM user_oauth_tokens
        WHERE organization_id = $1 AND client_id = $2
      `, [organizationId, clientId]);

      const users = usersResult.rows;

      for (const user of users) {
        const result = await this.revokeToken(organizationId, user.user_email, clientId);
        if (result.success) {
          revokedCount++;
          if (result.cleanupError) cleanupErrors.push(`${user.user_email}: ${result.cleanupError}`);
        } else {
          failedCount++;
          failedUsers.push(user.user_email);
          errors.push(`${user.user_email}: ${result.error}`);
        }
      }

      // If all tokens were revoked, remove the app entry
      if (failedCount === 0) {
        try {
          await db.query(`
            DELETE FROM connected_apps
            WHERE organization_id = $1 AND client_id = $2
          `, [organizationId, clientId]);
        } catch (error: any) {
          cleanupErrors.push(`app record: ${error.message}`);
        }
      }

      logger.info('Bulk revoked OAuth app', {
        organizationId,
        clientId,
        revokedCount,
        failedCount
      });

      return {
        success: failedCount === 0,
        revokedCount,
        failedCount,
        failedUsers,
        errors,
        cleanupErrors
      };

    } catch (error: any) {
      logger.error('Failed to bulk revoke OAuth app', {
        organizationId,
        clientId,
        error: error.message
      });

      return {
        success: false,
        revokedCount,
        failedCount,
        failedUsers,
        errors: [error.message],
        cleanupErrors
      };
    }
  }

  /**
   * Get 2FA status summary for the organization (Google Workspace only - legacy)
   */
  async get2FAStatus(organizationId: string): Promise<{
    summary: { total: number; enrolled: number; not_enrolled: number; percentage: number };
    users: Array<{
      email: string;
      first_name: string | null;
      last_name: string | null;
      is_enrolled_2sv: boolean;
      last_sign_in_at: Date | null;
    }>;
  }> {
    // Get summary from view
    const summaryResult = await db.query(`
      SELECT
        total_users,
        enrolled_users,
        not_enrolled_users,
        enrollment_percentage
      FROM security_2fa_summary
      WHERE organization_id = $1
    `, [organizationId]);

    // Get individual user status
    const usersResult = await db.query(`
      SELECT
        email,
        given_name as first_name,
        family_name as last_name,
        is_enrolled_2sv,
        last_login_time
      FROM gw_synced_users
      WHERE organization_id = $1 AND is_suspended = false
      ORDER BY email
    `, [organizationId]);

    const summary = summaryResult.rows[0] || {
      total_users: 0,
      enrolled_users: 0,
      not_enrolled_users: 0,
      enrollment_percentage: 0
    };

    return {
      summary: {
        total: parseInt(summary.total_users, 10) || 0,
        enrolled: parseInt(summary.enrolled_users, 10) || 0,
        not_enrolled: parseInt(summary.not_enrolled_users, 10) || 0,
        percentage: parseFloat(summary.enrollment_percentage) || 0
      },
      users: usersResult.rows.map((row: any) => ({
        email: row.email,
        first_name: row.first_name,
        last_name: row.last_name,
        is_enrolled_2sv: row.is_enrolled_2sv,
        last_sign_in_at: row.last_login_time
      }))
    };
  }

  /**
   * Unified 2FA status across all identity sources
   * Aggregates 2FA status from Helios, Google Workspace, and M365
   */
  async getUnified2FAStatus(
    organizationId: string,
    options?: {
      source?: 'helios' | 'google' | 'm365' | 'all';
      email?: string;
      filter?: 'all' | 'enrolled' | 'not-enrolled';
    }
  ): Promise<{
    summary: {
      total: number;
      enrolled: number;
      notEnrolled: number;
      percentage: number;
      bySource: {
        helios: { total: number; enrolled: number };
        google: { total: number; enrolled: number };
        m365: { total: number; enrolled: number };
      };
    };
    users: Array<{
      email: string;
      firstName: string | null;
      lastName: string | null;
      source: 'helios' | 'google' | 'm365';
      isEnrolled: boolean;
      isEnforced?: boolean;
      updatedAt?: Date | null;
    }>;
  }> {
    const { source = 'all', email, filter = 'all' } = options || {};
    const users: Array<{
      email: string;
      firstName: string | null;
      lastName: string | null;
      source: 'helios' | 'google' | 'm365';
      isEnrolled: boolean;
      isEnforced?: boolean;
      updatedAt?: Date | null;
    }> = [];

    let heliosTotal = 0, heliosEnrolled = 0;
    let googleTotal = 0, googleEnrolled = 0;
    let m365Total = 0, m365Enrolled = 0;

    // One identity per person, keyed by lower(email). The bySource counters
    // above stay per-source (that breakdown is legitimate), but the headline
    // total/enrolled and the users[] list must be DEDUPED — a person linked to
    // both Google and M365 is ONE user with platform flags, not two/three rows.
    // A person counts as enrolled if 2FA is on in ANY of their linked sources.
    type Identity = {
      email: string; firstName: string | null; lastName: string | null;
      source: 'helios' | 'google' | 'm365'; isEnrolled: boolean;
      isEnforced?: boolean; updatedAt?: Date | null;
    };
    const identityMap = new Map<string, Identity>();
    const mergeIdentity = (row: Identity) => {
      const key = (row.email || '').toLowerCase();
      const existing = identityMap.get(key);
      if (!existing) {
        identityMap.set(key, { ...row });
        return;
      }
      // First-seen source (helios processed first) stays the primary source.
      existing.firstName = existing.firstName || row.firstName;
      existing.lastName = existing.lastName || row.lastName;
      if (row.isEnrolled) existing.isEnrolled = true;
      if (row.isEnforced) existing.isEnforced = true;
      if (row.updatedAt) existing.updatedAt = row.updatedAt;
    };

    // Helios 2FA (people with a Helios account): recorded on the account (two_factor_enabled);
    // two_factor.enabled is never set by it.
    if (source === 'all' || source === 'helios') {
      let heliosQuery = `
        SELECT
          ou.email,
          ou.first_name,
          ou.last_name,
          COALESCE(ou.two_factor_enabled, false) as is_enrolled,
          tf.updated_at
        FROM person_directory ou
        LEFT JOIN two_factor tf ON tf.account_id = ou.account_id
        WHERE ou.organization_id = $1 AND ou.is_active = true AND ou.account_id IS NOT NULL
      `;
      const heliosParams: any[] = [organizationId];

      if (email) {
        heliosQuery += ` AND lower(ou.email) = $2`;
        heliosParams.push(email.toLowerCase());
      }

      heliosQuery += ` ORDER BY ou.email`;

      const heliosResult = await db.query(heliosQuery, heliosParams);

      for (const row of heliosResult.rows) {
        heliosTotal++;
        const isEnrolled = row.is_enrolled === true;
        if (isEnrolled) heliosEnrolled++;

        // Merge into the identity map (dedup + filter happen after all sources).
        mergeIdentity({
          email: row.email,
          firstName: row.first_name,
          lastName: row.last_name,
          source: 'helios',
          isEnrolled,
          updatedAt: row.updated_at
        });
      }
    }

    // Google Workspace 2FA (gw_synced_users)
    if (source === 'all' || source === 'google') {
      let googleQuery = `
        SELECT
          email,
          given_name as first_name,
          family_name as last_name,
          is_enrolled_2sv,
          is_enforced_2sv,
          last_login_time
        FROM gw_synced_users
        WHERE organization_id = $1 AND is_suspended = false
      `;
      const googleParams: any[] = [organizationId];

      if (email) {
        googleQuery += ` AND email = $2`;
        googleParams.push(email.toLowerCase());
      }

      googleQuery += ` ORDER BY email`;

      const googleResult = await db.query(googleQuery, googleParams);

      for (const row of googleResult.rows) {
        googleTotal++;
        const isEnrolled = row.is_enrolled_2sv === true;
        if (isEnrolled) googleEnrolled++;

        // Merge into the identity map (dedup + filter happen after all sources).
        mergeIdentity({
          email: row.email,
          firstName: row.first_name,
          lastName: row.last_name,
          source: 'google',
          isEnrolled,
          isEnforced: row.is_enforced_2sv,
          updatedAt: row.last_login_time
        });
      }
    }

    // M365 2FA (placeholder - not yet implemented)
    if (source === 'all' || source === 'm365') {
      // TODO: Implement M365 2FA status when Microsoft Graph integration is ready
      // For now, return empty for M365
      m365Total = 0;
      m365Enrolled = 0;
    }

    // Headline totals are DEDUPED by identity (one person = one row), so the
    // denominator equals the count of unique people, not the sum of per-source
    // buckets (which double-counts anyone linked to more than one platform).
    const identities = [...identityMap.values()];
    const total = identities.length;
    const enrolled = identities.filter(i => i.isEnrolled).length;
    const notEnrolled = total - enrolled;
    const percentage = total > 0 ? Math.round((enrolled / total) * 100) : 0;

    // users[] is the deduped identity list, honoring the enrolled/not-enrolled filter.
    for (const identity of identities) {
      if (filter === 'enrolled' && !identity.isEnrolled) continue;
      if (filter === 'not-enrolled' && identity.isEnrolled) continue;
      users.push(identity);
    }

    return {
      summary: {
        total,
        enrolled,
        notEnrolled,
        percentage,
        bySource: {
          helios: { total: heliosTotal, enrolled: heliosEnrolled },
          google: { total: googleTotal, enrolled: googleEnrolled },
          m365: { total: m365Total, enrolled: m365Enrolled }
        }
      },
      users
    };
  }

  /**
   * Get unified 2FA status for a single user across all identity sources
   */
  async getUserUnified2FAStatus(
    organizationId: string,
    userEmail: string
  ): Promise<{
    email: string;
    sources: Array<{
      source: 'helios' | 'google' | 'm365';
      is_enrolled: boolean;
      is_enforced?: boolean;
      updated_at?: Date | null;
    }>;
    any_enrolled: boolean;
    all_enrolled: boolean;
  } | null> {
    const sources: Array<{
      source: 'helios' | 'google' | 'm365';
      is_enrolled: boolean;
      is_enforced?: boolean;
      updated_at?: Date | null;
    }> = [];

    // Check Helios 2FA
    const heliosResult = await db.query(`
      SELECT
        COALESCE(ou.two_factor_enabled, false) as is_enrolled,
        tf.updated_at
      FROM person_directory ou
      LEFT JOIN two_factor tf ON tf.account_id = ou.account_id
      WHERE ou.organization_id = $1 AND lower(ou.email) = $2 AND ou.is_active = true
        AND ou.account_id IS NOT NULL
    `, [organizationId, userEmail.toLowerCase()]);

    if (heliosResult.rows.length > 0) {
      sources.push({
        source: 'helios',
        is_enrolled: heliosResult.rows[0].is_enrolled === true,
        updated_at: heliosResult.rows[0].updated_at
      });
    }

    // Check Google Workspace 2FA
    const googleResult = await db.query(`
      SELECT is_enrolled_2sv, is_enforced_2sv, last_login_time
      FROM gw_synced_users
      WHERE organization_id = $1 AND email = $2
    `, [organizationId, userEmail.toLowerCase()]);

    if (googleResult.rows.length > 0) {
      sources.push({
        source: 'google',
        is_enrolled: googleResult.rows[0].is_enrolled_2sv === true,
        is_enforced: googleResult.rows[0].is_enforced_2sv,
        updated_at: googleResult.rows[0].last_login_time
      });
    }

    // M365 2FA - placeholder
    // TODO: Add when Microsoft Graph integration is ready

    if (sources.length === 0) {
      return null;
    }

    const enrolledSources = sources.filter(s => s.is_enrolled);

    return {
      email: userEmail,
      sources,
      any_enrolled: enrolledSources.length > 0,
      all_enrolled: enrolledSources.length === sources.length
    };
  }

  /**
   * Get 2FA status for a single user
   */
  async getUserSecurity(organizationId: string, userEmail: string): Promise<{
    two_factor: { is_enrolled: boolean; is_enforced: boolean };
    tokens: UserToken[];
  } | null> {
    const userResult = await db.query(`
      SELECT is_enrolled_2sv, is_enforced_2sv
      FROM gw_synced_users
      WHERE organization_id = $1 AND email = $2
    `, [organizationId, userEmail.toLowerCase()]);

    if (userResult.rows.length === 0) {
      return null;
    }

    const tokens = await this.getUserTokens(organizationId, userEmail);

    return {
      two_factor: {
        is_enrolled: userResult.rows[0].is_enrolled_2sv,
        is_enforced: userResult.rows[0].is_enforced_2sv
      },
      tokens
    };
  }

  /**
   * Get passkeys for a specific user
   * Returns passkey count and device list for the security overview
   */
  async getUserPasskeys(organizationId: string, userEmail: string): Promise<{
    count: number;
    devices: Array<{
      id: string;
      name: string | null;
      created_at: Date;
    }>;
  } | null> {
    try {
      // First find the user by email
      const userResult = await db.query(`
        SELECT account_id AS id FROM person_directory
        WHERE organization_id = $1 AND lower(email) = $2 AND is_active = true
          AND account_id IS NOT NULL
      `, [organizationId, userEmail.toLowerCase()]);

      if (userResult.rows.length === 0) {
        return null;
      }

      const userId = userResult.rows[0].id;

      // Get passkeys for this user
      const passkeysResult = await db.query(`
        SELECT id, name, created_at
        FROM passkeys
        WHERE account_id = $1
        ORDER BY created_at DESC
      `, [userId]);

      return {
        count: passkeysResult.rows.length,
        devices: passkeysResult.rows.map((row: any) => ({
          id: row.id,
          name: row.name,
          created_at: row.created_at
        }))
      };
    } catch (error) {
      // Table might not exist yet, return empty
      logger.warn('Failed to fetch passkeys, table may not exist yet', { error });
      return {
        count: 0,
        devices: []
      };
    }
  }
}

// Export singleton instance
export const oauthTokenSyncService = new OAuthTokenSyncService();
