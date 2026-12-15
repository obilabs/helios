/**
 * Lifecycle Notification Service
 *
 * Handles notifications for lifecycle automation:
 * - Task assignments and reminders
 * - Request approvals and rejections
 * - Due date alerts and overdue notifications
 * - Completion confirmations
 */

import { db } from '../database/connection.js';
import { updatePerson } from '../lib/person-store.js';
import { logger } from '../utils/logger.js';
import { sendEmail } from './email-delivery.service.js';
import { enqueueEmail, registerEmailIntent } from './email-queue.service.js';
import { dedupeKey } from '../lib/email-queue-policy.js';

/** The queue purpose of every lifecycle notification. */
export const LIFECYCLE_NOTIFICATION_PURPOSE = 'lifecycle_notification';

export type NotificationKind =
  | 'task_assigned'
  | 'task_reminder'
  | 'task_overdue'
  | 'request_approved'
  | 'request_rejected';

const NOTIFICATION_KINDS: ReadonlySet<string> = new Set<NotificationKind>([
  'task_assigned',
  'task_reminder',
  'task_overdue',
  'request_approved',
  'request_rejected',
]);

export interface NotificationPreferences {
  email: {
    taskAssigned: boolean;
    taskReminder: boolean;
    taskOverdue: boolean;
    requestApproved: boolean;
    requestRejected: boolean;
    dailyDigest: boolean;
  };
  reminderDays: number; // Days before due date to send reminder
}

export interface TaskNotificationData {
  taskId: string;
  taskTitle: string;
  taskDescription?: string;
  dueDate?: string;
  requestName: string;
  requestEmail: string;
  requestType: 'onboard' | 'offboard';
  assigneeName: string;
  assigneeEmail: string;
  category?: string;
}

export interface RequestNotificationData {
  requestId: string;
  requestType: 'onboard' | 'offboard';
  userName: string;
  userEmail: string;
  startDate?: string;
  requesterName: string;
  requesterEmail: string;
  approverName?: string;
  rejectionReason?: string;
}

const DEFAULT_PREFERENCES: NotificationPreferences = {
  email: {
    taskAssigned: true,
    taskReminder: true,
    taskOverdue: true,
    requestApproved: true,
    requestRejected: true,
    dailyDigest: false,
  },
  reminderDays: 1,
};

export class LifecycleNotificationService {
  private organizationId: string;

  constructor(organizationId: string) {
    this.organizationId = organizationId;
  }

  /**
   * Queue one notification. The queue keeps the kind, the recipient and the
   * template inputs; the message is built when it is sent
   * (renderNotification). One waiting notification per kind, subject (task
   * or request) and recipient.
   *
   * True when it was sent, is queued to be sent, or an equal one is already
   * waiting; false when it could not be queued.
   */
  private async queueNotification(
    kind: NotificationKind,
    to: string,
    about: string,
    variables: Record<string, string>
  ): Promise<boolean> {
    const outcome = await enqueueEmail({
      organizationId: this.organizationId,
      purpose: LIFECYCLE_NOTIFICATION_PURPOSE,
      to,
      inputs: { kind, variables },
      dedupeKey: dedupeKey(LIFECYCLE_NOTIFICATION_PURPOSE, kind, about, to.toLowerCase()),
      priority: 'high',
    });
    if (outcome.state === 'queued') {
      logger.info('Lifecycle notification queued, not sent yet', { kind, reason: outcome.reason });
    }
    return outcome.state !== 'failed';
  }

  /**
   * Subject and HTML of a notification, built at send time from its kind and
   * template inputs, with the organization's name and the links added now.
   */
  async renderNotification(
    kind: NotificationKind,
    inputs: Record<string, string>
  ): Promise<{ subject: string; html: string }> {
    const orgResult = await db.query('SELECT name FROM organizations WHERE id = $1', [this.organizationId]);
    const baseUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    const variables: Record<string, string> = {
      ...inputs,
      organizationName: orgResult.rows[0]?.name || 'Helios',
      taskUrl: `${baseUrl}/tasks`,
      requestsUrl: `${baseUrl}/lifecycle/requests`,
    };
    const template = await this.getEmailTemplate(kind);
    return {
      subject: this.replaceVariables(template.subject, variables),
      html: this.buildEmailHtml(this.replaceVariables(template.body, variables), variables),
    };
  }

