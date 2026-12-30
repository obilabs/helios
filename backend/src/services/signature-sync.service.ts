/**
 * Signature Sync Service
 *
 * Handles the deployment of signatures to Google Workspace Gmail.
 * Features:
 * - Queue-based deployment with status tracking
 * - Retry logic for failures
 * - Template rendering with user data
 * - Hash comparison to detect external changes
 */

import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { googleWorkspaceService } from './google-workspace.service.js';
import { signatureTemplateService } from './signature-template.service.js';
import { signatureAssignmentService } from './signature-assignment.service.js';
import crypto from 'crypto';
import { linkedMailbox } from '../lib/mailbox-account.js';
import { SYNC_ERROR, servedSyncError } from '../lib/signature-sync-errors.js';

type SyncStatus = 'pending' | 'syncing' | 'synced' | 'failed' | 'error' | 'skipped';

interface UserSyncStatus {
  id: string;
  person_id: string;
  organization_id: string;
  current_template_id: string | null;
  assignment_source: string | null;
  assignment_id: string | null;
  rendered_html: string | null;
  last_synced_at: Date | null;
  sync_status: SyncStatus;
  sync_error: string | null;
  sync_attempts: number;
  last_sync_attempt_at: Date | null;
  google_signature_hash: string | null;
}

interface SyncResult {
  success: boolean;
  person_id: string;
  person_email: string;
  status: SyncStatus;
  error?: string;
}

interface BatchSyncResult {
  organizationId: string;
  totalUsers: number;
  successCount: number;
  failureCount: number;
  skippedCount: number;
  results: SyncResult[];
}

class SignatureSyncService {
  private readonly MAX_RETRIES = 3;
  private readonly BATCH_SIZE = 10;

  /**
   * Puts a signature in the mailbox of the person's linked Google Workspace
   * account, at the address Google gives for it now (lib/mailbox-account.ts).
   * `noMailbox`: no account is linked, so nothing was sent.
   */
  private async setInGmail(organizationId: string, personId: string, html: string): Promise<{ success: boolean; noMailbox?: boolean }> {
    const answer = await linkedMailbox(organizationId, personId);
    if (answer.ok === false) return { success: false, noMailbox: answer.code === 'not_linked' };
    return googleWorkspaceService.setUserSignature(organizationId, answer.mailbox.address, html);
  }

