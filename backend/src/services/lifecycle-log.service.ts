/**
 * Lifecycle Log Service
 *
 * Provides detailed logging for all user lifecycle operations.
 * Used by UserOnboardingService and UserOffboardingService.
 */

import { db } from '../database/connection.js';
import {
  UserLifecycleLog,
  CreateLifecycleLogDTO,
  ActionType,
  LogStatus,
  TriggeredBy,
  LifecycleActivityFeedItem,
  ActionSummary,
} from '../types/user-lifecycle.js';

class LifecycleLogService {
  /**
   * Create a lifecycle log entry
   */
  async createLog(organizationId: string, dto: CreateLifecycleLogDTO): Promise<UserLifecycleLog> {
    const query = `
      INSERT INTO user_lifecycle_logs (
        organization_id,
        action_id,
        user_id,
        user_email,
        action_type,
        action_step,
        step_description,
        step_order,
        status,
        duration_ms,
        details,
        api_request,
        api_response,
        target_resource_type,
        target_resource_id,
        target_resource_name,
        error_message,
        error_code,
        error_details,
        is_retry,
        retry_attempt,
        triggered_by,
        triggered_by_user_id,
        ip_address,
        user_agent
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
      RETURNING *
    `;

    const values = [
      organizationId,
      dto.actionId || null,
      dto.userId || null,
      dto.userEmail || null,
      dto.actionType,
      dto.actionStep,
      dto.stepDescription || null,
      dto.stepOrder || 0,
      dto.status,
      dto.durationMs || null,
      JSON.stringify({ ...dto.runDetails, ...dto.details }),
      dto.apiRequest ? JSON.stringify(dto.apiRequest) : null,
      dto.apiResponse ? JSON.stringify(dto.apiResponse) : null,
      dto.targetResourceType || null,
      dto.targetResourceId || null,
      dto.targetResourceName || null,
      dto.errorMessage || null,
      dto.errorCode || null,
      dto.errorDetails ? JSON.stringify(dto.errorDetails) : null,
      dto.isRetry || false,
      dto.retryAttempt || 0,
      dto.triggeredBy || 'system',
      dto.triggeredByUserId || null,
      dto.ipAddress || null,
      dto.userAgent || null,
    ];

    const result = await db.query(query, values);
    return this.mapRowToLog(result.rows[0]);
  }

  /**
   * Log a successful step
   */
  async logSuccess(
    organizationId: string,
    actionType: ActionType,
    actionStep: string,
    options: {
      actionId?: string;
      userId?: string;
      userEmail?: string;
      stepDescription?: string;
      stepOrder?: number;
      durationMs?: number;
      details?: Record<string, unknown>;
      targetResourceType?: string;
      targetResourceId?: string;
      targetResourceName?: string;
      triggeredBy?: TriggeredBy;
      triggeredByUserId?: string;
    } = {}
  ): Promise<UserLifecycleLog> {
    return this.createLog(organizationId, {
      actionType,
      actionStep,
      status: 'success',
      ...options,
    });
  }

  /**
   * Log a failed step
   */
  async logFailure(
    organizationId: string,
    actionType: ActionType,
    actionStep: string,
    error: Error | string,
    options: {
      actionId?: string;
      userId?: string;
      userEmail?: string;
      stepDescription?: string;
      stepOrder?: number;
      durationMs?: number;
      details?: Record<string, unknown>;
      errorCode?: string;
      errorDetails?: Record<string, unknown>;
      targetResourceType?: string;
      targetResourceId?: string;
      targetResourceName?: string;
      triggeredBy?: TriggeredBy;
      triggeredByUserId?: string;
      isRetry?: boolean;
      retryAttempt?: number;
    } = {}
  ): Promise<UserLifecycleLog> {
    const errorMessage = error instanceof Error ? error.message : error;
    return this.createLog(organizationId, {
      actionType,
      actionStep,
      status: 'failed',
      errorMessage,
      ...options,
    });
  }

  /**
   * Settle a step whose record was written before it finished (status
   * 'pending'): the same row takes the final status, message, details and
   * duration, so the timeline shows one row for the step.
   */
  async updateLog(
    organizationId: string,
    id: string,
    update: { status: LogStatus; errorMessage?: string | null; details?: Record<string, unknown>; durationMs?: number; stepOrder?: number },
  ): Promise<UserLifecycleLog | null> {
    const result = await db.query(
      `UPDATE user_lifecycle_logs
          SET status = $3,
              error_message = $4,
              details = COALESCE($5::jsonb, details),
              duration_ms = COALESCE($6, duration_ms),
              step_order = COALESCE($7, step_order)
        WHERE organization_id = $1 AND id = $2
        RETURNING *`,
      [
        organizationId,
        id,
        update.status,
        update.errorMessage ?? null,
        update.details ? JSON.stringify(update.details) : null,
        update.durationMs ?? null,
        update.stepOrder ?? null,
      ],
    );
    return result.rows[0] ? this.mapRowToLog(result.rows[0]) : null;
  }