  /**
   * Get user notification preferences
   */
  async getUserPreferences(userId: string): Promise<NotificationPreferences> {
    try {
      const result = await db.query(
        `SELECT user_preferences->'notifications' as notifications
         FROM person_directory
         WHERE id = $1`,
        [userId]
      );

      if (result.rows[0]?.notifications) {
        return {
          ...DEFAULT_PREFERENCES,
          ...result.rows[0].notifications,
        };
      }

      return DEFAULT_PREFERENCES;
    } catch (error: any) {
      logger.error('Failed to get user preferences', { error: error.message, userId });
      return DEFAULT_PREFERENCES;
    }
  }

  /**
   * Update user notification preferences
   */
  async updateUserPreferences(userId: string, preferences: Partial<NotificationPreferences>): Promise<boolean> {
    try {
      const current = await db.query(
        `SELECT user_preferences FROM person_directory WHERE id = $1`,
        [userId]
      );
      const userPreferences = current.rows[0]?.user_preferences || {};
      await updatePerson(userId, {
        user_preferences: { ...userPreferences, notifications: { ...DEFAULT_PREFERENCES, ...preferences } },
      });

      return true;
    } catch (error: any) {
      logger.error('Failed to update user preferences', { error: error.message, userId });
      return false;
    }
  }

  /**
   * Send task assignment notification
   */
  async sendTaskAssignedNotification(data: TaskNotificationData): Promise<boolean> {
    try {
      // Get assignee user ID and preferences
      const userResult = await db.query(
        `SELECT id, first_name, last_name, user_preferences->'notifications' as prefs
         FROM person_directory
         WHERE email = $1 AND organization_id = $2`,
        [data.assigneeEmail, this.organizationId]
      );

      if (userResult.rows.length === 0) {
        logger.warn('Assignee not found for task notification', { email: data.assigneeEmail });
        return false;
      }

      const prefs = userResult.rows[0].prefs || DEFAULT_PREFERENCES;
      if (!prefs.email?.taskAssigned) {
        logger.debug('Task assignment notification disabled for user', { email: data.assigneeEmail });
        return false;
      }

      const variables: Record<string, string> = {
        assigneeName: data.assigneeName,
        taskTitle: data.taskTitle,
        taskDescription: data.taskDescription || '',
        dueDate: data.dueDate ? this.formatDate(data.dueDate) : 'No due date',
        requestName: data.requestName,
        requestType: data.requestType === 'onboard' ? 'Onboarding' : 'Offboarding',
        category: data.category || 'General',
      };

      return await this.queueNotification('task_assigned', data.assigneeEmail, data.taskId, variables);
    } catch (error: any) {
      logger.error('Failed to send task assigned notification', { error: error.message, data });
      return false;
    }
  }

  /**
   * Send task reminder notification
   */
  async sendTaskReminderNotification(data: TaskNotificationData): Promise<boolean> {
    try {
      const userResult = await db.query(
        `SELECT id, first_name, user_preferences->'notifications' as prefs
         FROM person_directory
         WHERE email = $1 AND organization_id = $2`,
        [data.assigneeEmail, this.organizationId]
      );

      if (userResult.rows.length === 0) return false;

      const prefs = userResult.rows[0].prefs || DEFAULT_PREFERENCES;
      if (!prefs.email?.taskReminder) return false;

      const variables: Record<string, string> = {
        assigneeName: data.assigneeName,
        taskTitle: data.taskTitle,
        taskDescription: data.taskDescription || '',
        dueDate: data.dueDate ? this.formatDate(data.dueDate) : 'No due date',
        requestName: data.requestName,
        requestType: data.requestType === 'onboard' ? 'Onboarding' : 'Offboarding',
      };

      return await this.queueNotification('task_reminder', data.assigneeEmail, data.taskId, variables);
    } catch (error: any) {
      logger.error('Failed to send task reminder notification', { error: error.message });
      return false;
    }
  }

