import { checkTarget } from '../lib/account-guard.js';
import { db } from '../database/connection.js';
import { securityAudit } from './security-audit.service.js';
import { addGroupMember, removeGroupMember } from '../lib/group-members.js';
import { logger } from '../utils/logger.js';
import { queueService, BulkOperationJobData } from './queue.service.js';
import { bulkOperationEvents, type BulkOperationProgressEvent } from '../websocket/bulk-operations.gateway.js';
import { googleWorkspaceBatchService, BulkUserUpdate } from './google-workspace-batch.service.js';
import { googleWorkspaceService } from './google-workspace.service.js';
import { endSessions } from '../lib/session-gate.js';
import { createPerson, updatePerson, setPlatformState, type PersonFields } from '../lib/person-store.js';
import { suspendAccount } from '../lib/accounts.js';
import { retiredJobTitleName, retiredJobTitleMessage } from '../lib/job-title.js';
import { RETIRED_ITEM_FIELDS } from '../lib/bulk-fields.js';
import { retiredName, retiredNameMessage } from '../lib/retired-names.js';

/** One operation, as stored and as the routes answer it. */
export interface BulkOperation {
  id: string;
  organization_id: string;
  operation_type: string;
  operation_name?: string;
  status: string;
  total_items: number;
  processed_items: number;
  success_count: number;
  failure_count: number;
  input_data?: any;
  results?: any;
  error_message?: string;
  created_by?: string;
  created_at: Date;
  started_at?: Date;
  completed_at?: Date;
}

export interface CreateBulkOperationParams {
  organizationId: string;
  operationType: string;
  operationName?: string;
  items: any[];
  createdBy: string;
  syncToGoogleWorkspace?: boolean;  // Enable Google Workspace sync for this operation
}

// Supported operation types that can sync to Google Workspace
export const GOOGLE_WORKSPACE_SYNC_OPERATIONS = [
  'user_update',
  'user_suspend',
  'user_activate',
  'user_move_ou',
  'group_membership_add',
  'group_membership_remove'
] as const;

export type GoogleWorkspaceSyncOperation = typeof GOOGLE_WORKSPACE_SYNC_OPERATIONS[number];

export class BulkOperationsService {
  /**
   * Create a new bulk operation
   */
  public async createBulkOperation(
    params: CreateBulkOperationParams
  ): Promise<BulkOperation> {
    const { organizationId, operationType, operationName, items, createdBy } = params;

    try {
      const result = await db.query(`
        INSERT INTO bulk_operations (
          organization_id,
          operation_type,
          operation_name,
          status,
          total_items,
          input_data,
          created_by
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING *
      `, [
        organizationId,
        operationType,
        operationName || null,
        'pending',
        items.length,
        JSON.stringify({ items }),
        createdBy,
      ]);

      const operation = this.mapDatabaseRow(result.rows[0]);

      // Add audit log entry
      await this.addAuditLog(organizationId, operation.id, 'create', { operation_type: operationType, item_count: items.length }, createdBy);

      logger.info('Bulk operation created', {
        id: operation.id,
        operationType,
        itemCount: items.length,
      });

      return operation;
    } catch (error: any) {
      logger.error('Failed to create bulk operation', { error: error.message });
      throw error;
    }
  }