  /**
   * Sync a single user's signature to Gmail
   */
  async syncUserSignature(userId: string): Promise<SyncResult> {
    let userEmail = '';
    let organizationId: string | undefined;

    try {
      // Get user info
      const userResult = await db.query(
        `SELECT ou.id, ou.email, ou.organization_id, ou.first_name, ou.last_name
         FROM person_directory ou
         WHERE ou.id = $1 AND ou.is_active = true`,
        [userId]
      );

      if (userResult.rows.length === 0) {
        return {
          success: false,
          person_id: userId,
          person_email: '',
          status: 'skipped',
          error: SYNC_ERROR.notFound,
        };
      }

      const user = userResult.rows[0];
      userEmail = user.email;
      organizationId = user.organization_id as string;

      // Update status to syncing
      await this.updateUserSyncStatus(userId, organizationId, {
        syncStatus: 'syncing',
        lastSyncAttemptAt: new Date(),
      });

      // Get effective signature assignment
      const effectiveSignature = await signatureAssignmentService.getEffectiveSignature(userId);

      if (!effectiveSignature) {
        // Nothing is assigned any more. If the signature now in Gmail is one
        // Helios put there, take it out: until 2026-12 an unassign followed by
        // a sync left it in Gmail and marked the person "skipped".
        // The record of a deployment is the template plus the hash; both are
        // cleared once the removal succeeds, so this runs once per unassign
        // and never touches a signature Helios did not deploy.
        const deployed = await this.getUserSyncStatus(userId);
        if (deployed?.current_template_id && deployed.google_signature_hash) {
          const removal = await this.setInGmail(organizationId, userId, '');
          if (!removal.success) {
            const attempts = (deployed.sync_attempts || 0) + 1;
            const newStatus: SyncStatus = attempts >= this.MAX_RETRIES ? 'failed' : 'pending';
            await this.updateUserSyncStatus(userId, organizationId, {
              syncStatus: newStatus,
              syncError: removal.noMailbox ? SYNC_ERROR.noMailbox : SYNC_ERROR.removeFailed,
              syncAttempts: attempts,
            });
            return {
              success: false,
              person_id: userId,
              person_email: userEmail,
              status: newStatus,
              error: removal.noMailbox ? SYNC_ERROR.noMailbox : SYNC_ERROR.removeFailed,
            };
          }
          logger.info('Removed the deployed signature from Gmail', { organizationId });
          await this.updateUserSyncStatus(userId, organizationId, {
            syncStatus: 'skipped',
            syncError: SYNC_ERROR.noAssignment,
            currentTemplateId: null,
            assignmentId: null,
            assignmentSource: null,
            renderedHtml: null,
            lastSyncedAt: new Date(),
            syncAttempts: 0,
            googleSignatureHash: null,
          });
          return {
            success: true,
            person_id: userId,
            person_email: userEmail,
            status: 'skipped',
          };
        }

        // No signature assigned and none of ours in Gmail - skip
        await this.updateUserSyncStatus(userId, organizationId, {
          syncStatus: 'skipped',
          syncError: SYNC_ERROR.noAssignment,
          currentTemplateId: null,
          assignmentId: null,
          assignmentSource: null,
          renderedHtml: null,
        });

        return {
          success: true,
          person_id: userId,
          person_email: userEmail,
          status: 'skipped',
        };
      }

      // Get template
      const template = await signatureTemplateService.getTemplate(effectiveSignature.template_id);
      if (!template) {
        await this.updateUserSyncStatus(userId, organizationId, {
          syncStatus: 'error',
          syncError: SYNC_ERROR.noTemplate,
        });

        return {
          success: false,
          person_id: userId,
          person_email: userEmail,
          status: 'error',
          error: SYNC_ERROR.noTemplate,
        };
      }

      // Render template with user data, campaign banner, and user tracking pixel
      let renderedHtml: string;
      let hasUserTracking = false;
      try {
        // Check if this is from a campaign with a banner
        const hasCampaignBanner = effectiveSignature.source === 'campaign' && effectiveSignature.banner_url;

        // Use the new renderTemplateWithTracking method which:
        // 1. Renders the template with user data
        // 2. Adds campaign banner if applicable
        // 3. Adds user tracking pixel if enabled for the organization
        const renderResult = await signatureTemplateService.renderTemplateWithTracking(
          effectiveSignature.template_id,
          userId,
          {
            includeCampaignBanner: hasCampaignBanner ? {
              url: effectiveSignature.banner_url,
              link: effectiveSignature.banner_link,
              altText: effectiveSignature.banner_alt_text,
            } : undefined,
            // Don't skip user tracking - let the service determine based on org settings
            skipUserTracking: false,
          }
        );
        renderedHtml = renderResult.html;
        hasUserTracking = renderResult.hasUserTracking;
      } catch {
        await this.updateUserSyncStatus(userId, organizationId, {
          syncStatus: 'error',
          syncError: SYNC_ERROR.renderFailed,
        });
        return {
          success: false,
          person_id: userId,
          person_email: userEmail,
          status: 'error',
          error: SYNC_ERROR.renderFailed,
        };
      }

      // Calculate hash for change detection
      const signatureHash = this.hashSignature(renderedHtml);

      // Check if signature has changed
      const currentStatus = await this.getUserSyncStatus(userId);
      if (currentStatus?.google_signature_hash === signatureHash && currentStatus?.sync_status === 'synced') {
        // Signature unchanged, skip sync
        return {
          success: true,
          person_id: userId,
          person_email: userEmail,
          status: 'synced',
        };
      }

      // Deploy to Gmail
      const deployResult = await this.setInGmail(organizationId, userId, renderedHtml);

      if (!deployResult.success) {
        const attempts = (currentStatus?.sync_attempts || 0) + 1;
        const newStatus: SyncStatus = attempts >= this.MAX_RETRIES ? 'failed' : 'pending';

        await this.updateUserSyncStatus(userId, organizationId, {
          syncStatus: newStatus,
          syncError: deployResult.noMailbox ? SYNC_ERROR.noMailbox : SYNC_ERROR.deployFailed,
          syncAttempts: attempts,
        });

        return {
          success: false,
          person_id: userId,
          person_email: userEmail,
          status: newStatus,
          error: deployResult.noMailbox ? SYNC_ERROR.noMailbox : SYNC_ERROR.deployFailed,
        };
      }

      // Success - update status
      await this.updateUserSyncStatus(userId, organizationId, {
        currentTemplateId: effectiveSignature.template_id,
        // assignment_id references signature_assignments. A campaign's
        // assignment lives in campaign_assignments, so its id cannot be stored
        // here; the source column says it came from a campaign.
        assignmentId: effectiveSignature.source === 'campaign' ? null : effectiveSignature.assignment_id,
        assignmentSource: effectiveSignature.source,
        renderedHtml,
        lastSyncedAt: new Date(),
        syncStatus: 'synced',
        syncError: null,
        syncAttempts: 0,
        googleSignatureHash: signatureHash,
      });

      logger.info('User signature synced successfully', { organizationId, hasUserTracking });

      return {
        success: true,
        person_id: userId,
        person_email: userEmail,
        status: 'synced',
      };
    } catch {
      // What was caught stays out of the log, the stored status and the result.
      logger.error('A signature sync failed', { organizationId });

      // Try to update status
      try {
        const userResult = await db.query(
          'SELECT organization_id FROM person_directory WHERE id = $1',
          [userId]
        );
        if (userResult.rows.length > 0) {
          await this.updateUserSyncStatus(userId, userResult.rows[0].organization_id, {
            syncStatus: 'error',
            syncError: SYNC_ERROR.failed,
          });
        }
      } catch (_e) {
        // Ignore
      }

      return {
        success: false,
        person_id: userId,
        person_email: userEmail,
        status: 'error',
        error: SYNC_ERROR.failed,
      };
    }
  }