  /**
   * Log a step that was done but left something undone (a setting Google did
   * not take, say). `message` says what, in words the admin can act on; the
   * timeline shows it under the step.
   */
  async logWarning(
    organizationId: string,
    actionType: ActionType,
    actionStep: string,
    message: string,
    options: {
      actionId?: string;
      userId?: string;
      userEmail?: string;
      stepDescription?: string;
      stepOrder?: number;
      durationMs?: number;
      details?: Record<string, unknown>;
      triggeredBy?: TriggeredBy;
      triggeredByUserId?: string;
    } = {}
  ): Promise<UserLifecycleLog> {
    return this.createLog(organizationId, {
      actionType,
      actionStep,
      status: 'warning',
      errorMessage: message,
      ...options,
    });
  }

  /**
   * Log a skipped step
   */
  async logSkipped(
    organizationId: string,
    actionType: ActionType,
    actionStep: string,
    reason: string,
    options: {
      actionId?: string;
      userId?: string;
      userEmail?: string;
      stepOrder?: number;
      triggeredBy?: TriggeredBy;
      triggeredByUserId?: string;
    } = {}
  ): Promise<UserLifecycleLog> {
    return this.createLog(organizationId, {
      actionType,
      actionStep,
      status: 'skipped',
      stepDescription: reason,
      ...options,
    });
  }

  /**
   * Simple log method for lifecycle events
   * Used for request/task status changes
   */
  async log(options: {
    organizationId: string;
    userId?: string | null;
    action: string;
    details?: Record<string, unknown>;
    performedBy?: string | null;
  }): Promise<void> {
    try {
      await this.createLog(options.organizationId, {
        actionType: 'manual' as ActionType,
        actionStep: options.action,
        status: 'success',
        userId: options.userId || undefined,
        details: options.details,
        triggeredByUserId: options.performedBy || undefined,
      });
    } catch (error) {
      // Don't throw - logging failures shouldn't break the main operation
      console.error('Failed to create lifecycle log:', error);
    }
  }

  /**
   * Get logs for a specific action
   */
  async getLogsForAction(actionId: string, organizationId: string): Promise<UserLifecycleLog[]> {
    const query = `
      SELECT * FROM user_lifecycle_logs
      WHERE action_id = $1 AND organization_id = $2
      ORDER BY step_order ASC, executed_at ASC, id
    `;

    const result = await db.query(query, [actionId, organizationId]);
    return result.rows.map((row: any) => this.mapRowToLog(row));
  }

  /**
   * Get logs for a specific user
   */
  async getLogsForUser(
    organizationId: string,
    userId: string,
    options: {
      limit?: number;
      offset?: number;
      actionType?: ActionType;
    } = {}
  ): Promise<{ logs: UserLifecycleLog[]; total: number }> {
    const { limit = 50, offset = 0, actionType } = options;

    let whereClause = 'organization_id = $1 AND user_id = $2';
    const values: (string | number)[] = [organizationId, userId];
    let paramIndex = 3;

    if (actionType) {
      whereClause += ` AND action_type = $${paramIndex}`;
      values.push(actionType);
      paramIndex++;
    }

    const countQuery = `
      SELECT COUNT(*) FROM user_lifecycle_logs WHERE ${whereClause}
    `;
    const countResult = await db.query(countQuery, values.slice(0, paramIndex - 1));
    const total = parseInt(countResult.rows[0].count, 10);

    const dataQuery = `
      SELECT * FROM user_lifecycle_logs
      WHERE ${whereClause}
      ORDER BY executed_at DESC, id
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;
    values.push(limit, offset);

    const result = await db.query(dataQuery, values);

    return {
      logs: result.rows.map((row: any) => this.mapRowToLog(row)),
      total,
    };
  }

  /**
   * Get activity feed for organization
   */
  async getActivityFeed(
    organizationId: string,
    options: {
      limit?: number;
      offset?: number;
      actionType?: ActionType;
      status?: LogStatus;
      startDate?: Date;
      endDate?: Date;
    } = {}
  ): Promise<{ items: LifecycleActivityFeedItem[]; total: number }> {
    const { limit = 50, offset = 0, actionType, status, startDate, endDate } = options;

    let whereClause = 'organization_id = $1';
    const values: (string | number | Date)[] = [organizationId];
    let paramIndex = 2;

    if (actionType) {
      whereClause += ` AND action_type = $${paramIndex}`;
      values.push(actionType);
      paramIndex++;
    }

    if (status) {
      whereClause += ` AND status = $${paramIndex}`;
      values.push(status);
      paramIndex++;
    }

    if (startDate) {
      whereClause += ` AND executed_at >= $${paramIndex}`;
      values.push(startDate);
      paramIndex++;
    }

    if (endDate) {
      whereClause += ` AND executed_at <= $${paramIndex}`;
      values.push(endDate);
      paramIndex++;
    }

    // Use the view for activity feed
    const countQuery = `
      SELECT COUNT(*) FROM lifecycle_activity_feed WHERE ${whereClause}
    `;
    const countResult = await db.query(countQuery, values.slice(0, paramIndex - 1));
    const total = parseInt(countResult.rows[0].count, 10);

    const dataQuery = `
      SELECT * FROM lifecycle_activity_feed
      WHERE ${whereClause}
      ORDER BY executed_at DESC, id
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;
    values.push(limit, offset);

    const result = await db.query(dataQuery, values);

    return {
      items: result.rows.map((row: any): LifecycleActivityFeedItem => ({
        id: row.id,
        organization_id: row.organization_id,
        action_id: row.action_id,
        person_id: row.user_id,
        person_email: row.user_email,
        person_display_name: row.user_display_name,
        action_type: row.action_type,
        action_step: row.action_step,
        step_description: row.step_description,
        status: row.status,
        executed_at: new Date(row.executed_at),
        triggered_by: row.triggered_by,
        triggered_by_name: row.triggered_by_name,
      })),
      total,
    };
  }