  /**
   * Queue a bulk operation for processing
   */
  public async queueBulkOperation(
    bulkOperationId: string,
    priority?: number
  ): Promise<void> {
    try {
      // Get operation details
      const operation = await this.getBulkOperation(bulkOperationId);
      if (!operation) {
        throw new Error('Bulk operation not found');
      }

      // Add to queue
      const jobData: BulkOperationJobData = {
        bulk_operation_id: operation.id,
        organization_id: operation.organization_id,
        operation_type: operation.operation_type,
        items: operation.input_data?.items || [],
        options: {},
      };

      await queueService.addBulkOperationJob(jobData, priority);

      // Update status to queued
      await this.updateBulkOperationStatus(bulkOperationId, 'pending', {
        startedAt: null,
      });

      logger.info('Bulk operation queued', { bulkOperationId });
    } catch (error: any) {
      logger.error('Failed to queue bulk operation', {
        bulkOperationId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Process a bulk operation (called by worker)
   */
  public async processBulkOperation(
    bulkOperationId: string,
    progressCallback?: (progress: number) => void
  ): Promise<any> {
    try {
      const operation = await this.getBulkOperation(bulkOperationId);
      if (!operation) {
        throw new Error('Bulk operation not found');
      }

      // Update status to processing
      await this.updateBulkOperationStatus(bulkOperationId, 'processing', {
        startedAt: new Date(),
      });

      await this.addAuditLog(operation.organization_id, bulkOperationId, 'start', { operation_type: operation.operation_type }, operation.created_by || null);

      const items = operation.input_data?.items || [];
      const results: any[] = [];
      let successCount = 0;
      let failureCount = 0;

      // Process items in batches
      const batchSize = 10;
      for (let i = 0; i < items.length; i += batchSize) {
        const batch = items.slice(i, Math.min(i + batchSize, items.length));

        for (const item of batch) {
          try {
            const result = await this.processItem(
              operation.operation_type,
              item,
              operation.organization_id,
              operation.created_by || null
            );

            results.push({
              item,
              success: true,
              result,
            });
            successCount++;
            await this.addItemAuditLog(operation, item, 'success');
          } catch (error: any) {
            results.push({
              item,
              success: false,
              error: error.message,
            });
            failureCount++;
            await this.addItemAuditLog(operation, item, 'failure', error.message);
          }

          // Update progress
          const processed = i + batch.indexOf(item) + 1;
          const progress = Math.floor((processed / items.length) * 100);

          await this.updateBulkOperationProgress(
            bulkOperationId,
            processed,
            successCount,
            failureCount
          );

          // Emit WebSocket progress event
          this.emitProgressEvent({
            bulk_operation_id: bulkOperationId,
            organization_id: operation.organization_id,
            status: 'processing',
            total_items: items.length,
            processed_items: processed,
            success_count: successCount,
            failure_count: failureCount,
            progress,
          });

          if (progressCallback) {
            progressCallback(progress);
          }
        }
      }

      // Mark as completed
      await this.updateBulkOperationStatus(bulkOperationId, 'completed', {
        completedAt: new Date(),
        results,
      });

      // The closing row says how it went: every item, some, or none.
      await this.addAuditLog(
        operation.organization_id,
        bulkOperationId,
        'complete',
        { operation_type: operation.operation_type, item_count: items.length, success_count: successCount, failure_count: failureCount },
        operation.created_by || null,
        failureCount === 0 ? 'success' : successCount === 0 ? 'failure' : 'partial'
      );

      // Emit WebSocket completion event
      this.emitCompletionEvent({
        bulk_operation_id: bulkOperationId,
        organization_id: operation.organization_id,
        status: 'completed',
        total_items: items.length,
        processed_items: items.length,
        success_count: successCount,
        failure_count: failureCount,
        progress: 100,
      });

      logger.info('Bulk operation completed', {
        bulkOperationId,
        successCount,
        failureCount,
      });

      return { success_count: successCount, failure_count: failureCount, results };
    } catch (error: any) {
      logger.error('Bulk operation failed', {
        bulkOperationId,
        error: error.message,
      });

      await this.updateBulkOperationStatus(bulkOperationId, 'failed', {
        completedAt: new Date(),
        errorMessage: error.message,
      });

      // Emit WebSocket failure event
      const operation = await this.getBulkOperation(bulkOperationId);
      if (operation) {
        // A bulk operation that stopped still gets its closing row.
        await this.addAuditLog(
          operation.organization_id,
          bulkOperationId,
          'fail',
          {
            operation_type: operation.operation_type,
            processed_count: operation.processed_items,
            success_count: operation.success_count,
            failure_count: operation.failure_count,
          },
          operation.created_by || null,
          'failure',
          error.message
        );
        this.emitFailureEvent({
          bulk_operation_id: bulkOperationId,
          organization_id: operation.organization_id,
          status: 'failed',
          total_items: operation.total_items,
          processed_items: operation.processed_items,
          success_count: operation.success_count,
          failure_count: operation.failure_count,
          progress: Math.floor((operation.processed_items / operation.total_items) * 100) || 0,
          error: error.message,
        });
      }

      throw error;
    }
  }

  /**
   * Emit WebSocket progress event
   */
  private emitProgressEvent(data: BulkOperationProgressEvent): void {
    try {
      bulkOperationEvents.emit('progress', data);
    } catch (error) {
      // Don't fail the operation if WebSocket emission fails
      logger.warn('Failed to emit bulk operation progress event', { error });
    }
  }

  /**
   * Emit WebSocket completion event
   */
  private emitCompletionEvent(data: BulkOperationProgressEvent): void {
    try {
      bulkOperationEvents.emit('completed', data);
    } catch (error) {
      logger.warn('Failed to emit bulk operation completion event', { error });
    }
  }

  /**
   * Emit WebSocket failure event
   */
  private emitFailureEvent(data: BulkOperationProgressEvent & { error: string }): void {
    try {
      bulkOperationEvents.emit('failed', data);
    } catch (error) {
      logger.warn('Failed to emit bulk operation failure event', { error });
    }
  }

  /**
   * Process a single item based on operation type
   */
  private async processItem(
    operationType: string,
    item: any,
    organizationId: string,
    actor: string | null
  ): Promise<any> {
    // An operation or a template saved with an old field name: the row fails, the field is not dropped.
    const oldField = retiredName(item, RETIRED_ITEM_FIELDS);
    if (oldField) throw new Error(retiredNameMessage(oldField, RETIRED_ITEM_FIELDS));
    switch (operationType) {
      case 'user_update':
        return await this.updateUser(item, organizationId, true, actor);
      case 'user_create':
        return await this.createUser(item, organizationId);
      case 'user_suspend':
        return await this.suspendUser(item, organizationId, true, actor);
      case 'group_membership_add':
        return await this.addGroupMember(item, organizationId, actor);
      case 'group_membership_remove':
        return await this.removeGroupMember(item, organizationId, actor);
      default:
        throw new Error(`Unsupported operation type: ${operationType}`);
    }
  }

  /**
   * The target rule for one row (lib/account-guard.ts), as the person who
   * started the operation. A row with no one to act as is refused.
   */
  private async assertRowTarget(actor: string | null, personId: string, label: string, removesAccess: boolean): Promise<void> {
    if (!actor) throw new Error(`${label}: no one to act as`);
    const d = await checkTarget(actor, personId, { removesAccess });
    if (!d.ok) throw new Error(`${label}: ${d.error}`);
  }

  /**
   * Update a user
   */
  private async updateUser(item: any, organizationId: string, pushToGoogle = true, actor: string | null = null): Promise<any> {
    const retiredTitle = retiredJobTitleName(item);
    if (retiredTitle) throw new Error(`'${item.email}': ${retiredJobTitleMessage(retiredTitle)}`);
    const fields: PersonFields = {};
    if (item.first_name) fields.first_name = item.first_name;
    if (item.last_name) fields.last_name = item.last_name;
    if (item.department) fields.department = item.department;
    if (item.job_title_name) fields.job_title_name = item.job_title_name;
    if (item.organizational_unit) fields.organizational_unit = item.organizational_unit;

    if (Object.keys(fields).length === 0) {
      throw new Error('No fields to update');
    }

    const person = await this.findPerson(organizationId, item.email);
    await this.assertRowTarget(actor, person.id, item.email, false);

    // A linked account is changed in Google Workspace first. If Google refuses,
    // nothing is changed in Helios either, so the two never disagree silently.
    const googleWorkspaceId = pushToGoogle ? person.google_workspace_id || null : null;
    if (googleWorkspaceId) {
      const pushed = await googleWorkspaceService.updateUser(organizationId, googleWorkspaceId, {
        firstName: item.first_name || undefined,
        lastName: item.last_name || undefined,
        job_title_name: item.job_title_name || undefined,
        department: item.department || undefined,
        organizationalUnit: item.organizational_unit || undefined,
      });
      if (!pushed.success) {
        throw new Error(
          `Google Workspace refused the change for ${item.email}: ${pushed.error || 'unknown error'}. Nothing was changed.`
        );
      }
    }

    // The person store requeues the signature when a field it shows changed.
    await updatePerson(person.id, fields);
    const row = { id: person.id, email: person.email };

    return pushToGoogle
      ? { ...row, google_workspace: googleWorkspaceId ? 'updated' : 'not linked' }
      : row;
  }

  /**
   * The person with this address (a live one before a deleted one). Throws
   * when there is none, so a bulk row for an unknown address fails before
   * anything is sent to Google.
   */
  private async findPerson(organizationId: string, email: string): Promise<{
    id: string; email: string; role: string | null; google_workspace_id: string | null; account_id: string | null;
  }> {
    const found = await db.query(
      `SELECT id, email, role, google_workspace_id, account_id FROM person_directory
        WHERE organization_id = $1 AND email = $2
        ORDER BY deleted_at NULLS FIRST LIMIT 1`,
      [organizationId, email]
    );
    if (found.rows.length === 0) {
      throw new Error(`User not found: ${email}`);
    }
    return found.rows[0];
  }

  /**
   * Create a user
   *
   * SECURITY: account creation NEVER sets a privileged role from import data.
   * Admin is conferred only via the admin-gated, audited elevation route
   * (POST /organization/admins/promote/:userId).
   *
   * A bulk row carries no password, so it makes the person only (no Helios
   * sign-in account); an administrator invites them separately.
   */
  private async createUser(item: any, organizationId: string): Promise<any> {
    const email = typeof item.email === 'string' ? item.email.trim() : '';
    if ((email.length > 254 || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email))) {
      throw new Error(`Invalid email address: '${item.email ?? ''}'`);
    }
    if (!String(item.first_name ?? '').trim() || !String(item.last_name ?? '').trim()) {
      throw new Error(`First name and last name are required for '${email}'`);
    }
    const requestedRole = item.role || 'user';
    if (['admin', 'super_admin', 'platform_owner'].includes(requestedRole)) {
      throw new Error(
        `Cannot create '${item.email}' with privileged role '${requestedRole}' via bulk import. ` +
        'Create the user as a regular account, then promote via the admin elevation route.'
      );
    }
    if (!['user', 'member'].includes(requestedRole)) {
      throw new Error(`Invalid role '${requestedRole}' for '${item.email}'. A new person starts as a member.`);
    }

    // Staff or contact. A guest is not typed by hand: it is a contact whose
    // Google Workspace or Microsoft 365 account the vendor reports as a guest,
    // and only the directory sync records that.
    if (item.userType !== undefined) { // vocabulary-allow: the retired item field, refused by name
      throw new Error(`'${email}': the person type field is person_type (staff or contact)`);
    }
    const retiredTitle = retiredJobTitleName(item);
    if (retiredTitle) throw new Error(`'${email}': ${retiredJobTitleMessage(retiredTitle)}`);
    const personType = item.person_type ?? 'staff';
    if (personType !== 'staff' && personType !== 'contact') {
      throw new Error(`Invalid person_type '${personType}' for '${email}': staff or contact`);
    }
    const id = await createPerson({
      organization_id: organizationId,
      person_type: personType,
      email: item.email,
      first_name: item.first_name,
      last_name: item.last_name,
      department: item.department || undefined,
      job_title_name: item.job_title_name || undefined,
      organizational_unit: item.organizational_unit || undefined,
    });

    return { id, email: item.email };
  }

  /**
   * Suspend a user
   */
  private async suspendUser(item: any, organizationId: string, pushToGoogle = true, actor: string | null = null): Promise<any> {
    const target = await this.findPerson(organizationId, item.email);
    // The target rule: owners and administrators are protected, and the last
    // owner and administrator keep their access (lib/account-guard.ts).
    await this.assertRowTarget(actor, target.id, item.email, true);

    // Google Workspace first for a linked account: a user shown as suspended in
    // Helios must not still be able to sign in to Google.
    const googleWorkspaceId = pushToGoogle ? target.google_workspace_id || null : null;
    if (googleWorkspaceId) {
      const pushed = await googleWorkspaceService.suspendUser(organizationId, googleWorkspaceId);
      if (!pushed.success) {
        throw new Error(
          `Google Workspace refused to suspend ${item.email}: ${pushed.error || 'unknown error'}. Nothing was changed.`
        );
      }
    }

    await suspendAccount(target.id, null, 'bulk_suspension');
    if (googleWorkspaceId) {
      await setPlatformState(target.id, 'google_workspace', 'suspended');
    }
    await endSessions(target.id);

    const row = { id: target.id, email: target.email };
    return pushToGoogle
      ? { ...row, google_workspace: googleWorkspaceId ? 'suspended' : 'not linked' }
      : row;
  }

  /**
   * Resolve the person and the group for a membership row. Groups are the
   * groups on the Groups page (core groups); the CSV names a group by its
   * address (group_email), and group_id or group_name also work.
   */
  private async resolveMembership(item: any, organizationId: string): Promise<{
    user: { id: string; email: string };
    group: { id: string; name: string; external_id: string | null; external_source: string | null; is_system?: boolean };
  }> {
    const { person_email: personEmail, person_id: personId, group_id: groupId, group_email: groupEmail, group_name: groupName } = item;

    if (!personId && !personEmail) {
      throw new Error('Either person_id or person_email is required');
    }
    const userResult = personId
      ? await db.query(
          'SELECT id, email FROM person_directory WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL',
          [personId, organizationId]
        )
      : await db.query(
          'SELECT id, email FROM person_directory WHERE LOWER(email) = LOWER($1) AND organization_id = $2 AND deleted_at IS NULL',
          [personEmail, organizationId]
        );
    if (userResult.rows.length === 0) {
      throw new Error(`User not found: ${personEmail || personId}`);
    }

    let groupResult;
    if (groupId) {
      groupResult = await db.query(
        'SELECT id, name, external_id, external_source, is_system FROM groups WHERE id = $1 AND organization_id = $2',
        [groupId, organizationId]
      );
    } else if (groupEmail) {
      groupResult = await db.query(
        'SELECT id, name, external_id, external_source, is_system FROM groups WHERE LOWER(email) = LOWER($1) AND organization_id = $2',
        [groupEmail, organizationId]
      );
    } else if (groupName) {
      groupResult = await db.query(
        'SELECT id, name, external_id, external_source, is_system FROM groups WHERE lower(name) = lower($1) AND organization_id = $2',
        [groupName, organizationId]
      );
    } else {
      throw new Error('Either group_email, group_id or group_name is required');
    }
    if (groupResult.rows.length === 0) {
      throw new Error(`Group not found: ${groupEmail || groupName || groupId}`);
    }

    return { user: userResult.rows[0], group: groupResult.rows[0] };
  }

  /**
   * Add a person to a group. A Google Workspace group is changed in Google
   * first; if Google refuses, the row fails and Helios is not changed.
   */
  private async addGroupMember(item: any, organizationId: string, actor: string | null = null): Promise<any> {
    const { user, group } = await this.resolveMembership(item, organizationId);
    await this.assertRowTarget(actor, user.id, user.email, false);
    if (group.external_source === 'microsoft_365') {
      throw new Error('Microsoft 365 group members are changed from the group\'s page. Nothing was changed.');
    }
    if (group.is_system) {
      throw new Error('This is a system group (mail forwarding); its members are managed by Helios. Nothing was changed.');
    }
    const requestedRole = String(item.role || item.member_type || 'member').toLowerCase();
    const role = (['owner', 'manager', 'member'] as const).find((r) => r === requestedRole) ?? 'member';

    const googleGroup = group.external_source === 'google_workspace' && !!group.external_id;
    let googleWorkspace = 'not linked';
    if (googleGroup) {
      const pushed = await googleWorkspaceService.addUserToGroup(
        organizationId, user.email, group.external_id!, role.toUpperCase() as 'OWNER' | 'MANAGER' | 'MEMBER');
      if (!pushed.success) {
        throw new Error(`Google Workspace refused the change: ${pushed.error || 'no reason given'}. Nothing was changed.`);
      }
      googleWorkspace = 'added';
    }

    await addGroupMember({
      groupId: group.id,
      personId: user.id,
      actorId: actor,
      source: googleGroup ? 'synced' : 'assigned',
      role: googleGroup ? role : null,
      context: { actorType: actor ? 'account' : 'system', reason: 'bulk operation' },
    });

    logger.info('Group membership added', { userId: user.id, groupId: group.id });
    return { person_id: user.id, group_id: group.id, action: 'added', google_workspace: googleWorkspace };
  }

  /**
   * Remove a person from a group. A Google Workspace group is changed in
   * Google first; if Google refuses, the row fails and Helios is not changed.
   */
  private async removeGroupMember(item: any, organizationId: string, actor: string | null = null): Promise<any> {
    const { user, group } = await this.resolveMembership(item, organizationId);
    await this.assertRowTarget(actor, user.id, user.email, false);
    if (group.external_source === 'microsoft_365') {
      throw new Error('Microsoft 365 group members are changed from the group\'s page. Nothing was changed.');
    }
    if (group.is_system) {
      throw new Error('This is a system group (mail forwarding); its members are managed by Helios. Nothing was changed.');
    }

    const member = await db.query(
      'SELECT membership_source FROM group_members WHERE group_id = $1 AND person_id = $2',
      [group.id, user.id]
    );
    if (member.rows.length === 0) {
      throw new Error('Membership not found');
    }

    let googleWorkspace = 'not linked';
    if (group.external_source === 'google_workspace' && group.external_id && member.rows[0].membership_source === 'synced') {
      const pushed = await googleWorkspaceService.removeUserFromGroup(organizationId, user.email, group.external_id);
      if (!pushed.success) {
        throw new Error(`Google Workspace refused the change: ${pushed.error || 'no reason given'}. Nothing was changed.`);
      }
      googleWorkspace = 'removed';
    }

    await removeGroupMember({
      groupId: group.id,
      personId: user.id,
      actorId: actor,
      context: { actorType: actor ? 'account' : 'system', reason: 'bulk operation' },
    });

    logger.info('Group membership removed', { userId: user.id, groupId: group.id });
    return { person_id: user.id, group_id: group.id, action: 'removed', google_workspace: googleWorkspace };
  }

  /**
   * Get a bulk operation by ID
   */
  public async getBulkOperation(id: string): Promise<BulkOperation | null> {
    const result = await db.query('SELECT * FROM bulk_operations WHERE id = $1', [id]);
    return result.rows.length > 0 ? this.mapDatabaseRow(result.rows[0]) : null;
  }

  /**
   * Get bulk operations for an organization
   */
  public async getBulkOperations(
    organizationId: string,
    page: { limit: number; offset: number } = { limit: 50, offset: 0 }
  ): Promise<BulkOperation[]> {
    // Newest first; ties broken by id so pages never repeat or skip a row.
    const result = await db.query(`
      SELECT * FROM bulk_operations
      WHERE organization_id = $1
      ORDER BY created_at DESC, id
      LIMIT $2 OFFSET $3
    `, [organizationId, page.limit, page.offset]);

    return result.rows.map((row: any) => this.mapDatabaseRow(row));
  }

  /**
   * Update bulk operation status
   */
  private async updateBulkOperationStatus(
    id: string,
    status: string,
    additionalFields: any = {}
  ): Promise<void> {
    const updates: string[] = ['status = $2'];
    const values: any[] = [id, status];
    let paramIndex = 3;

    if (additionalFields.startedAt) {
      updates.push(`started_at = $${paramIndex++}`);
      values.push(additionalFields.startedAt);
    }
    if (additionalFields.completedAt) {
      updates.push(`completed_at = $${paramIndex++}`);
      values.push(additionalFields.completedAt);
    }
    if (additionalFields.errorMessage) {
      updates.push(`error_message = $${paramIndex++}`);
      values.push(additionalFields.errorMessage);
    }
    if (additionalFields.results) {
      updates.push(`results = $${paramIndex++}`);
      values.push(JSON.stringify(additionalFields.results));
    }

    await db.query(`
      UPDATE bulk_operations
      SET ${updates.join(', ')}
      WHERE id = $1
    `, values);
  }

  /**
   * Update progress
   */
  private async updateBulkOperationProgress(
    id: string,
    processedItems: number,
    successCount: number,
    failureCount: number
  ): Promise<void> {
    await db.query(`
      UPDATE bulk_operations
      SET processed_items = $2, success_count = $3, failure_count = $4
      WHERE id = $1
    `, [id, processedItems, successCount, failureCount]);
  }

  /**
   * Record a step of a bulk operation in the audit log ("bulk_operation.<verb>").
   */
  /**
   * A bulk operation's own rows (create, start, and complete or fail). Its
   * rows and its items' rows share the operation's id as their request id.
   */
  private async addAuditLog(
    organizationId: string,
    bulkOperationId: string,
    verb: 'create' | 'start' | 'complete' | 'fail',
    details: Record<string, unknown>,
    performedBy: string | null,
    outcome: 'success' | 'failure' | 'partial' = 'success',
    errorMessage?: string
  ): Promise<void> {
    await securityAudit.log({
      action: `bulk_operation.${verb}`,
      actionCategory: 'data',
      actorType: performedBy ? 'account' : 'system',
      actorId: performedBy || undefined,
      targetType: 'bulk_operation',
      targetId: bulkOperationId,
      organizationId,
      requestId: bulkOperationId,
      outcome,
      ...(errorMessage ? { errorMessage } : {}),
      changesAfter: details,
    });
  }

  /**
   * One row per item of a bulk operation: who it was about and how it went.
   * The fields changed are named, their values are not kept.
   */
  private async addItemAuditLog(
    operation: BulkOperation,
    item: any,
    outcome: 'success' | 'failure',
    errorMessage?: string
  ): Promise<void> {
    const subject = typeof item?.email === 'string' ? item.email
      : typeof item?.group_email === 'string' ? item.group_email : undefined;
    await securityAudit.log({
      action: `bulk_operation.${operation.operation_type}`,
      actionCategory: 'data',
      actorType: operation.created_by ? 'account' : 'system',
      actorId: operation.created_by || undefined,
      targetType: operation.operation_type.startsWith('group_') ? 'group' : 'person',
      targetIdentifier: subject,
      organizationId: operation.organization_id,
      requestId: operation.id,
      outcome,
      ...(errorMessage ? { errorMessage } : {}),
      changesAfter: {
        bulk_operation_id: operation.id,
        fields: item && typeof item === 'object' ? Object.keys(item).filter((k) => k !== 'email') : [],
      },
    });
  }

  /**
   * Map database row to BulkOperation object
   */
  private mapDatabaseRow(row: any): BulkOperation {
    return {
      id: row.id,
      organization_id: row.organization_id,
      operation_type: row.operation_type,
      operation_name: row.operation_name,
      status: row.status,
      total_items: row.total_items,
      processed_items: row.processed_items,
      success_count: row.success_count,
      failure_count: row.failure_count,
      input_data: row.input_data,
      results: row.results,
      error_message: row.error_message,
      created_by: row.created_by,
      created_at: row.created_at,
      started_at: row.started_at,
      completed_at: row.completed_at,
    };
  }

  // ===== TEMPLATE MANAGEMENT =====

  /**
   * Create a new template
   */
  public async createTemplate(params: {
    organizationId: string;
    name: string;
    description?: string;
    operationType: string;
    templateData: any;
    createdBy: string;
  }): Promise<any> {
    const { organizationId, name, description, operationType, templateData, createdBy } = params;

    try {
      const result = await db.query(`
        INSERT INTO bulk_operation_templates (
          organization_id,
          name,
          description,
          operation_type,
          template_data,
          created_by
        ) VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *
      `, [
        organizationId,
        name,
        description || null,
        operationType,
        JSON.stringify(templateData),
        createdBy,
      ]);

      logger.info('Template created', { templateId: result.rows[0].id, name });
      return this.mapTemplateRow(result.rows[0]);
    } catch (error: any) {
      logger.error('Failed to create template', { error: error.message });
      throw error;
    }
  }

  /**
   * Get templates for an organization
   */
  public async getTemplates(
    organizationId: string,
    page: { limit: number; offset: number } = { limit: 100, offset: 0 }
  ): Promise<any[]> {
    // Newest first; ties broken by id so pages never repeat or skip a row.
    const result = await db.query(`
      SELECT * FROM bulk_operation_templates
      WHERE organization_id = $1
      ORDER BY created_at DESC, id
      LIMIT $2 OFFSET $3
    `, [organizationId, page.limit, page.offset]);

    return result.rows.map((row: any) => this.mapTemplateRow(row));
  }

  /**
   * Get a single template
   */
  public async getTemplate(id: string): Promise<any | null> {
    const result = await db.query('SELECT * FROM bulk_operation_templates WHERE id = $1', [id]);
    return result.rows.length > 0 ? this.mapTemplateRow(result.rows[0]) : null;
  }

  /**
   * Update a template
   */
  public async updateTemplate(id: string, updates: {
    name?: string;
    description?: string;
    templateData?: any;
  }): Promise<any> {
    const updateFields: string[] = [];
    const values: any[] = [id];
    let paramIndex = 2;

    if (updates.name) {
      updateFields.push(`name = $${paramIndex++}`);
      values.push(updates.name);
    }
    if (updates.description !== undefined) {
      updateFields.push(`description = $${paramIndex++}`);
      values.push(updates.description);
    }
    if (updates.templateData) {
      updateFields.push(`template_data = $${paramIndex++}`);
      values.push(JSON.stringify(updates.templateData));
    }

    updateFields.push('updated_at = NOW()');

    const result = await db.query(`
      UPDATE bulk_operation_templates
      SET ${updateFields.join(', ')}
      WHERE id = $1
      RETURNING *
    `, values);

    if (result.rows.length === 0) {
      throw new Error('Template not found');
    }

    logger.info('Template updated', { templateId: id });
    return this.mapTemplateRow(result.rows[0]);
  }

  /**
   * Delete a template
   */
  public async deleteTemplate(id: string): Promise<void> {
    const result = await db.query('DELETE FROM bulk_operation_templates WHERE id = $1', [id]);

    if (result.rowCount === 0) {
      throw new Error('Template not found');
    }

    logger.info('Template deleted', { templateId: id });
  }

  /**
   * Map template database row
   */
  private mapTemplateRow(row: any): any {
    return {
      id: row.id,
      organization_id: row.organization_id,
      name: row.name,
      description: row.description,
      operation_type: row.operation_type,
      template_data: row.template_data,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  // ===== GOOGLE WORKSPACE BULK SYNC =====

  /**
   * Check if Google Workspace sync is enabled for the organization
   */
  private async isGoogleWorkspaceEnabled(organizationId: string): Promise<boolean> {
    try {
      const result = await db.query(`
        SELECT om.is_enabled
        FROM organization_modules om
        JOIN modules m ON m.id = om.module_id
        WHERE om.organization_id = $1 AND m.slug = 'google_workspace'
      `, [organizationId]);

      return result.rows.length > 0 && result.rows[0].is_enabled;
    } catch (error) {
      return false;
    }
  }

  /**
   * Process bulk user updates with Google Workspace sync
   * This updates users locally AND in Google Workspace
   */
  public async processBulkUserUpdatesWithSync(
    organizationId: string,
    items: any[],
    createdBy: string,
    progressCallback?: (processed: number, total: number, phase: string) => void
  ): Promise<{
    localResults: any[];
    gwResults: any[];
    successCount: number;
    failureCount: number;
  }> {
    const localResults: any[] = [];
    const gwResults: any[] = [];
    let successCount = 0;
    let failureCount = 0;

    // Phase 1: Update local database
    if (progressCallback) progressCallback(0, items.length, 'local');

    for (let i = 0; i < items.length; i++) {
      try {
        const result = await this.updateUser(items[i], organizationId, false, createdBy);
        localResults.push({ item: items[i], success: true, result });
        successCount++;
      } catch (error: any) {
        localResults.push({ item: items[i], success: false, error: error.message });
        failureCount++;
      }
      if (progressCallback) progressCallback(i + 1, items.length, 'local');
    }

    // Phase 2: Sync to Google Workspace (if enabled)
    const gwEnabled = await this.isGoogleWorkspaceEnabled(organizationId);
    if (gwEnabled) {
      if (progressCallback) progressCallback(0, items.length, 'google_workspace');

      // Build bulk update list for Google Workspace
      const gwUpdates: BulkUserUpdate[] = items.map(item => ({
        email: item.email,
        googleWorkspaceId: item.google_workspace_id,
        updates: {
          firstName: item.first_name,
          lastName: item.last_name,
          job_title_name: item.job_title_name,
          department: item.department,
          managerEmail: item.manager_email,
          organizationalUnit: item.organizational_unit,
        }
      }));

      const gwResult = await googleWorkspaceBatchService.bulkUpdateUsers(
        organizationId,
        gwUpdates,
        (processed, total) => {
          if (progressCallback) progressCallback(processed, total, 'google_workspace');
        }
      );

      gwResults.push(...gwResult.results);

      // Log the sync results
      logger.info('Google Workspace bulk sync completed', {
        organizationId,
        totalUsers: items.length,
        gwSuccess: gwResult.successCount,
        gwFailure: gwResult.failureCount,
      });
    }

    return {
      localResults,
      gwResults,
      successCount,
      failureCount,
    };
  }

  /**
   * Process bulk user suspensions with Google Workspace sync
   */
  public async processBulkSuspendWithSync(
    organizationId: string,
    userEmails: string[],
    createdBy: string,
    progressCallback?: (processed: number, total: number, phase: string) => void
  ): Promise<{
    localResults: any[];
    gwResults: any[];
    successCount: number;
    failureCount: number;
  }> {
    const localResults: any[] = [];
    const gwResults: any[] = [];
    let successCount = 0;
    let failureCount = 0;

    // Phase 1: Update local database
    if (progressCallback) progressCallback(0, userEmails.length, 'local');

    for (let i = 0; i < userEmails.length; i++) {
      try {
        const result = await this.suspendUser({ email: userEmails[i] }, organizationId, false, createdBy);
        localResults.push({ email: userEmails[i], success: true, result });
        successCount++;
      } catch (error: any) {
        localResults.push({ email: userEmails[i], success: false, error: error.message });
        failureCount++;
      }
      if (progressCallback) progressCallback(i + 1, userEmails.length, 'local');
    }

    // Phase 2: Sync to Google Workspace
    const gwEnabled = await this.isGoogleWorkspaceEnabled(organizationId);
    if (gwEnabled) {
      if (progressCallback) progressCallback(0, userEmails.length, 'google_workspace');

      const gwResult = await googleWorkspaceBatchService.bulkSuspendUsers(
        organizationId,
        userEmails,
        (processed, total) => {
          if (progressCallback) progressCallback(processed, total, 'google_workspace');
        }
      );

      gwResults.push(...gwResult.results);

      logger.info('Google Workspace bulk suspend completed', {
        organizationId,
        totalUsers: userEmails.length,
        gwSuccess: gwResult.successCount,
        gwFailure: gwResult.failureCount,
      });
    }

    return {
      localResults,
      gwResults,
      successCount,
      failureCount,
    };
  }

  /**
   * Process bulk OU moves with Google Workspace sync
   */
  public async processBulkMoveOUWithSync(
    organizationId: string,
    userEmails: string[],
    targetOU: string,
    createdBy: string,
    progressCallback?: (processed: number, total: number, phase: string) => void
  ): Promise<{
    localResults: any[];
    gwResults: any[];
    successCount: number;
    failureCount: number;
  }> {
    const localResults: any[] = [];
    const gwResults: any[] = [];
    let successCount = 0;
    let failureCount = 0;

    // Phase 1: Update local database
    if (progressCallback) progressCallback(0, userEmails.length, 'local');

    for (let i = 0; i < userEmails.length; i++) {
      try {
        const person = await this.findPerson(organizationId, userEmails[i]);
        await updatePerson(person.id, { organizational_unit: targetOU });

        localResults.push({ email: userEmails[i], success: true, result: { id: person.id, email: person.email } });
        successCount++;
      } catch (error: any) {
        localResults.push({ email: userEmails[i], success: false, error: error.message });
        failureCount++;
      }
      if (progressCallback) progressCallback(i + 1, userEmails.length, 'local');
    }

    // Phase 2: Sync to Google Workspace
    const gwEnabled = await this.isGoogleWorkspaceEnabled(organizationId);
    if (gwEnabled) {
      if (progressCallback) progressCallback(0, userEmails.length, 'google_workspace');

      const gwResult = await googleWorkspaceBatchService.bulkMoveToOU(
        organizationId,
        userEmails,
        targetOU,
        (processed, total) => {
          if (progressCallback) progressCallback(processed, total, 'google_workspace');
        }
      );

      gwResults.push(...gwResult.results);

      logger.info('Google Workspace bulk OU move completed', {
        organizationId,
        totalUsers: userEmails.length,
        targetOU,
        gwSuccess: gwResult.successCount,
        gwFailure: gwResult.failureCount,
      });
    }

    return {
      localResults,
      gwResults,
      successCount,
      failureCount,
    };
  }

  /**
   * Process bulk group membership operations with Google Workspace sync
   */
  public async processBulkGroupMembershipWithSync(
    organizationId: string,
    operations: Array<{
      person_email: string;
      group_id: string;
      operation: 'add' | 'remove';
    }>,
    createdBy: string,
    progressCallback?: (processed: number, total: number, phase: string) => void
  ): Promise<{
    localResults: any[];
    gwResults: any[];
    successCount: number;
    failureCount: number;
  }> {
    const localResults: any[] = [];
    const gwResults: any[] = [];
    let successCount = 0;
    let failureCount = 0;

    // Each row changes Google first when the group is a Google Workspace
    // group (see addGroupMember/removeGroupMember), so a row that Google
    // refuses fails and Helios is left unchanged.
    if (progressCallback) progressCallback(0, operations.length, 'local');

    for (let i = 0; i < operations.length; i++) {
      const op = operations[i];
      try {
        const result = op.operation === 'add'
          ? await this.addGroupMember({ person_email: op.person_email, group_id: op.group_id }, organizationId)
          : await this.removeGroupMember({ person_email: op.person_email, group_id: op.group_id }, organizationId);
        localResults.push({ ...op, success: true, result });
        if (result.google_workspace !== 'not linked') {
          gwResults.push({ group_id: op.group_id, person_email: op.person_email, operation: op.operation, success: true });
        }
        successCount++;
      } catch (error: any) {
        localResults.push({ ...op, success: false, error: error.message });
        failureCount++;
      }
      if (progressCallback) progressCallback(i + 1, operations.length, 'local');
    }

    return {
      localResults,
      gwResults,
      successCount,
      failureCount,
    };
  }

  /**
   * Get estimated time for a bulk operation
   */
  public estimateBulkOperationTime(
    itemCount: number,
    includeGoogleWorkspaceSync: boolean = false
  ): {
    local_estimate_seconds: number;
    gw_estimate_seconds: number;
    total_estimate_seconds: number;
    total_estimate_minutes: number;
  } {
    // Local operations: ~20ms per item
    const localEstimateSeconds = Math.ceil((itemCount * 20) / 1000);

    // Google Workspace sync estimate
    const gwEstimate = includeGoogleWorkspaceSync
      ? googleWorkspaceBatchService.estimateOperationTime(itemCount)
      : { estimatedSeconds: 0 };

    const totalEstimateSeconds = localEstimateSeconds + gwEstimate.estimatedSeconds;

    return {
      local_estimate_seconds: localEstimateSeconds,
      gw_estimate_seconds: gwEstimate.estimatedSeconds,
      total_estimate_seconds: totalEstimateSeconds,
      total_estimate_minutes: Math.ceil(totalEstimateSeconds / 60),
    };
  }
}

export const bulkOperationsService = new BulkOperationsService();