  /**
   * Send task overdue notification
   */
  async sendTaskOverdueNotification(data: TaskNotificationData): Promise<boolean> {
    try {
      const userResult = await db.query(
        `SELECT id, first_name, user_preferences->'notifications' as prefs
         FROM person_directory
         WHERE email = $1 AND organization_id = $2`,
        [data.assigneeEmail, this.organizationId]
      );

      if (userResult.rows.length === 0) return false;

      const prefs = userResult.rows[0].prefs || DEFAULT_PREFERENCES;
      if (!prefs.email?.taskOverdue) return false;

      const daysOverdue = data.dueDate
        ? Math.ceil((new Date().getTime() - new Date(data.dueDate).getTime()) / (1000 * 60 * 60 * 24))
        : 0;

      const variables: Record<string, string> = {
        assigneeName: data.assigneeName,
        taskTitle: data.taskTitle,
        taskDescription: data.taskDescription || '',
        dueDate: data.dueDate ? this.formatDate(data.dueDate) : 'No due date',
        daysOverdue: daysOverdue.toString(),
        requestName: data.requestName,
        requestType: data.requestType === 'onboard' ? 'Onboarding' : 'Offboarding',
      };

      return await this.queueNotification('task_overdue', data.assigneeEmail, data.taskId, variables);
    } catch (error: any) {
      logger.error('Failed to send task overdue notification', { error: error.message });
      return false;
    }
  }

  /**
   * Send request approved notification
   */
  async sendRequestApprovedNotification(data: RequestNotificationData): Promise<boolean> {
    try {
      const userResult = await db.query(
        `SELECT id, first_name, user_preferences->'notifications' as prefs
         FROM person_directory
         WHERE email = $1 AND organization_id = $2`,
        [data.requesterEmail, this.organizationId]
      );

      if (userResult.rows.length === 0) return false;

      const prefs = userResult.rows[0].prefs || DEFAULT_PREFERENCES;
      if (!prefs.email?.requestApproved) return false;

      const variables: Record<string, string> = {
        requesterName: data.requesterName,
        userName: data.userName,
        userEmail: data.userEmail,
        requestType: data.requestType === 'onboard' ? 'Onboarding' : 'Offboarding',
        startDate: data.startDate ? this.formatDate(data.startDate) : 'Not specified',
        approverName: data.approverName || 'An administrator',
      };

      return await this.queueNotification('request_approved', data.requesterEmail, data.requestId, variables);
    } catch (error: any) {
      logger.error('Failed to send request approved notification', { error: error.message });
      return false;
    }
  }

  /**
   * Send request rejected notification
   */
  async sendRequestRejectedNotification(data: RequestNotificationData): Promise<boolean> {
    try {
      const userResult = await db.query(
        `SELECT id, first_name, user_preferences->'notifications' as prefs
         FROM person_directory
         WHERE email = $1 AND organization_id = $2`,
        [data.requesterEmail, this.organizationId]
      );

      if (userResult.rows.length === 0) return false;

      const prefs = userResult.rows[0].prefs || DEFAULT_PREFERENCES;
      if (!prefs.email?.requestRejected) return false;

      const variables: Record<string, string> = {
        requesterName: data.requesterName,
        userName: data.userName,
        userEmail: data.userEmail,
        requestType: data.requestType === 'onboard' ? 'Onboarding' : 'Offboarding',
        rejectionReason: data.rejectionReason || 'No reason provided',
        approverName: data.approverName || 'An administrator',
      };

      return await this.queueNotification('request_rejected', data.requesterEmail, data.requestId, variables);
    } catch (error: any) {
      logger.error('Failed to send request rejected notification', { error: error.message });
      return false;
    }
  }

  /**
   * Process pending task reminders
   * Called by scheduler to send reminders for tasks due soon
   */
  async processTaskReminders(): Promise<number> {
    let sentCount = 0;

    try {
      // Get tasks due within reminder window that haven't had a reminder sent
      const result = await db.query(
        `SELECT
           t.id,
           t.title,
           t.description,
           t.due_date,
           t.assignee_id AS assignee_user_id,
           t.category,
           r.request_type,
           r.user_email as request_email,
           r.user_first_name || ' ' || r.user_last_name as request_name,
           ou.email as assignee_email,
           ou.first_name || ' ' || ou.last_name as assignee_name
         FROM lifecycle_tasks t
         JOIN user_requests r ON t.request_id = r.id
         LEFT JOIN person_directory ou ON t.assignee_id = ou.id
         WHERE t.organization_id = $1
           AND t.status IN ('pending', 'in_progress')
           AND t.due_date IS NOT NULL
           AND t.due_date <= CURRENT_DATE + INTERVAL '1 day'
           AND t.due_date > CURRENT_DATE
           AND (t.reminder_sent_at IS NULL OR t.reminder_sent_at < CURRENT_DATE)`,
        [this.organizationId]
      );

      for (const task of result.rows) {
        if (!task.assignee_email) continue;

        const sent = await this.sendTaskReminderNotification({
          taskId: task.id,
          taskTitle: task.title,
          taskDescription: task.description,
          dueDate: task.due_date,
          requestName: task.request_name,
          requestEmail: task.request_email,
          requestType: task.request_type,
          assigneeName: task.assignee_name,
          assigneeEmail: task.assignee_email,
          category: task.category,
        });

        if (sent) {
          // Mark reminder as sent
          await db.query(
            `UPDATE lifecycle_tasks SET reminder_sent_at = NOW() WHERE id = $1`,
            [task.id]
          );
          sentCount++;
        }
      }

      logger.info('Processed task reminders', { organizationId: this.organizationId, sentCount });
      return sentCount;
    } catch (error: any) {
      logger.error('Failed to process task reminders', { error: error.message });
      return sentCount;
    }
  }

