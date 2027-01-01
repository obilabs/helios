/**
 * Scheduled Action Service
 *
 * Manages scheduled user lifecycle actions (onboarding, offboarding, etc.)
 * Includes queue management, execution, and retry logic.
 */

import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { deletePerson, restorePerson } from '../lib/person-store.js';
import { suspendAccount, reinstateAccount } from '../lib/accounts.js';
import { actionStored, REMOVED_ACCOUNTS_KEPT, RESTORED, stopAction, stopOffboardings } from '../lib/unfinished-offboardings.js';
import { endSessions } from '../lib/session-gate.js';
import { checkActionTarget, missingActionPermission } from '../lib/offboarding-target.js';
import { lifecycleLogService } from './lifecycle-log.service.js';
import { OFFBOARDING_CONFIG_NAMES, ONBOARDING_CONFIG_NAMES, retiredStoredName } from '../lib/lifecycle-names.js';
import { LifecycleStepStateError } from '../lib/lifecycle-step-error.js';
import { userOnboardingService } from './user-onboarding.service.js';
import { userOffboardingService } from './user-offboarding.service.js';
import {
  ScheduledUserAction,
  CreateScheduledActionDTO,
  UpdateScheduledActionDTO,
  ActionType,
  ActionStatus,
  OnboardingConfig,
  OffboardingConfig,
} from '../types/user-lifecycle.js';

interface ProcessResult {
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
}

/** How one execution ended. `notDone`: what a successful run reports it did not do. */
interface ExecOutcome {
  success: boolean;
  error?: string;
  refused?: boolean;
  /** Not a success, and not worth doing again: it is not retried. */
  final?: boolean;
  notDone?: string[];
}

/**
 * An onboarding or offboarding run's result as an outcome: a failed run's
 * messages are its error, as before; a successful run's are what it left
 * undone. A run that only lacked an account or a connection is not repeated:
 * what it could do is done, and the rest needs someone to act first. Nor is one
 * that says itself that doing it again would not help (`final`).
 */
function runOutcome(result: { success: boolean; errors: string[]; stepsFailed: string[]; notDone?: boolean; final?: boolean }): ExecOutcome {
  if (!result.success) {
    const final = !!result.final || !!result.notDone && result.stepsFailed.every((step) => step === 'resolve_account');
    return { success: false, final, error: result.errors.length > 0 ? result.errors.join('; ') : undefined };
  }
  return { success: true, notDone: result.errors };
}

/**
 * How a run of a process that stopped is told from one that is under way: the
 * process that runs an action writes to its row every minute, so `updated_at`
 * (set by the database at every write) is never this old while it runs.
 */
const ALIVE_EVERY_MS = 60_000;
const DEAD_AFTER_MINUTES = 10;
/** An offboarding left for longer is not taken up: what was wanted then may not be wanted now. */
const TOO_OLD_DAYS = 7;

const INTERRUPTED = 'Helios stopped while this was being carried out.';

class ScheduledActionService {
  /** The actions this process is carrying out: never dead, whatever their rows say. */
  private readonly underWay = new Set<string>();

  // ==========================================
  // ACTION CRUD OPERATIONS
  // ==========================================