  /**
   * Sync all pending signatures for an organization
   */
  async syncOrganizationSignatures(organizationId: string): Promise<BatchSyncResult> {
    const results: SyncResult[] = [];

    try {
      // Get all users with pending or failed status (with retry allowed)
      const usersResult = await db.query(
        `SELECT ou.id, ou.email
         FROM person_directory ou
         LEFT JOIN user_signature_status uss ON uss.user_id = ou.id
         WHERE ou.organization_id = $1
           AND ou.is_active = true
           AND (
             uss.id IS NULL
             OR uss.sync_status IN ('pending', 'failed')
             OR (uss.sync_status = 'error' AND uss.sync_attempts < $2)
           )
         ORDER BY ou.email`,
        [organizationId, this.MAX_RETRIES]
      );

      const users = usersResult.rows as { id: string; email: string }[];

      logger.info('Starting organization signature sync', {
        organizationId,
        userCount: users.length,
      });

      // Process in batches
      for (let i = 0; i < users.length; i += this.BATCH_SIZE) {
        const batch = users.slice(i, i + this.BATCH_SIZE);

        const batchResults = await Promise.allSettled(
          batch.map((user: { id: string; email: string }) => this.syncUserSignature(user.id))
        );

        for (const result of batchResults) {
          if (result.status === 'fulfilled') {
            results.push(result.value);
          } else {
            const idx = batchResults.indexOf(result);
            results.push({
              success: false,
              person_id: batch[idx].id,
              person_email: batch[idx].email,
              status: 'error',
              error: SYNC_ERROR.failed,
            });
          }
        }

        // Rate limiting delay between batches
        if (i + this.BATCH_SIZE < users.length) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }

      const successCount = results.filter(r => r.status === 'synced').length;
      const failureCount = results.filter(r => ['failed', 'error'].includes(r.status)).length;
      const skippedCount = results.filter(r => r.status === 'skipped').length;

      logger.info('Organization signature sync completed', {
        organizationId,
        totalUsers: users.length,
        successCount,
        failureCount,
        skippedCount,
      });

      return {
        organizationId,
        totalUsers: users.length,
        successCount,
        failureCount,
        skippedCount,
        results,
      };
    } catch (error) {
      logger.error('An organization signature sync failed', { organizationId });

      throw error;
    }
  }