  /**
   * Process overdue task notifications
   * Called by scheduler to send overdue alerts
   */
  async processOverdueNotifications(): Promise<number> {
    let sentCount = 0;

    try {
      // Get overdue tasks that haven't had an overdue notification sent today
      const result = await db.query(
        `SELECT
           t.id,
           t.title,
           t.description,
           t.due_date,
           t.assignee_id AS assignee_user_id,
           t.category,
           r.request_type,
           r.user_email as request_email,
           r.user_first_name || ' ' || r.user_last_name as request_name,
           ou.email as assignee_email,
           ou.first_name || ' ' || ou.last_name as assignee_name
         FROM lifecycle_tasks t
         JOIN user_requests r ON t.request_id = r.id
         LEFT JOIN person_directory ou ON t.assignee_id = ou.id
         WHERE t.organization_id = $1
           AND t.status IN ('pending', 'in_progress')
           AND t.due_date IS NOT NULL
           AND t.due_date < CURRENT_DATE
           AND (t.overdue_sent_at IS NULL OR t.overdue_sent_at < CURRENT_DATE)`,
        [this.organizationId]
      );

      for (const task of result.rows) {
        if (!task.assignee_email) continue;

        const sent = await this.sendTaskOverdueNotification({
          taskId: task.id,
          taskTitle: task.title,
          taskDescription: task.description,
          dueDate: task.due_date,
          requestName: task.request_name,
          requestEmail: task.request_email,
          requestType: task.request_type,
          assigneeName: task.assignee_name,
          assigneeEmail: task.assignee_email,
          category: task.category,
        });

        if (sent) {
          // Mark overdue notification as sent
          await db.query(
            `UPDATE lifecycle_tasks SET overdue_sent_at = NOW() WHERE id = $1`,
            [task.id]
          );
          sentCount++;
        }
      }

      logger.info('Processed overdue notifications', { organizationId: this.organizationId, sentCount });
      return sentCount;
    } catch (error: any) {
      logger.error('Failed to process overdue notifications', { error: error.message });
      return sentCount;
    }
  }

  /**
   * Get email template by type
   */
  private async getEmailTemplate(templateType: string): Promise<{ subject: string; body: string }> {
    try {
      // Canonical email_templates shape is (template_key, subject, body_html,
      // is_active); body_html is aliased to body to preserve this method's
      // {subject, body} contract. Falls back to getDefaultTemplate when no
      // org-specific row exists.
      const result = await db.query(
        `SELECT subject, body_html AS body FROM email_templates
         WHERE organization_id = $1
           AND template_key = $2
           AND is_active = true
         LIMIT 1`,
        [this.organizationId, templateType]
      );

      if (result.rows.length > 0) {
        return result.rows[0];
      }

      // Return default templates
      return this.getDefaultTemplate(templateType);
    } catch (error: any) {
      logger.error('Failed to get email template', { error: error.message, templateType });
      return this.getDefaultTemplate(templateType);
    }
  }