  /**
   * Get all scheduled actions for an organization
   */
  async getActions(
    organizationId: string,
    options: {
      status?: ActionStatus;
      actionType?: ActionType;
      userId?: string;
      fromDate?: Date;
      toDate?: Date;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ actions: ScheduledUserAction[]; total: number }> {
    const {
      status,
      actionType,
      userId,
      fromDate,
      toDate,
      limit = 50,
      offset = 0,
    } = options;

    let whereClause = 'organization_id = $1';
    const values: (string | Date | number)[] = [organizationId];
    let paramIndex = 2;

    if (status) {
      whereClause += ` AND status = $${paramIndex}`;
      values.push(status);
      paramIndex++;
    }

    if (actionType) {
      whereClause += ` AND action_type = $${paramIndex}`;
      values.push(actionType);
      paramIndex++;
    }

    if (userId) {
      whereClause += ` AND user_id = $${paramIndex}`;
      values.push(userId);
      paramIndex++;
    }

    if (fromDate) {
      whereClause += ` AND scheduled_for >= $${paramIndex}`;
      values.push(fromDate);
      paramIndex++;
    }

    if (toDate) {
      whereClause += ` AND scheduled_for <= $${paramIndex}`;
      values.push(toDate);
      paramIndex++;
    }

    // Get count
    const countQuery = `SELECT COUNT(*) FROM scheduled_user_actions WHERE ${whereClause}`;
    const countResult = await db.query(countQuery, values);
    const total = parseInt(countResult.rows[0].count, 10);

    // Get data
    const dataQuery = `
      SELECT * FROM scheduled_user_actions
      WHERE ${whereClause}
      ORDER BY scheduled_for ASC, id
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;
    values.push(limit, offset);

    const result = await db.query(dataQuery, values);

    return {
      actions: result.rows.map((row: any) => this.mapRowToAction(row)),
      total,
    };
  }

  /**
   * Get a single scheduled action by ID.
   *
   * Always within one organization: an action from another organization
   * resolves as not found.
   */
  async getAction(id: string, organizationId: string): Promise<ScheduledUserAction | null> {
    const result = await db.query(
      'SELECT * FROM scheduled_user_actions WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    if (result.rows.length === 0) return null;
    return this.mapRowToAction(result.rows[0]);
  }

  /**
   * Get pending actions that are due for execution
   */
  async getPendingActions(
    organizationId?: string,
    limit: number = 10
  ): Promise<ScheduledUserAction[]> {
    let query = `
      SELECT * FROM scheduled_user_actions
      WHERE status = 'pending'
        AND scheduled_for <= NOW()
        AND (requires_approval = false OR approved_at IS NOT NULL)
    `;
    const values: (string | number)[] = [];
    let paramIndex = 1;

    if (organizationId) {
      query += ` AND organization_id = $${paramIndex}`;
      values.push(organizationId);
      paramIndex++;
    }

    // Check dependencies - only get actions whose dependencies are completed
    query += `
      AND (depends_on_action_id IS NULL OR EXISTS (
        SELECT 1 FROM scheduled_user_actions dep
        WHERE dep.id = scheduled_user_actions.depends_on_action_id
          AND dep.status = 'completed'
      ))
    `;

    query += ` ORDER BY scheduled_for ASC LIMIT $${paramIndex}`;
    values.push(limit);

    const result = await db.query(query, values);
    return result.rows.map((row: any) => this.mapRowToAction(row));
  }

  /**
   * Get actions pending approval
   */
  async getActionsPendingApproval(organizationId: string): Promise<ScheduledUserAction[]> {
    const query = `
      SELECT * FROM scheduled_user_actions
      WHERE organization_id = $1
        AND status = 'pending'
        AND requires_approval = true
        AND approved_at IS NULL
        AND rejected_at IS NULL
      ORDER BY scheduled_for ASC
    `;

    const result = await db.query(query, [organizationId]);
    return result.rows.map((row: any) => this.mapRowToAction(row));
  }

  /**
   * Schedule a new action
   */
  async scheduleAction(
    organizationId: string,
    dto: CreateScheduledActionDTO,
    createdBy?: string
  ): Promise<ScheduledUserAction> {
    // Build action config from template if provided
    let actionConfig = dto.config_overrides || {};

    if (dto.action_type === 'onboard' && dto.onboarding_template_id) {
      const template = await userOnboardingService.getTemplate(dto.onboarding_template_id);
      if (template) {
        // The stored config names the person the new person reports to
        // `reports_to_id` and the job title `job_title_name`, the names the
        // executor reads; the template's own fields are `default_manager_id`
        // and `default_job_title`. The admin's choices (the overrides) win.
        const {
          default_manager_id: templateReportsTo,
          default_job_title: templateJobTitle,
          ...templateConfig
        } = template;
        actionConfig = {
          ...templateConfig,
          reports_to_id: templateReportsTo ?? undefined,
          job_title_name: templateJobTitle || undefined,
          ...actionConfig,
        };
      }
    } else if (dto.action_type === 'offboard' && dto.offboarding_template_id) {
      const template = await userOffboardingService.getTemplate(dto.offboarding_template_id);
      if (template) {
        actionConfig = {
          ...template,
          ...actionConfig,
        };
      }
    }

    const query = `
      INSERT INTO scheduled_user_actions (
        organization_id,
        user_id,
        target_email,
        target_first_name,
        target_last_name,
        target_personal_email,
        action_type,
        onboarding_template_id,
        offboarding_template_id,
        action_config,
        config_overrides,
        scheduled_for,
        is_recurring,
        recurrence_interval,
        recurrence_until,
        requires_approval,
        depends_on_action_id,
        created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
      RETURNING *
    `;

    const scheduledFor = typeof dto.scheduled_for === 'string'
      ? new Date(dto.scheduled_for)
      : dto.scheduled_for;

    const recurrenceUntil = dto.recurrence_until
      ? typeof dto.recurrence_until === 'string'
        ? new Date(dto.recurrence_until)
        : dto.recurrence_until
      : null;

    // An action on an existing user (an offboard, say) arrives with only the
    // user id. Store who it is for as well, so the list can show a name instead
    // of a blank row, and still can after the account is gone.
    const target = {
      email: dto.target_email || null,
      firstName: dto.target_first_name || null,
      lastName: dto.target_last_name || null,
    };
    if (dto.person_id && (!target.email || !target.firstName || !target.lastName)) {
      const found = await db.query(
        'SELECT email, first_name, last_name FROM person_directory WHERE id = $1 AND organization_id = $2',
        [dto.person_id, organizationId]
      );
      const user = found.rows[0];
      if (user) {
        target.email = target.email || user.email || null;
        target.firstName = target.firstName || user.first_name || null;
        target.lastName = target.lastName || user.last_name || null;
      }
    }

    const values = [
      organizationId,
      dto.person_id || null,
      target.email,
      target.firstName,
      target.lastName,
      dto.target_personal_email || null,
      dto.action_type,
      dto.onboarding_template_id || null,
      dto.offboarding_template_id || null,
      JSON.stringify(actionConfig),
      JSON.stringify(dto.config_overrides || {}),
      scheduledFor,
      dto.is_recurring || false,
      dto.recurrence_interval || null,
      recurrenceUntil,
      dto.requires_approval || false,
      dto.depends_on_action_id || null,
      createdBy || null,
    ];

    const result = await db.query(query, values);
    return this.mapRowToAction(result.rows[0]);
  }

  /**
   * Update a scheduled action
   */
  async updateAction(
    id: string,
    dto: UpdateScheduledActionDTO,
    organizationId: string
  ): Promise<ScheduledUserAction | null> {
    const action = await this.getAction(id, organizationId);
    if (!action) return null;

    // Can only update pending actions
    if (action.status !== 'pending') {
      throw new LifecycleStepStateError('invalid_state', 'Can only update pending actions', action.status);
    }

    const updates: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    if (dto.scheduled_for !== undefined) {
      updates.push(`scheduled_for = $${paramIndex}`);
      values.push(
        typeof dto.scheduled_for === 'string'
          ? new Date(dto.scheduled_for)
          : dto.scheduled_for
      );
      paramIndex++;
    }

    if (dto.config_overrides !== undefined) {
      updates.push(`config_overrides = $${paramIndex}`);
      values.push(JSON.stringify(dto.config_overrides));
      paramIndex++;

      // Merge with action_config
      const newConfig = {
        ...action.action_config,
        ...dto.config_overrides,
      };
      updates.push(`action_config = $${paramIndex}`);
      values.push(JSON.stringify(newConfig));
      paramIndex++;
    }

    if (dto.requires_approval !== undefined) {
      updates.push(`requires_approval = $${paramIndex}`);
      values.push(dto.requires_approval);
      paramIndex++;
    }

    if (dto.approval_notes !== undefined) {
      updates.push(`approval_notes = $${paramIndex}`);
      values.push(dto.approval_notes);
      paramIndex++;
    }

    if (updates.length === 0) return action;

    values.push(id);
    const query = `
      UPDATE scheduled_user_actions
      SET ${updates.join(', ')}
      WHERE id = $${paramIndex}
      RETURNING *
    `;

    const result = await db.query(query, values);
    return this.mapRowToAction(result.rows[0]);
  }

  /**
   * Approve a scheduled action
   */
  async approveAction(
    id: string,
    approvedBy: string,
    notes: string | undefined,
    organizationId: string
  ): Promise<ScheduledUserAction | null> {
    const action = await this.getAction(id, organizationId);
    if (!action) return null;

    if (action.status !== 'pending') {
      throw new LifecycleStepStateError('invalid_state', 'Can only approve pending actions', action.status);
    }

    if (!action.requires_approval) {
      throw new LifecycleStepStateError('invalid_state', 'This action does not require approval', action.status);
    }

    if (action.approved_at) {
      throw new LifecycleStepStateError('invalid_state', 'Action has already been approved', action.status);
    }

    const query = `
      UPDATE scheduled_user_actions
      SET approved_by = $1, approved_at = NOW(), approval_notes = $2
      WHERE id = $3
      RETURNING *
    `;

    const result = await db.query(query, [approvedBy, notes || null, id]);
    return this.mapRowToAction(result.rows[0]);
  }

  /**
   * Reject a scheduled action
   */
  async rejectAction(
    id: string,
    rejectedBy: string,
    reason: string,
    organizationId: string
  ): Promise<ScheduledUserAction | null> {
    const action = await this.getAction(id, organizationId);
    if (!action) return null;

    if (action.status !== 'pending') {
      throw new LifecycleStepStateError('invalid_state', 'Can only reject pending actions', action.status);
    }

    const query = `
      UPDATE scheduled_user_actions
      SET status = 'cancelled',
          rejected_by = $1,
          rejected_at = NOW(),
          rejection_reason = $2
      WHERE id = $3
      RETURNING *
    `;

    const result = await db.query(query, [rejectedBy, reason, id]);
    return this.mapRowToAction(result.rows[0]);
  }

  /**
   * Cancel a scheduled action. An offboarding that has begun too: it stops
   * before it suspends or deletes, and what it has done stays.
   */
  async cancelAction(
    id: string,
    cancelledBy: string,
    reason: string | undefined,
    organizationId: string
  ): Promise<ScheduledUserAction | null> {
    const action = await this.getAction(id, organizationId);
    if (!action) return null;

    const refuse = (status: string) =>
      new LifecycleStepStateError('invalid_state', 'Can only cancel pending actions, and offboardings that are in progress', status);
    if (action.status !== 'pending' && !(action.status === 'in_progress' && action.action_type === 'offboard')) {
      throw refuse(action.status);
    }
    if (!stopAction(id)) {
      throw new LifecycleStepStateError('invalid_state', 'This offboarding has already sent the deletion of an account, so it can no longer be cancelled. It does nothing more after that; its log says how it went.', action.status);
    }

    const query = `
      UPDATE scheduled_user_actions
      SET status = 'cancelled',
          cancelled_by = $1,
          cancelled_at = NOW(),
          cancellation_reason = $2
      WHERE id = $3 AND status IN ('pending', 'in_progress')
      RETURNING *
    `;

    const result = await db.query(query, [cancelledBy, reason || null, id]);
    if (!result.rows[0]) throw refuse('completed');
    return this.mapRowToAction(result.rows[0]);
  }

  // ==========================================
  // ACTION EXECUTION
  // ==========================================

  /**
   * Process pending actions that are due
   */
  async processPendingActions(limit: number = 10): Promise<ProcessResult> {
    const result: ProcessResult = {
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
    };

    const pendingActions = await this.getPendingActions(undefined, limit);

    for (const action of pendingActions) {
      result.processed++;

      try {
        // Mark as in progress. Cancelled since the list was read: not run.
        if (!(await this.updateStatus(action.id, 'in_progress'))) {
          result.skipped++;
          continue;
        }

        // Execute based on action type
        const execResult = await this.whileAlive(action.id, () => this.executeAction(action));
        await this.recordOutcome(action, execResult);
        if (execResult.success) result.succeeded++;
        else result.failed++;
        // A refused action stays failed, with its reason: the next run of a
        // recurring one would be refused too.
        if (execResult.refused) continue;

        // Handle recurring actions
        if (action.is_recurring && action.recurrence_interval) {
          await this.scheduleNextRecurrence(action);
        }

      } catch (error: any) {
        logger.error('Error processing action', {
          actionId: action.id,
          error: error.message,
        });

        if (action.retry_count < action.max_retries) {
          await this.scheduleRetry(action);
        } else {
          await this.updateStatus(action.id, 'failed', error.message);
        }
        result.failed++;
      } finally {
        actionStored(action.id);
      }
    }

    return result;
  }

  /** Runs the work, and keeps the row of the action fresh meanwhile (`recoverInterrupted`). */
  private async whileAlive<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.underWay.add(id);
    const beat = setInterval(() => {
      db.query(`UPDATE scheduled_user_actions SET updated_at = now() WHERE id = $1 AND status = 'in_progress'`, [id])
        .catch((error: any) => logger.warn('Could not mark a running action as alive', { actionId: id, error: error?.message }));
    }, ALIVE_EVERY_MS);
    beat.unref();
    try {
      return await work();
    } finally {
      clearInterval(beat);
      this.underWay.delete(id);
    }
  }

  /**
   * Takes up the actions a stopped process left in progress. An offboarding
   * goes on as its next try, which skips the steps its log has as done
   * (user-offboarding.service `earlierTries`) and asks the target rule again.
   * Any other kind, one without tries left, and one nobody wrote to for a week, is
   * failed: what it did is in its log, and it is scheduled again by hand. Returns
   * how many there were.
   */
  async recoverInterrupted(): Promise<number> {
    const goesOn = `action_type = 'offboard' AND retry_count < max_retries AND updated_at > now() - interval '${TOO_OLD_DAYS} days'`;
    const { rows } = await db.query(
      `UPDATE scheduled_user_actions
          SET status = CASE WHEN ${goesOn} THEN 'pending' ELSE 'failed' END,
              retry_count = retry_count + CASE WHEN ${goesOn} THEN 1 ELSE 0 END,
              started_at = NULL,
              error_message = CASE WHEN ${goesOn} THEN error_message WHEN updated_at > now() - interval '${TOO_OLD_DAYS} days' THEN $2 ELSE $4 END
        WHERE status = 'in_progress' AND updated_at < now() - $1 * interval '1 minute' AND NOT (id = ANY($3::uuid[]))
        RETURNING id, organization_id, action_type, user_id, target_email, status, error_message`,
      [DEAD_AFTER_MINUTES, `${INTERRUPTED} See its log for what was done, then schedule it again.`, [...this.underWay],
        `${INTERRUPTED} That was more than ${TOO_OLD_DAYS} days ago, so it was not taken up again. See its log for what was done, then schedule it again if it is still wanted.`],
    );
    for (const row of rows) {
      logger.warn('A scheduled action was left in progress', { actionId: row.id, actionType: row.action_type, now: row.status });
      await lifecycleLogService.logWarning(row.organization_id, row.action_type, 'interrupted',
        row.status === 'pending' ? `${INTERRUPTED} It goes on with what is not done yet.` : row.error_message,
        { actionId: row.id, userId: row.user_id ?? undefined, userEmail: row.target_email ?? undefined, triggeredBy: 'system' });
    }
    return rows.length;
  }

  /**
   * Store how a run ended. A run that succeeded but left things undone (a
   * group setting Google did not take, say) is completed, with those lines
   * kept in error_message so the action shows them as "Not done by this run",
   * as the run-now screen does. A failure is retried or marked failed, as
   * before.
   */
  private async recordOutcome(action: ScheduledUserAction, execResult: ExecOutcome): Promise<void> {
    if (execResult.success) {
      const notDone = execResult.notDone ?? [];
      await this.updateStatus(action.id, 'completed', notDone.length ? notDone.join('\n') : undefined);
      return;
    }
    // A refusal is final: retrying would not change it.
    if (execResult.refused) {
      await this.recordRefusal(action, execResult.error ?? 'Refused');
      return;
    }
    if (!execResult.final && action.retry_count < action.max_retries) {
      await this.scheduleRetry(action);
    } else {
      await this.updateStatus(action.id, 'failed', execResult.error);
    }
  }

  /** A refused action: failed with its reason, and a line in the lifecycle log. */
  private async recordRefusal(action: ScheduledUserAction, reason: string): Promise<void> {
    await this.updateStatus(action.id, 'failed', reason);
    logger.warn('Scheduled action refused', { actionId: action.id, actionType: action.action_type, reason });
    try {
      await lifecycleLogService.logFailure(action.organization_id, action.action_type, 'validate_config', reason, {
        actionId: action.id,
        userId: action.person_id ?? undefined,
        userEmail: action.target_email ?? undefined,
        triggeredBy: 'system',
      });
    } catch (error: any) {
      // The action already says why; a missing log line must not run it again.
      logger.error('Could not log a refused action', { actionId: action.id, error: error?.message });
    }
  }

  /**
   * Execute a single action
   */
  private async executeAction(
    action: ScheduledUserAction
  ): Promise<ExecOutcome> {
    // The target rule again, as the person who scheduled it: who the target
    // is (an owner, the last administrator) may have changed since, and the
    // stored settings may name someone else than the action does. Then the
    // permission, which they may have lost since.
    if (!action.created_by) {
      return { success: false, refused: true, error: 'Nobody scheduled this action, so there is no one to act as.' };
    }
    const d = await checkActionTarget(action.created_by, action);
    if (!d.ok) return { success: false, refused: true, error: d.error };
    const missing = await missingActionPermission(action.created_by, action.action_type);
    if (missing) {
      return { success: false, refused: true, error: `The person who scheduled this no longer holds ${missing}. Nothing was done.` };
    }

    // Settings stored by an earlier build have names this one does not read.
    // Running without them would do part of what was asked: refuse, for good.
    const oldName = action.action_type === 'onboard'
      ? retiredStoredName(action.action_config, ONBOARDING_CONFIG_NAMES)
      : action.action_type === 'offboard' ? retiredStoredName(action.config_overrides, OFFBOARDING_CONFIG_NAMES) : null;
    if (oldName) {
      return { success: false, refused: true, error: `This action was scheduled by an earlier build of Helios, and its settings use ${oldName}, which is no longer read. Nothing was done. Schedule it again.` };
    }

    switch (action.action_type) {
      case 'onboard':
        return this.executeOnboarding(action);

      case 'offboard':
        return this.executeOffboarding(action);

      case 'suspend':
        return this.executeSuspend(action);

      case 'unsuspend':
        return this.executeUnsuspend(action);

      case 'delete':
        return this.executeDelete(action);

      case 'restore':
        return this.executeRestore(action);

      default:
        return {
          success: false,
          error: `Unknown action type: ${action.action_type}`,
        };
    }
  }

  private async executeOnboarding(
    action: ScheduledUserAction
  ): Promise<ExecOutcome> {
    if (!action.target_email || !action.target_first_name || !action.target_last_name) {
      return {
        success: false,
        error: 'Missing required user details for onboarding',
      };
    }

    // The stored config uses OnboardingConfig's names (scheduleAction above).
    const config = action.action_config as Partial<OnboardingConfig>;

    const result = await userOnboardingService.executeOnboarding(
      action.organization_id,
      {
        email: action.target_email,
        first_name: action.target_first_name,
        last_name: action.target_last_name,
        personal_email: action.target_personal_email || undefined,
        job_title_name: config.job_title_name,
        reports_to_id: config.reports_to_id,
        department_id: config.department_id,
        google_license_sku: config.google_license_sku,
        google_org_unit_path: config.google_org_unit_path,
        google_services: config.google_services,
        group_ids: config.group_ids || [],
        shared_drive_access: config.shared_drive_access || [],
        calendar_subscriptions: config.calendar_subscriptions || [],
        signature_template_id: config.signature_template_id,
        send_welcome_email: config.send_welcome_email ?? true,
        welcome_email_subject: config.welcome_email_subject,
        welcome_email_body: config.welcome_email_body,
      },
      {
        actionId: action.id,
        triggeredBy: 'system',
      }
    );

    // Update action with user ID if created
    if (result.userId) {
      await db.query(
        'UPDATE scheduled_user_actions SET user_id = $1 WHERE id = $2',
        [result.userId, action.id]
      );
    }

    return runOutcome(result);
  }

  private async executeOffboarding(
    action: ScheduledUserAction
  ): Promise<ExecOutcome> {
    if (!action.person_id) {
      return {
        success: false,
        error: 'User ID is required for offboarding',
      };
    }
    // Deleted since: another try would not find it either.
    if (!action.offboarding_template_id) {
      return {
        success: false, refused: true,
        error: 'The template this offboarding was scheduled with no longer exists, so it cannot run. Schedule it again with another template.',
      };
    }

    const result = await userOffboardingService.executeFromTemplate(
      action.organization_id,
      action.offboarding_template_id,
      action.person_id,
      {
        actionId: action.id,
        triggeredBy: 'system',
        actsFor: action.created_by,
        configOverrides: action.config_overrides as Partial<OffboardingConfig>,
        recurredAt: action.last_recurrence_at,
        attempt: action.retry_count,
      }
    );

    return runOutcome(result);
  }

  private async executeSuspend(
    action: ScheduledUserAction
  ): Promise<{ success: boolean; error?: string }> {
    // Get user email
    if (!action.person_id) {
      return { success: false, error: 'User ID required' };
    }

    const userResult = await db.query(
      'SELECT email FROM person_directory WHERE id = $1',
      [action.person_id]
    );

    if (userResult.rows.length === 0) {
      return { success: false, error: 'User not found' };
    }

    const userEmail = userResult.rows[0].email;

    // Suspend the Helios account (a person without one has nothing to suspend)
    // and end its live sessions.
    if (await suspendAccount(action.person_id, action.created_by ?? null, 'scheduled_suspension')) {
      await endSessions(action.person_id);
    }

    await lifecycleLogService.logSuccess(
      action.organization_id,
      'suspend',
      'suspend_account',
      {
        actionId: action.id,
        userId: action.person_id,
        userEmail,
      }
    );

    return { success: true };
  }

  private async executeUnsuspend(
    action: ScheduledUserAction
  ): Promise<{ success: boolean; error?: string }> {
    if (!action.person_id) {
      return { success: false, error: 'User ID required' };
    }

    await reinstateAccount(action.person_id, { by: action.created_by, asked: true });

    await lifecycleLogService.logSuccess(
      action.organization_id,
      'unsuspend',
      'unsuspend_account',
      {
        actionId: action.id,
        userId: action.person_id,
      }
    );

    return { success: true };
  }

  private async executeDelete(
    action: ScheduledUserAction
  ): Promise<{ success: boolean; error?: string }> {
    if (!action.person_id) {
      return { success: false, error: 'User ID required' };
    }

    // Soft delete - mark as deleted instead of removing
    // Deleting suspends the account, ends its sessions and unlinks its Google sign-in.
    // Google is not touched, so neither may an offboarding touch it later.
    const personId = action.person_id;
    await db.inTransaction(async () => {
      await deletePerson(personId, action.created_by ?? null, null);
      await stopOffboardings(personId, { reason: REMOVED_ACCOUNTS_KEPT, by: action.created_by, notBegun: true });
    });

    await lifecycleLogService.logSuccess(
      action.organization_id,
      'delete',
      'delete_account',
      {
        actionId: action.id,
        userId: action.person_id,
      }
    );

    return { success: true };
  }

  private async executeRestore(
    action: ScheduledUserAction
  ): Promise<{ success: boolean; error?: string }> {
    if (!action.person_id) {
      return { success: false, error: 'User ID required' };
    }

    const personId = action.person_id;
    await db.inTransaction(async () => {
      if (await restorePerson(personId, action.created_by ?? null)) {
        await stopOffboardings(personId, { reason: RESTORED, by: action.created_by });
      }
    });

    await lifecycleLogService.logSuccess(
      action.organization_id,
      'restore',
      'restore_account',
      {
        actionId: action.id,
        userId: action.person_id,
      }
    );

    return { success: true };
  }

  // ==========================================
  // HELPER METHODS
  // ==========================================

  /** False when the action was cancelled in the meantime: it stays cancelled. */
  private async updateStatus(
    id: string,
    status: ActionStatus,
    errorMessage?: string
  ): Promise<boolean> {
    const updates = ['status = $1'];
    const values: (string | null)[] = [status];
    let paramIndex = 2;

    if (errorMessage) {
      updates.push(`error_message = $${paramIndex}`);
      values.push(errorMessage);
      paramIndex++;
    }

    values.push(id);
    const r = await db.query(
      `UPDATE scheduled_user_actions SET ${updates.join(', ')} WHERE id = $${paramIndex} AND status <> 'cancelled'`,
      values
    );
    return r?.rowCount !== 0;
  }

  private async scheduleRetry(action: ScheduledUserAction): Promise<void> {
    // Exponential backoff: 5 min, 15 min, 45 min, etc.
    const delayMinutes = Math.pow(3, action.retry_count) * 5;
    const nextRetryAt = new Date(Date.now() + delayMinutes * 60 * 1000);

    await db.query(`
      UPDATE scheduled_user_actions
      SET status = 'pending',
          retry_count = retry_count + 1,
          next_retry_at = $1,
          started_at = NULL
      WHERE id = $2 AND status <> 'cancelled'
    `, [nextRetryAt, action.id]);

    logger.info('Scheduled retry', {
      actionId: action.id,
      retryCount: action.retry_count + 1,
      nextRetryAt,
    });
  }

  private async scheduleNextRecurrence(action: ScheduledUserAction): Promise<void> {
    if (!action.recurrence_interval) return;

    // Calculate next scheduled time
    let nextScheduled = new Date(action.scheduled_for);
    switch (action.recurrence_interval) {
      case 'daily':
        nextScheduled.setDate(nextScheduled.getDate() + 1);
        break;
      case 'weekly':
        nextScheduled.setDate(nextScheduled.getDate() + 7);
        break;
      case 'monthly':
        nextScheduled.setMonth(nextScheduled.getMonth() + 1);
        break;
    }

    // Check if past recurrence end date
    if (action.recurrence_until && nextScheduled > new Date(action.recurrence_until)) {
      logger.info('Recurrence ended', { actionId: action.id });
      return;
    }

    // Update with next scheduled time
    await db.query(`
      UPDATE scheduled_user_actions
      SET scheduled_for = $1,
          status = 'pending',
          started_at = NULL,
          completed_at = NULL,
          last_recurrence_at = NOW()
      WHERE id = $2 AND status <> 'cancelled'
    `, [nextScheduled, action.id]);

    logger.info('Scheduled next recurrence', {
      actionId: action.id,
      nextScheduled,
    });
  }

  // ==========================================
  // ROW MAPPING
  // ==========================================

  private mapRowToAction(row: any): ScheduledUserAction {
    return {
      id: row.id,
      organization_id: row.organization_id,

      // Target user
      person_id: row.user_id,
      target_email: row.target_email,
      target_first_name: row.target_first_name,
      target_last_name: row.target_last_name,
      target_personal_email: row.target_personal_email,

      // Action
      action_type: row.action_type,
      onboarding_template_id: row.onboarding_template_id,
      offboarding_template_id: row.offboarding_template_id,
      action_config: row.action_config || {},
      config_overrides: row.config_overrides || {},

      // Schedule
      scheduled_for: new Date(row.scheduled_for),
      is_recurring: row.is_recurring,
      recurrence_interval: row.recurrence_interval,
      recurrence_until: row.recurrence_until ? new Date(row.recurrence_until) : null,
      last_recurrence_at: row.last_recurrence_at ? new Date(row.last_recurrence_at) : null,

      // Status
      status: row.status,
      started_at: row.started_at ? new Date(row.started_at) : null,
      completed_at: row.completed_at ? new Date(row.completed_at) : null,
      total_steps: row.total_steps,
      completed_steps: row.completed_steps,
      current_step: row.current_step,

      // Error
      error_message: row.error_message,
      error_details: row.error_details,
      retry_count: row.retry_count,
      max_retries: row.max_retries,
      next_retry_at: row.next_retry_at ? new Date(row.next_retry_at) : null,

      // Approval
      requires_approval: row.requires_approval,
      approved_by: row.approved_by,
      approved_at: row.approved_at ? new Date(row.approved_at) : null,
      approval_notes: row.approval_notes,
      rejected_by: row.rejected_by,
      rejected_at: row.rejected_at ? new Date(row.rejected_at) : null,
      rejection_reason: row.rejection_reason,

      // Dependencies
      depends_on_action_id: row.depends_on_action_id,

      // Audit
      created_by: row.created_by,
      created_at: new Date(row.created_at),
      updated_at: new Date(row.updated_at),
      cancelled_by: row.cancelled_by,
      cancelled_at: row.cancelled_at ? new Date(row.cancelled_at) : null,
      cancellation_reason: row.cancellation_reason,
    };
  }
}

export const scheduledActionService = new ScheduledActionService();
export default scheduledActionService;