  /**
   * Force sync all users in an organization (regardless of status)
   */
  async forceSyncAllUsers(organizationId: string): Promise<BatchSyncResult> {
    const results: SyncResult[] = [];

    try {
      // Get all active users
      const usersResult = await db.query(
        `SELECT ou.id, ou.email
         FROM person_directory ou
         WHERE ou.organization_id = $1 AND ou.is_active = true
         ORDER BY ou.email`,
        [organizationId]
      );

      const users = usersResult.rows as { id: string; email: string }[];

      logger.info('Starting force sync for all users', {
        organizationId,
        userCount: users.length,
      });

      // Reset all users to pending first
      await db.query(
        `UPDATE user_signature_status
         SET sync_status = 'pending', sync_attempts = 0
         WHERE organization_id = $1`,
        [organizationId]
      );

      // Process in batches
      for (let i = 0; i < users.length; i += this.BATCH_SIZE) {
        const batch = users.slice(i, i + this.BATCH_SIZE);

        const batchResults = await Promise.allSettled(
          batch.map((user: { id: string; email: string }) => this.syncUserSignature(user.id))
        );

        for (const result of batchResults) {
          if (result.status === 'fulfilled') {
            results.push(result.value);
          } else {
            const idx = batchResults.indexOf(result);
            results.push({
              success: false,
              person_id: batch[idx].id,
              person_email: batch[idx].email,
              status: 'error',
              error: SYNC_ERROR.failed,
            });
          }
        }

        // Rate limiting delay between batches
        if (i + this.BATCH_SIZE < users.length) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }

      const successCount = results.filter(r => r.status === 'synced').length;
      const failureCount = results.filter(r => ['failed', 'error'].includes(r.status)).length;
      const skippedCount = results.filter(r => r.status === 'skipped').length;

      return {
        organizationId,
        totalUsers: users.length,
        successCount,
        failureCount,
        skippedCount,
        results,
      };
    } catch (error) {
      logger.error('A forced signature sync failed', { organizationId });
      throw error;
    }
  }

  /**
   * Get sync status summary for an organization
   */
  async getOrganizationSyncSummary(organizationId: string): Promise<{
    person_count: number;
    synced: number;
    pending: number;
    failed: number;
    error: number;
    skipped: number;
    no_assignment: number;
    last_synced_at: Date | null;
  }> {
    const result = await db.query(
      `SELECT
        COUNT(*)::integer AS person_count,
        COUNT(CASE WHEN uss.sync_status = 'synced' THEN 1 END)::integer AS synced,
        COUNT(CASE WHEN uss.sync_status = 'pending' THEN 1 END)::integer AS pending,
        COUNT(CASE WHEN uss.sync_status = 'failed' THEN 1 END)::integer AS failed,
        COUNT(CASE WHEN uss.sync_status = 'error' THEN 1 END)::integer AS error,
        COUNT(CASE WHEN uss.sync_status = 'skipped' THEN 1 END)::integer AS skipped,
        COUNT(CASE WHEN uss.id IS NULL THEN 1 END)::integer AS no_assignment,
        MAX(uss.last_synced_at) AS last_synced_at
       FROM person_directory ou
       LEFT JOIN user_signature_status uss ON uss.user_id = ou.id
       WHERE ou.organization_id = $1 AND ou.is_active = true`,
      [organizationId]
    );

    const row = result.rows[0];
    return {
      person_count: row.person_count || 0,
      synced: row.synced || 0,
      pending: row.pending || 0,
      failed: row.failed || 0,
      error: row.error || 0,
      skipped: row.skipped || 0,
      no_assignment: row.no_assignment || 0,
      last_synced_at: row.last_synced_at,
    };
  }