  /**
   * Get default email template
   */
  private getDefaultTemplate(templateType: string): { subject: string; body: string } {
    const templates: Record<string, { subject: string; body: string }> = {
      task_assigned: {
        subject: 'New Task Assigned: {taskTitle}',
        body: `Hi {assigneeName},

You have been assigned a new {requestType} task.

Task: {taskTitle}
{taskDescription}

For: {requestName}
Category: {category}
Due: {dueDate}

Click the button below to view your tasks.

{taskUrl}

Best regards,
{organizationName} Team`,
      },
      task_reminder: {
        subject: 'Reminder: Task Due Soon - {taskTitle}',
        body: `Hi {assigneeName},

This is a friendly reminder that your task is due soon.

Task: {taskTitle}
For: {requestName}
Due: {dueDate}

Click the button below to complete your task.

{taskUrl}

Best regards,
{organizationName} Team`,
      },
      task_overdue: {
        subject: 'Overdue Task: {taskTitle}',
        body: `Hi {assigneeName},

Your task is now {daysOverdue} day(s) overdue.

Task: {taskTitle}
For: {requestName}
Was Due: {dueDate}

Please complete this task as soon as possible.

{taskUrl}

Best regards,
{organizationName} Team`,
      },
      request_approved: {
        subject: '{requestType} Request Approved: {userName}',
        body: `Hi {requesterName},

Your {requestType} request has been approved.

Employee: {userName} ({userEmail})
Start Date: {startDate}
Approved By: {approverName}

The automated tasks have been created and assigned to the appropriate team members.

{requestsUrl}

Best regards,
{organizationName} Team`,
      },
      request_rejected: {
        subject: '{requestType} Request Rejected: {userName}',
        body: `Hi {requesterName},

Unfortunately, your {requestType} request has been rejected.

Employee: {userName} ({userEmail})
Rejected By: {approverName}

Reason: {rejectionReason}

If you have questions, please contact your administrator.

{requestsUrl}

Best regards,
{organizationName} Team`,
      },
    };

    return templates[templateType] || { subject: 'Notification', body: 'You have a new notification.' };
  }

  /**
   * Replace template variables
   */
  private replaceVariables(text: string, variables: Record<string, string>): string {
    let result = text;
    for (const [key, value] of Object.entries(variables)) {
      result = result.replace(new RegExp(`\\{${key}\\}`, 'g'), value || '');
    }
    return result;
  }

  /**
   * Format date for display
   */
  private formatDate(dateStr: string): string {
    const date = new Date(dateStr);
    return date.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  }

  /**
   * Build HTML email from template
   */
  private buildEmailHtml(body: string, variables: Record<string, string>): string {
    const lines = body.split('\n');
    let htmlContent = '';

    for (const line of lines) {
      if (line.includes('http://') || line.includes('https://')) {
        const urlMatch = line.match(/(https?:\/\/[^\s]+)/);
        if (urlMatch) {
          htmlContent += `<p style="text-align: center;"><a href="${urlMatch[0]}" style="display: inline-block; padding: 12px 24px; background-color: #8b5cf6; color: white; text-decoration: none; border-radius: 6px; font-weight: 500;">View Tasks</a></p>`;
          continue;
        }
      }
      if (line.trim()) {
        htmlContent += `<p>${line}</p>`;
      }
    }

    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #1f2937; margin: 0; padding: 0; background-color: #f3f4f6; }
          .container { max-width: 600px; margin: 0 auto; padding: 40px 20px; }
          .card { background: white; border-radius: 8px; padding: 32px; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
          p { margin: 0 0 16px 0; }
          .footer { margin-top: 32px; padding-top: 16px; border-top: 1px solid #e5e7eb; font-size: 12px; color: #6b7280; text-align: center; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="card">
            ${htmlContent}
            <div class="footer">
              <p>This email was sent by ${variables.organizationName || 'Helios'}</p>
              <p>If you believe you received this in error, please contact your administrator.</p>
            </div>
          </div>
        </div>
      </body>
      </html>
    `;
  }
}

export default LifecycleNotificationService;

// Lifecycle notifications are built at send time by this module, wherever they were queued.
registerEmailIntent(LIFECYCLE_NOTIFICATION_PURPOSE, async (item) => {
  const kind = String(item.inputs['kind'] ?? '');
  const variables = item.inputs['variables'];
  if (!NOTIFICATION_KINDS.has(kind) || !variables || typeof variables !== 'object') {
    return { cancelled: 'This notification could not be read, so it was not sent.' };
  }
  const message = await new LifecycleNotificationService(item.organizationId).renderNotification(
    kind as NotificationKind,
    variables as Record<string, string>
  );
  const result = await sendEmail({
    organizationId: item.organizationId,
    to: item.toEmail,
    subject: message.subject,
    html: message.html,
    purpose: LIFECYCLE_NOTIFICATION_PURPOSE,
    queueItemId: item.id,
  });
  return result.success
    ? { sent: true }
    : { sent: false, code: result.error?.code ?? 'send-failed', message: result.error?.message ?? 'The email could not be sent.' };
});
