import { google } from 'googleapis';
import { JWT } from 'google-auth-library';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { googleLicenseSyncService } from './google-license-sync.service.js';
import { telemetryService } from './telemetry.service.js';
import { correctStaleCopies } from '../lib/account-address.js';
import { forgetRequestAccess } from '../lib/session-gate.js';
import {
  fromGoogleAccount, fromGoogleGroup, fromGoogleOrgUnit, fromGoogleUser, type GoogleAccount, type GoogleGroup, type GoogleOrgUnit, type GoogleUserLists,
} from '../lib/google-user.js';

/** An account as the full listing sends it: Google always gives the id and the address. */
type ListedAccount = GoogleAccount & GoogleUserLists & { id: string; primaryEmail: string };

/** What POST /modules/google-workspace/sync replies with. */
export interface GoogleSyncResult {
  success: boolean;
  platform_accounts_created: number;
  platform_accounts_updated: number;
  platform_accounts_removed: number;
  groups_created: number;
  groups_updated: number;
  org_units_created: number;
  platform_account_count: number;
  group_count: number;
  error?: string;
  details?: { sync_duration_ms: number; domain: string };
}

export class GoogleWorkspaceSyncService {
  /**
   * Perform full synchronization of Google Workspace data
   */
  async performFullSync(
    organizationId: string,
    domain: string,
    adminEmail: string,
    serviceAccount: any
  ): Promise<GoogleSyncResult> {
    const startTime = Date.now();
    logger.info('Starting Google Workspace sync', { organizationId, domain });

    try {
      // Create JWT client with domain-wide delegation
      const jwtClient = new JWT({
        email: serviceAccount.client_email,
        key: serviceAccount.private_key,
        scopes: [
          'https://www.googleapis.com/auth/admin.directory.user',
          'https://www.googleapis.com/auth/admin.directory.group',
          'https://www.googleapis.com/auth/admin.directory.orgunit'
        ],
        subject: adminEmail
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      // Start transaction
      const { userResult, groupResult, orgUnitResult } = await db.inTransaction(async () => {
        // Sync users
        const userResult = await this.syncUsers(admin, organizationId, domain);

        // Carry Google's suspended state onto the platform accounts
        await this.syncStatusesToOrganizationUsers(organizationId);

        // Sync groups
        const groupResult = await this.syncGroups(admin, organizationId, domain);

        // Sync organizational units
        const orgUnitResult = await this.syncOrgUnits(admin, organizationId, domain);

        return { userResult, groupResult, orgUnitResult };
      });

      // The licences Google reports: stores its own outcome, never fails the sync.
      await googleLicenseSyncService.syncLicenses(organizationId);

      const duration = Date.now() - startTime;
      logger.info('Google Workspace sync completed', {
        organizationId,
        domain,
        duration,
        usersCreated: userResult.created,
        usersUpdated: userResult.updated,
        groupsCreated: groupResult.created,
        groupsUpdated: groupResult.updated
      });

      // Track sync command for telemetry
      telemetryService.trackCommand('sync_google_workspace');

      return {
        success: true,
        platform_accounts_created: userResult.created,
        platform_accounts_updated: userResult.updated,
        platform_accounts_removed: userResult.removed,
        groups_created: groupResult.created,
        groups_updated: groupResult.updated,
        org_units_created: orgUnitResult.created,
        platform_account_count: userResult.total,
        group_count: groupResult.total,
        details: {
          sync_duration_ms: duration,
          domain
        }
      };

    } catch (error: any) {
      logger.error('Google Workspace sync failed', {
        organizationId,
        domain,
        error: error.message,
        stack: error.stack
      });

      return {
        success: false,
        platform_accounts_created: 0,
        platform_accounts_updated: 0,
        platform_accounts_removed: 0,
        groups_created: 0,
        groups_updated: 0,
        org_units_created: 0,
        platform_account_count: 0,
        group_count: 0,
        error: error.message || 'Sync failed'
      };
    }
  }

  /**
   * Sync users from Google Workspace
   */
  private async syncUsers(
    admin: any,
    organizationId: string,
    domain: string
  ): Promise<{ created: number; updated: number; removed: number; total: number }> {
    let created = 0;
    let updated = 0;
    let removed = 0;
    let total = 0;

    try {
      // Get existing synced users
      const existingUsersResult = await db.query(
        'SELECT google_id, email FROM gw_synced_users WHERE organization_id = $1',
        [organizationId]
      );

      const existingUsers = new Map(
        existingUsersResult.rows.map((row: any) => [row.google_id, row.email])
      );

      // Fetch all users from Google Workspace: the whole account, every domain.
      // Listing one domain left out people on the others, and the clean-up
      // below then deleted them.
      let pageToken: string | undefined;
      const processedIds = new Set<string>();

      do {
        const response = await admin.users.list({
          customer: 'my_customer',
          maxResults: 500,
          orderBy: 'email',
          pageToken: pageToken,
          projection: 'full'
        });

        const users = response.data.users || [];
        total += users.length;

        for (const user of users as ListedAccount[]) {
          processedIds.add(user.id);
          const account = { ...fromGoogleAccount(user), email: user.primaryEmail };
          const profile = fromGoogleUser(user);

          // Check if user exists
          if (existingUsers.has(user.id)) {
            // Update existing user
            await db.query(`
              UPDATE gw_synced_users SET
                email = $3,
                given_name = $4,
                family_name = $5,
                full_name = $6,
                is_admin = $7,
                is_suspended = $8,
                org_unit_path = $9,
                department = $10,
                job_title_name = $11,
                last_login_time = $12,
                creation_time = $13,
                raw_data = $14,
                is_enrolled_2sv = $15,
                is_enforced_2sv = $16,
                last_sync_at = NOW(),
                updated_at = NOW()
              WHERE organization_id = $1 AND google_id = $2
            `, [
              organizationId,
              user.id,
              account.email.toLowerCase(),
              account.given_name || null,
              account.family_name || null,
              account.full_name || null,
              account.is_admin || false,
              account.is_suspended || false,
              account.org_unit_path || null,
              profile.department || null,
              profile.job_title_name || null,
              account.last_login_time ? new Date(account.last_login_time) : null,
              account.creation_time ? new Date(account.creation_time) : null,
              JSON.stringify(user),
              account.is_enrolled_2sv || false,
              account.is_enforced_2sv || false
            ]);
            updated++;
          } else {
            // Create new user
            await db.query(`
              INSERT INTO gw_synced_users (
                organization_id, google_id, email, given_name, family_name,
                full_name, is_admin, is_suspended, org_unit_path, department,
                job_title_name, last_login_time, creation_time, raw_data,
                is_enrolled_2sv, is_enforced_2sv,
                last_sync_at, created_at, updated_at
              ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                $15, $16, NOW(), NOW(), NOW()
              )
            `, [
              organizationId,
              user.id,
              account.email.toLowerCase(),
              account.given_name || null,
              account.family_name || null,
              account.full_name || null,
              account.is_admin || false,
              account.is_suspended || false,
              account.org_unit_path || null,
              profile.department || null,
              profile.job_title_name || null,
              account.last_login_time ? new Date(account.last_login_time) : null,
              account.creation_time ? new Date(account.creation_time) : null,
              JSON.stringify(user),
              account.is_enrolled_2sv || false,
              account.is_enforced_2sv || false
            ]);
            created++;
          }
        }

        pageToken = response.data.nextPageToken;
      } while (pageToken);

      // A list that still shows an address Helios changed a short while ago.
      await correctStaleCopies(organizationId, 'google_workspace');

      // Remove users that no longer exist in Google Workspace
      for (const [googleId] of existingUsers) {
        if (!processedIds.has(googleId as string)) {
          await db.query(
            'DELETE FROM gw_synced_users WHERE organization_id = $1 AND google_id = $2',
            [organizationId, googleId]
          );
          removed++;
        }
      }

      logger.info('User sync completed', {
        organizationId,
        created,
        updated,
        removed,
        total
      });

      return { created, updated, removed, total };

    } catch (error: any) {
      logger.error('Failed to sync users', {
        organizationId,
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Sync groups from Google Workspace
   */
  private async syncGroups(
    admin: any,
    organizationId: string,
    domain: string
  ): Promise<{ created: number; updated: number; total: number }> {
    let created = 0;
    let updated = 0;
    let total = 0;

    try {
      // Get existing groups
      const existingGroupsResult = await db.query(
        'SELECT google_id FROM gw_groups WHERE organization_id = $1',
        [organizationId]
      );

      const existingGroups = new Set(
        existingGroupsResult.rows.map((row: any) => row.google_id)
      );

      // Fetch all groups
      let pageToken: string | undefined;

      do {
        const response = await admin.groups.list({
          domain: domain,
          maxResults: 200,
          pageToken: pageToken
        });

        const groups = response.data.groups || [];
        total += groups.length;

        for (const group of groups as Array<GoogleGroup & { id: string; email: string }>) {
          // Google's own count of direct members, on the group itself. Unknown
          // (null) when Google leaves it out, never a made-up 0.
          const parsedCount = Number.parseInt(String(fromGoogleGroup(group).member_count ?? ''), 10);
          const memberCount: number | null = Number.isNaN(parsedCount) ? null : parsedCount;

          if (existingGroups.has(group.id)) {
            // Update existing group
            await db.query(`
              UPDATE gw_groups SET
                email = $3,
                name = $4,
                description = $5,
                member_count = $6,
                raw_data = $7,
                last_sync_at = NOW(),
                updated_at = NOW()
              WHERE organization_id = $1 AND google_id = $2
            `, [
              organizationId,
              group.id,
              group.email.toLowerCase(),
              group.name || null,
              group.description || null,
              memberCount,
              JSON.stringify(group)
            ]);
            updated++;
          } else {
            // Create new group
            await db.query(`
              INSERT INTO gw_groups (
                organization_id, google_id, email, name, description,
                member_count, raw_data, last_sync_at, created_at, updated_at
              ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, NOW(), NOW(), NOW()
              )
            `, [
              organizationId,
              group.id,
              group.email.toLowerCase(),
              group.name || null,
              group.description || null,
              memberCount,
              JSON.stringify(group)
            ]);
            created++;
          }
        }

        pageToken = response.data.nextPageToken;
      } while (pageToken);

      logger.info('Group sync completed', {
        organizationId,
        created,
        updated,
        total
      });

      return { created, updated, total };

    } catch (error: any) {
      logger.error('Failed to sync groups', {
        organizationId,
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Sync organizational units from Google Workspace
   */
  private async syncOrgUnits(
    admin: any,
    organizationId: string,
    domain: string
  ): Promise<{ created: number; updated: number; total: number }> {
    let created = 0;
    let updated = 0;
    let total = 0;

    try {
      // Get existing org units
      const existingOrgUnitsResult = await db.query(
        'SELECT google_id FROM gw_org_units WHERE organization_id = $1',
        [organizationId]
      );

      const existingOrgUnits = new Set(
        existingOrgUnitsResult.rows.map((row: any) => row.google_id)
      );

      // Fetch all organizational units
      const response = await admin.orgunits.list({
        customerId: 'my_customer',
        type: 'all'
      });

      const orgUnits = response.data.organizationUnits || [];
      total = orgUnits.length;

      for (const orgUnit of orgUnits as GoogleOrgUnit[]) {
        const unit = fromGoogleOrgUnit(orgUnit);
        if (existingOrgUnits.has(unit.id)) {
          // Update existing org unit
          await db.query(`
            UPDATE gw_org_units SET
              name = $3,
              path = $4,
              parent_id = $5,
              description = $6,
              raw_data = $7,
              last_sync_at = NOW(),
              updated_at = NOW()
            WHERE organization_id = $1 AND google_id = $2
          `, [
            organizationId,
            unit.id,
            unit.name,
            unit.path,
            unit.parent_id || null,
            unit.description || null,
            JSON.stringify(orgUnit)
          ]);
          updated++;
        } else {
          // Create new org unit
          await db.query(`
            INSERT INTO gw_org_units (
              organization_id, google_id, name, path, parent_id,
              description, raw_data, last_sync_at, created_at, updated_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, NOW(), NOW(), NOW()
            )
          `, [
            organizationId,
            unit.id,
            unit.name,
            unit.path,
            unit.parent_id || null,
            unit.description || null,
            JSON.stringify(orgUnit)
          ]);
          created++;
        }
      }

      logger.info('Organizational unit sync completed', {
        organizationId,
        created,
        updated,
        total
      });

      return { created, updated, total };

    } catch (error: any) {
      logger.error('Failed to sync organizational units', {
        organizationId,
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Carries Google's suspended / active state onto each person's Google
   * platform account. The database (platform_accounts_follow) suspends or
   * reinstates the person's Helios account and ends their sessions; here the
   * cached request answer is dropped so the change applies at once.
   */
  private async syncStatusesToOrganizationUsers(organizationId: string): Promise<{ updated: number }> {
    try {
      const changed = await db.query(`
        UPDATE platform_accounts pa
        SET platform_state = CASE WHEN gw.is_suspended THEN 'suspended' ELSE 'active' END,
            state_changed_at = NOW()
        FROM gw_synced_users gw
        WHERE pa.organization_id = $1
          AND gw.organization_id = $1
          AND pa.source = 'google_workspace'
          AND pa.external_id = gw.google_id
          AND pa.platform_state <> 'deleted'
          AND pa.platform_state <> CASE WHEN gw.is_suspended THEN 'suspended' ELSE 'active' END
        RETURNING pa.person_id
      `, [organizationId]);

      for (const row of changed.rows) {
        if (row.person_id) forgetRequestAccess(row.person_id);
      }
      const updated = changed.rowCount || 0;
      if (updated > 0) {
        logger.info('Synced Google Workspace account states', { organizationId, updated });
      }
      return { updated };
    } catch (error: any) {
      logger.error('Failed to sync Google Workspace account states', {
        organizationId,
        error: error.message
      });
      // Don't throw - this is a secondary sync step
      return { updated: 0 };
    }
  }
}

// Export singleton instance
export const googleWorkspaceSyncService = new GoogleWorkspaceSyncService();