  /**
   * Get detailed sync status for all users in an organization
   */
  async getUserSyncStatuses(
    organizationId: string,
    options: {
      status?: SyncStatus;
      search?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ users: any[] }> {
    const { status, search, limit = 50, offset = 0 } = options;
    const values: any[] = [organizationId];
    let paramIndex = 2;

    let query = `
      SELECT
        ou.id,
        ou.email,
        ou.first_name,
        ou.last_name,
        uss.current_template_id,
        st.name AS template_name,
        uss.assignment_source,
        uss.sync_status,
        uss.sync_error,
        uss.sync_attempts,
        uss.last_synced_at,
        uss.last_sync_attempt_at
      FROM person_directory ou
      LEFT JOIN user_signature_status uss ON uss.user_id = ou.id
      LEFT JOIN signature_templates st ON st.id = uss.current_template_id
      WHERE ou.organization_id = $1 AND ou.is_active = true
    `;

    if (status) {
      query += ` AND uss.sync_status = $${paramIndex}`;
      values.push(status);
      paramIndex++;
    }

    if (search) {
      query += ` AND (ou.email ILIKE $${paramIndex} OR ou.first_name ILIKE $${paramIndex} OR ou.last_name ILIKE $${paramIndex})`;
      values.push(`%${search}%`);
      paramIndex++;
    }

    // The id breaks ties (two people with the same name), so pages neither overlap nor skip.
    query += ` ORDER BY ou.last_name, ou.first_name, ou.id LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
    values.push(limit, offset);

    const result = await db.query(query, values);

    interface UserRow {
      id: string;
      email: string;
      first_name: string;
      last_name: string;
      current_template_id: string | null;
      template_name: string | null;
      assignment_source: string | null;
      sync_status: SyncStatus | null;
      sync_error: string | null;
      sync_attempts: number | null;
      last_synced_at: Date | null;
      last_sync_attempt_at: Date | null;
    }

    return {
      users: result.rows.map((row: UserRow) => ({
        id: row.id,
        email: row.email,
        first_name: row.first_name,
        last_name: row.last_name,
        template_id: row.current_template_id,
        template_name: row.template_name,
        assignment_source: row.assignment_source,
        sync_status: row.sync_status || 'pending',
        sync_error: servedSyncError(row.sync_error),
        sync_attempts: row.sync_attempts || 0,
        last_synced_at: row.last_synced_at,
        last_sync_attempt_at: row.last_sync_attempt_at,
      })),
    };
  }

  /**
   * Get sync status for a specific user
   */
  async getUserSyncStatus(userId: string): Promise<UserSyncStatus | null> {
    const result = await db.query(
      `SELECT * FROM user_signature_status WHERE user_id = $1`,
      [userId]
    );

    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return {
      id: row.id,
      person_id: row.user_id,
      organization_id: row.organization_id,
      current_template_id: row.current_template_id,
      assignment_source: row.assignment_source,
      assignment_id: row.assignment_id,
      rendered_html: row.rendered_html,
      last_synced_at: row.last_synced_at,
      sync_status: row.sync_status,
      sync_error: servedSyncError(row.sync_error),
      sync_attempts: row.sync_attempts,
      last_sync_attempt_at: row.last_sync_attempt_at,
      google_signature_hash: row.google_signature_hash,
    };
  }

  /**
   * Mark users as pending sync (called when assignments change)
   */
  async markUsersPending(userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;

    await db.query(
      `UPDATE user_signature_status
       SET sync_status = 'pending', updated_at = NOW()
       WHERE user_id = ANY($1)`,
      [userIds]
    );
  }

  /**
   * Queue every active person of the organization whose last sync failed
   * (`failed` or `error`) for the next sync, in one statement, so a retry
   * reaches all of them however many there are. Answers how many were queued.
   */
  async markFailedPending(organizationId: string): Promise<number> {
    const result = await db.query(
      `UPDATE user_signature_status uss
       SET sync_status = 'pending', updated_at = NOW()
       FROM person_directory ou
       WHERE ou.id = uss.user_id
         AND ou.organization_id = $1
         AND ou.is_active = true
         AND uss.organization_id = $1
         AND uss.sync_status IN ('failed', 'error')`,
      [organizationId]
    );
    return result.rowCount ?? 0;
  }

  // =====================================================
  // PRIVATE HELPERS
  // =====================================================

  private async updateUserSyncStatus(
    userId: string,
    organizationId: string,
    updates: Partial<{
      currentTemplateId: string | null;
      assignmentId: string | null;
      assignmentSource: string | null;
      renderedHtml: string | null;
      lastSyncedAt: Date | null;
      syncStatus: SyncStatus;
      syncError: string | null;
      syncAttempts: number;
      lastSyncAttemptAt: Date | null;
      googleSignatureHash: string | null;
    }>
  ): Promise<void> {
    const fields: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    const fieldMap: Record<string, string> = {
      currentTemplateId: 'current_template_id',
      assignmentId: 'assignment_id',
      assignmentSource: 'assignment_source',
      renderedHtml: 'rendered_html',
      lastSyncedAt: 'last_synced_at',
      syncStatus: 'sync_status',
      syncError: 'sync_error',
      syncAttempts: 'sync_attempts',
      lastSyncAttemptAt: 'last_sync_attempt_at',
      googleSignatureHash: 'google_signature_hash',
    };

    for (const [key, dbField] of Object.entries(fieldMap)) {
      if (key in updates) {
        fields.push(`${dbField} = $${paramIndex}`);
        values.push((updates as any)[key]);
        paramIndex++;
      }
    }

    if (fields.length === 0) return;

    // Upsert
    await db.query(
      `INSERT INTO user_signature_status (user_id, organization_id, ${Object.values(fieldMap).filter((_, i) => Object.keys(fieldMap)[i] in updates).join(', ')})
       VALUES ($${paramIndex}, $${paramIndex + 1}, ${values.map((_, i) => `$${i + 1}`).join(', ')})
       ON CONFLICT (user_id) DO UPDATE SET
         ${fields.join(', ')},
         updated_at = NOW()`,
      [...values, userId, organizationId]
    );
  }

  private hashSignature(html: string): string {
    return crypto.createHash('sha256').update(html).digest('hex');
  }
}

export const signatureSyncService = new SignatureSyncService();
export default signatureSyncService;