  /**
   * Get action summary
   */
  async getActionSummary(actionId: string, organizationId: string): Promise<ActionSummary | null> {
    const query = `
      SELECT * FROM lifecycle_action_summary WHERE action_id = $1 AND organization_id = $2
    `;

    const result = await db.query(query, [actionId, organizationId]);
    if (result.rows.length === 0) return null;

    const row = result.rows[0];
    return {
      action_id: row.action_id,
      organization_id: row.organization_id,
      person_id: row.user_id,
      target_email: row.target_email,
      action_type: row.action_type,
      action_status: row.action_status,
      scheduled_for: new Date(row.scheduled_for),
      started_at: row.started_at ? new Date(row.started_at) : undefined,
      completed_at: row.completed_at ? new Date(row.completed_at) : undefined,
      total_steps: parseInt(row.total_steps, 10),
      successful_steps: parseInt(row.successful_steps, 10),
      failed_steps: parseInt(row.failed_steps, 10),
      skipped_steps: parseInt(row.skipped_steps, 10),
      total_duration_ms: row.total_duration_ms ? parseInt(row.total_duration_ms, 10) : undefined,
      last_error: row.last_error,
    };
  }

  /**
   * Get recent errors for organization
   */
  async getRecentErrors(
    organizationId: string,
    limit: number = 10,
    offset: number = 0
  ): Promise<UserLifecycleLog[]> {
    const query = `
      SELECT * FROM user_lifecycle_logs
      WHERE organization_id = $1 AND status = 'failed'
      ORDER BY executed_at DESC, id
      LIMIT $2 OFFSET $3
    `;

    const result = await db.query(query, [organizationId, limit, offset]);
    return result.rows.map((row: any) => this.mapRowToLog(row));
  }

  /**
   * Map database row to UserLifecycleLog
   */
  private mapRowToLog(row: any): UserLifecycleLog {
    return {
      id: row.id,
      organization_id: row.organization_id,
      action_id: row.action_id,
      person_id: row.user_id,
      person_email: row.user_email,
      action_type: row.action_type,
      action_step: row.action_step,
      step_description: row.step_description,
      step_order: row.step_order,
      status: row.status,
      duration_ms: row.duration_ms,
      details: row.details || {},
      api_request: row.api_request,
      api_response: row.api_response,
      target_resource_type: row.target_resource_type,
      target_resource_id: row.target_resource_id,
      target_resource_name: row.target_resource_name,
      error_message: row.error_message,
      error_code: row.error_code,
      error_details: row.error_details,
      is_retry: row.is_retry,
      retry_attempt: row.retry_attempt,
      triggered_by: row.triggered_by,
      triggered_by_person_id: row.triggered_by_user_id,
      executed_at: new Date(row.executed_at),
      ip_address: row.ip_address,
      user_agent: row.user_agent,
    };
  }
}

export const lifecycleLogService = new LifecycleLogService();
export default lifecycleLogService;
