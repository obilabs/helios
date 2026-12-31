/**
 * Lifecycle Routes
 *
 * API endpoints for user lifecycle management:
 * - Onboarding templates
 * - Offboarding templates
 * - Scheduled actions
 * - Lifecycle logs
 */

import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { userOnboardingService } from '../services/user-onboarding.service.js';
import { userOffboardingService } from '../services/user-offboarding.service.js';
import { scheduledActionService } from '../services/scheduled-action.service.js';
import { lifecycleLogService } from '../services/lifecycle-log.service.js';
import { lifecycleRequestService, RequestStatus, RequestType } from '../services/lifecycle-request.service.js';
import { LifecycleRequestStateError } from '../lib/lifecycle-request-error.js';
import { LifecycleStepStateError } from '../lib/lifecycle-step-error.js';
import { lifecycleTaskService, TaskStatus, AssigneeType } from '../services/lifecycle-task.service.js';
import { timelineGeneratorService } from '../services/timeline-generator.service.js';
import { authenticateToken } from '../middleware/auth.js';
import { sessionHolds } from '../utils/roles.js';
import { checkActionTarget, resolveOffboardingTarget } from '../lib/offboarding-target.js';
import { refuseTarget } from '../lib/refusals.js';
import { enrichAuditLog } from '../lib/audit-enrichment.js';
import { logger } from '../utils/logger.js';
import { UPDATABLE_REQUEST_FIELDS, unknownRequestFields } from '../lib/lifecycle-request-fields.js';
import { TemplateTimelineError } from '../lib/template-timeline.js';
import { TemplateInUseError } from '../lib/template-waiting.js';
import { ReleaseGroupNameError } from '../lib/released-address-group-name.js';
import { OffboardingSettingError, settingsProblem } from '../lib/offboarding-not-carried-out.js';
import { HOLD_OR_DELETE, holdsAndDeletes } from '../lib/offboarding-keeps-data.js';
import { isBeforeToday } from '../lib/date-only.js';
import {
  badRequest,
  created,
  fail,
  listReply,
  noContent,
  notFound,
  ok,
  pageOf,
  readListQuery,
  serverError,
  unauthorized,
} from '../lib/api-reply.js';
import { retiredReportsToName, retiredReportsToMessage } from '../lib/reports-to.js';
import { retiredJobTitleName, retiredJobTitleOverride, retiredJobTitleMessage } from '../lib/job-title.js';
import { refuseRetiredNames, retiredNamesCheck } from '../lib/retired-names.js';
import {
  OFFBOARDING_CONFIG_NAMES,
  OFFBOARDING_TEMPLATE_NAMES,
  OFFBOARD_NAMES,
  ONBOARDING_CONFIG_NAMES,
  ONBOARDING_TEMPLATE_NAMES,
  ONBOARD_NAMES,
  SCHEDULED_ACTION_NAMES,
  SHARED_DRIVE_NAMES,
} from '../lib/lifecycle-names.js';

// Every lifecycle route answers core's reply shapes (lib/api-reply.ts):
// `{ data }`, `{ data, next_cursor }` and `{ error: { code, message } }`.

/** The session names no organization: 401, as before. */
function noOrganization(res: Response): Response {
  return unauthorized(res, 'Organization ID required.');
}

/**
 * A template write that failed: a bad timeline is the caller's (400, its
 * message names the entry); anything else is a 500 with a fixed message.
 */
function templateWriteFailure(res: Response, error: any, logLine: string, message: string): Response {
  logger.error(logLine, { error: error?.message });
  if (error instanceof TemplateTimelineError) return fail(res, 400, 'invalid_timeline', error.message);
  if (error instanceof ReleaseGroupNameError) return fail(res, 400, 'invalid_release_group_name', error.message);
  if (error instanceof OffboardingSettingError) return fail(res, 400, error.code, error.message);
  return serverError(res, message);
}

/**
 * A Vault hold with "delete now", when the template says to delete and these
 * per-run settings bring the rest. `settingsProblem` sees the settings alone.
 */
async function holdProblem(templateId: unknown, overrides: any, stored: object = {}): Promise<OffboardingSettingError | null> {
  if (typeof templateId !== 'string' || !holdsAndDeletes({ delete_account: true, ...overrides })) return null;
  const template = await userOffboardingService.getTemplate(templateId);
  const asked = holdsAndDeletes({ ...template, ...overrides }) && !holdsAndDeletes({ ...template, ...stored });
  return asked ? new OffboardingSettingError('invalid_request', HOLD_OR_DELETE) : null;
}

/**
 * Approve, reject or cancel that failed. Every failure here was a 400 and
 * stays one: a request that is missing or in the wrong state says so; any
 * other failure gets a fixed message.
 */
function requestStepFailure(res: Response, error: any, logLine: string, message: string): Response {
  logger.error(logLine, { error: error?.message });
  if (error instanceof LifecycleRequestStateError) {
    return fail(res, 400, error.code, error.message, error.status ? { status: error.status } : undefined);
  }
  return fail(res, 400, 'request_step_failed', message);
}

/**
 * A step on a scheduled action or a task that failed. The status is the one
 * the route always answered (400, or 500 for changing a scheduled action);
 * a missing thing or a wrong state says so in its code and message, anything
 * else gets a fixed message and the caught text goes to the log only.
 */
function stepFailure(res: Response, error: any, logLine: string, message: string, status = 400): Response {
  logger.error(logLine, { error: error?.message });
  if (error instanceof LifecycleStepStateError) {
    return fail(res, status, error.code, error.message, error.status ? { status: error.status } : undefined);
  }
  return status >= 500 ? serverError(res, message) : fail(res, status, 'step_failed', message);
}

/**
 * The answer of a run (onboard, offboard): `cleanStatus` when every step
 * went, 207 when any did not or the run was refused before its first step.
 * `succeeded`, the steps and the reasons (`errors`) are all in `data`.
 */
function runReply(
  res: Response,
  cleanStatus: 200 | 201,
  result: { success: boolean; stepsCompleted: string[]; stepsFailed: string[]; stepsSkipped: string[]; errors: string[] },
  extra: Record<string, unknown> = {},
): Response {
  return ok(res, {
    succeeded: result.success,
    ...extra,
    steps_completed: result.stepsCompleted,
    steps_failed: result.stepsFailed,
    steps_skipped: result.stepsSkipped,
    errors: result.errors ?? [],
  }, result.success ? cleanStatus : 207);
}

const REQUEST_STATUSES: readonly string[] = ['pending', 'approved', 'rejected', 'in_progress', 'completed', 'cancelled'];
const TASK_STATUSES: readonly string[] = ['pending', 'in_progress', 'completed', 'skipped', 'blocked'];

/**
 * The `status` filter: `status=a,b`, `status=a&status=b` or both, always a
 * list (the services compare with `= ANY`). Undefined when none is given.
 * A value that is not one of `allowed` answers 400 `invalid_status` and
 * returns null, so the handler only has to return.
 */
function readStatuses(req: Request, res: Response, allowed: readonly string[]): string[] | undefined | null {
  const value = req.query['status'];
  const raw = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const parts = [...new Set(raw
    .filter((v): v is string => typeof v === 'string')
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter((v) => v !== ''))];
  if (raw.some((v) => typeof v !== 'string') || parts.length > allowed.length || parts.some((v) => !allowed.includes(v))) {
    fail(res, 400, 'invalid_status', `status must be one or more of: ${allowed.join(', ')}.`);
    return null;
  }
  return parts.length === 0 ? undefined : parts;
}

/** Task counts and progress for one request: one calculation for every dashboard. */
async function onboardingProgress(organizationId: string, requestId: string) {
  const { tasks } = await lifecycleTaskService.listTasks(organizationId, { request_id: requestId });
  const totalTasks = tasks.length;
  const completedTasks = tasks.filter((t: any) => t.status === 'completed' || t.status === 'skipped').length;
  const overdueTasks = tasks.filter(
    (t: any) => t.status !== 'completed' && t.status !== 'skipped' && isBeforeToday(t.due_date)
  ).length;
  const progressPercentage = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
  return { total_tasks: totalTasks, completed_tasks: completedTasks, overdue_tasks: overdueTasks, progress_percentage: progressPercentage };
}

const router = Router();

/**
 * @openapi
 * tags:
 *   - name: Lifecycle
 *     description: User lifecycle management (onboarding, offboarding, scheduled actions)
 */

// Request fields are snake_case; a name a field had before is refused, never
// ignored (lib/retired-names.ts, lib/lifecycle-names.ts).
const refuseOldTemplateFilter = refuseRetiredNames({ isActive: 'is_active' });
const refuseOldOnboardingTemplate = refuseRetiredNames(ONBOARDING_TEMPLATE_NAMES);
const refuseOldOffboardingTemplate = refuseRetiredNames(OFFBOARDING_TEMPLATE_NAMES);
const refuseOldActionFilter = refuseRetiredNames({
  actionType: 'action_type',
  userId: 'person_id',
  fromDate: 'from_date',
  toDate: 'to_date',
});
const refuseOldLogFilter = refuseRetiredNames({
  userId: 'person_id',
  actionId: 'action_id',
  actionType: 'action_type',
});
const refusedOldDrive = retiredNamesCheck(SHARED_DRIVE_NAMES);
const refusedOldOnboardingConfig = retiredNamesCheck(ONBOARDING_CONFIG_NAMES);
const refusedOldOffboardingConfig = retiredNamesCheck(OFFBOARDING_CONFIG_NAMES);

// All routes require authentication
router.use(authenticateToken);

// ==========================================
// ONBOARDING TEMPLATES
// ==========================================

/**
 * @openapi
 * /api/v1/lifecycle/onboarding-templates:
 *   get:
 *     summary: List onboarding templates
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: is_active
 *         schema:
 *           type: boolean
 *       - in: query
 *         name: department_id
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Onboarding templates
 */
router.get('/onboarding-templates', requirePermission('lifecycle:read'), refuseOldTemplateFilter, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const q = readListQuery(req, res);
    if (!q) return;

    const { is_active, department_id } = req.query;

    const templates = await userOnboardingService.getTemplates(organizationId, {
      isActive: is_active === 'true' ? true : is_active === 'false' ? false : undefined,
      department_id: department_id as string | undefined,
    });

    return pageOf(res, templates, q);
  } catch (error: any) {
    logger.error('Error listing onboarding templates', { error: error.message });
    return serverError(res, 'The onboarding templates could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/onboarding-templates/{id}:
 *   get:
 *     summary: Get onboarding template
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Template details
 *       404:
 *         description: Template not found
 */
router.get('/onboarding-templates/:id', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const template = await userOnboardingService.getTemplate(req.params.id);
    if (!template) return notFound(res, 'Template not found.');
    return ok(res, template);
  } catch (error: any) {
    logger.error('Error getting onboarding template', { error: error.message });
    return serverError(res, 'The onboarding template could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/onboarding-templates:
 *   post:
 *     summary: Create onboarding template
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *     responses:
 *       201:
 *         description: Template created
 */
router.post('/onboarding-templates', requirePermission('admin:full'), refuseOldOnboardingTemplate, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    if (refusedOldDrive(res, req.body?.shared_drive_access)) return;

    const template = await userOnboardingService.createTemplate(
      organizationId,
      req.body,
      req.user?.userId
    );

    return created(res, template);
  } catch (error: any) {
    return templateWriteFailure(res, error, 'Error creating onboarding template', 'The onboarding template could not be saved.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/onboarding-templates/{id}:
 *   put:
 *     summary: Update onboarding template
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Template updated
 *       404:
 *         description: Template not found
 */
router.put('/onboarding-templates/:id', requirePermission('admin:full'), refuseOldOnboardingTemplate, async (req: Request, res: Response) => {
  try {
    if (refusedOldDrive(res, req.body?.shared_drive_access)) return;
    const template = await userOnboardingService.updateTemplate(req.params.id, req.body);
    if (!template) return notFound(res, 'Template not found.');
    return ok(res, template);
  } catch (error: any) {
    return templateWriteFailure(res, error, 'Error updating onboarding template', 'The onboarding template could not be saved.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/onboarding-templates/{id}:
 *   delete:
 *     summary: Delete onboarding template
 *     description: >-
 *       Deletes the template permanently. People already onboarded with it are not affected.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       204:
 *         description: Template deleted
 *       404:
 *         description: Template not found
 *       409:
 *         description: Something still needs the template (`template_in_use`); `details.waiting` names it
 */
router.delete('/onboarding-templates/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const deleted = await userOnboardingService.deleteTemplate(req.params.id);
    if (!deleted) return notFound(res, 'Template not found.');
    return noContent(res);
  } catch (error: any) {
    if (error instanceof TemplateInUseError) return fail(res, 409, 'template_in_use', error.message, { waiting: error.waiting });
    logger.error('Error deleting onboarding template', { error: error.message });
    return serverError(res, 'The onboarding template could not be deleted.');
  }
});

// ==========================================
// OFFBOARDING TEMPLATES
// ==========================================

/**
 * @openapi
 * /api/v1/lifecycle/offboarding-templates:
 *   get:
 *     summary: List offboarding templates
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: is_active
 *         schema:
 *           type: boolean
 *     responses:
 *       200:
 *         description: Offboarding templates
 */
router.get('/offboarding-templates', requirePermission('lifecycle:read'), refuseOldTemplateFilter, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const q = readListQuery(req, res);
    if (!q) return;

    const { is_active } = req.query;

    const templates = await userOffboardingService.getTemplates(organizationId, {
      isActive: is_active === 'true' ? true : is_active === 'false' ? false : undefined,
    });

    return pageOf(res, templates, q);
  } catch (error: any) {
    logger.error('Error listing offboarding templates', { error: error.message });
    return serverError(res, 'The offboarding templates could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/offboarding-templates/{id}:
 *   get:
 *     summary: Get offboarding template
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Template details
 *       404:
 *         description: Template not found
 */
router.get('/offboarding-templates/:id', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const template = await userOffboardingService.getTemplate(req.params.id);
    if (!template) return notFound(res, 'Template not found.');
    return ok(res, template);
  } catch (error: any) {
    logger.error('Error getting offboarding template', { error: error.message });
    return serverError(res, 'The offboarding template could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/offboarding-templates:
 *   post:
 *     summary: Create offboarding template
 *     description: |
 *       Some settings are stored but not carried out, and cannot be turned on
 *       (400 `setting_not_available`): `drive_action` archive and delete,
 *       `email_action` archive, `email_forward_duration_days`,
 *       `set_offboarding_signature`, `remove_from_shared_drives`,
 *       `revoke_app_passwords`, `wipe_mobile_devices`,
 *       `wipe_requires_confirmation`, `account_action` suspend_on_last_day,
 *       `delete_account` (deletion after a number of days), `notify_manager`, `notify_it_admin`,
 *       `notify_hr` and `notification_email_addresses`.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       201:
 *         description: Template created
 *       400:
 *         description: A setting Helios does not carry out, or a value it does not know
 */
router.post('/offboarding-templates', requirePermission('admin:full'), refuseOldOffboardingTemplate, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const template = await userOffboardingService.createTemplate(
      organizationId,
      req.body,
      req.user?.userId
    );

    return created(res, template);
  } catch (error: any) {
    return templateWriteFailure(res, error, 'Error creating offboarding template', 'The offboarding template could not be saved.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/offboarding-templates/{id}:
 *   put:
 *     summary: Update offboarding template
 *     description: |
 *       The settings that creating a template refuses cannot be turned on here
 *       either. One the template already has can be sent back as it is, or
 *       turned off.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Template updated
 *       400:
 *         description: A setting Helios does not carry out, or a value it does not know
 *       404:
 *         description: Template not found
 */
router.put('/offboarding-templates/:id', requirePermission('admin:full'), refuseOldOffboardingTemplate, async (req: Request, res: Response) => {
  try {
    const template = await userOffboardingService.updateTemplate(req.params.id, req.body);
    if (!template) return notFound(res, 'Template not found.');
    return ok(res, template);
  } catch (error: any) {
    return templateWriteFailure(res, error, 'Error updating offboarding template', 'The offboarding template could not be saved.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/offboarding-templates/{id}:
 *   delete:
 *     summary: Delete offboarding template
 *     description: >-
 *       Deletes the template permanently. People already offboarded with it are not affected.
 *       While a scheduled offboarding or a pending request still needs it, it is not
 *       deleted (409 `template_in_use`), and the reply names what is waiting.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       204:
 *         description: Template deleted
 *       404:
 *         description: Template not found
 *       409:
 *         description: Something still needs the template (`template_in_use`); `details.waiting` names it
 */
router.delete('/offboarding-templates/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const deleted = await userOffboardingService.deleteTemplate(req.params.id);
    if (!deleted) return notFound(res, 'Template not found.');
    return noContent(res);
  } catch (error: any) {
    if (error instanceof TemplateInUseError) return fail(res, 409, 'template_in_use', error.message, { waiting: error.waiting });
    logger.error('Error deleting offboarding template', { error: error.message });
    return serverError(res, 'The offboarding template could not be deleted.');
  }
});

// ==========================================
// ONBOARDING ACTIONS
// ==========================================

/**
 * @openapi
 * /api/v1/lifecycle/onboard:
 *   post:
 *     operationId: onboard_person
 *     summary: Onboard a new user
 *     description: >-
 *       Creates a person's accounts now or at a scheduled time: in Helios and, as the template
 *       says, in Google Workspace and Microsoft 365.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - first_name
 *               - last_name
 *             properties:
 *               email:
 *                 type: string
 *               first_name:
 *                 type: string
 *               last_name:
 *                 type: string
 *               job_title_name:
 *                 type: string
 *                 description: The job title (text); empty uses the template's. `config_overrides.job_title_name` wins.
 *               template_id:
 *                 type: string
 *               scheduled_for:
 *                 type: string
 *                 format: date-time
 *     responses:
 *       201:
 *         description: User onboarded or scheduled
 *       207:
 *         description: Partial success
 *       400:
 *         description: Missing required fields
 */
router.post('/onboard', requirePermission(['lifecycle:write', 'people:write', 'passwords:write']), refuseRetiredNames(ONBOARD_NAMES), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const {
      template_id: templateId,
      email,
      first_name: firstName,
      last_name: lastName,
      personal_email: personalEmail,
      job_title_name,
      reports_to_id,
      department_id: departmentId,
      scheduled_for: scheduledFor,
      config_overrides: configOverrides,
    } = req.body;

    if (refusedOldOnboardingConfig(res, configOverrides) || refusedOldDrive(res, configOverrides?.shared_drive_access)) return;
    const retired = retiredReportsToName(req.body) ?? retiredReportsToName(configOverrides);
    if (retired) return badRequest(res, retiredReportsToMessage(retired));
    const retiredTitle = retiredJobTitleName(req.body) ?? retiredJobTitleOverride(configOverrides);
    if (retiredTitle) return badRequest(res, retiredJobTitleMessage(retiredTitle));

    // Validate required fields
    if (!email || !firstName || !lastName) {
      return badRequest(res, 'email, first_name and last_name are required.');
    }

    // If scheduled_for is provided, schedule the action
    if (scheduledFor) {
      if (Number.isNaN(new Date(scheduledFor).getTime())) {
        return badRequest(res, 'scheduled_for is not a valid date. Use an ISO date such as 2026-12-01T09:00:00Z.');
      }
      const action = await scheduledActionService.scheduleAction(
        organizationId,
        {
          action_type: 'onboard',
          target_email: email,
          target_first_name: firstName,
          target_last_name: lastName,
          target_personal_email: personalEmail,
          onboarding_template_id: templateId,
          scheduled_for: scheduledFor,
          // The body's own reports_to_id, job_title_name and department_id reach
          // a scheduled onboarding as they reach one that runs now (an empty
          // value falls back to the template there too); config_overrides still wins.
          config_overrides: {
            ...(reports_to_id ? { reports_to_id } : {}),
            ...(job_title_name ? { job_title_name } : {}),
            ...(departmentId ? { department_id: departmentId } : {}),
            ...configOverrides,
          },
        },
        req.user?.userId
      );

      return created(res, action);
    }

    // Execute immediately
    let result;
    if (templateId) {
      result = await userOnboardingService.executeFromTemplate(
        organizationId,
        templateId,
        {
          email,
          firstName,
          lastName,
          personalEmail,
          job_title_name,
          reports_to_id,
          departmentId,
        },
        {
          triggeredBy: 'user',
          triggeredByUserId: req.user?.userId,
          configOverrides,
        }
      );
    } else {
      result = await userOnboardingService.executeOnboarding(
        organizationId,
        {
          email,
          first_name: firstName,
          last_name: lastName,
          personal_email: personalEmail,
          job_title_name,
          reports_to_id,
          department_id: departmentId,
          group_ids: [],
          shared_drive_access: [],
          calendar_subscriptions: [],
          send_welcome_email: true,
          ...configOverrides,
        },
        {
          triggeredBy: 'user',
          triggeredByUserId: req.user?.userId,
        }
      );
    }

    return runReply(res, 201, result, {
      person_id: result.userId,
      google_workspace_id: result.googleUserId,
      // What happened to the welcome email, when one was asked for:
      // { outcome: 'sent' | 'queued' | 'failed' | 'skipped', message }.
      welcome_email: result.welcomeEmail,
    });
  } catch (error: any) {
    logger.error('Error onboarding user', { error: error.message });
    return serverError(res, 'The onboarding could not be run.');
  }
});

// ==========================================
// OFFBOARDING ACTIONS
// ==========================================

/**
 * @openapi
 * /api/v1/lifecycle/offboard:
 *   post:
 *     operationId: offboard_person
 *     summary: Offboard a user
 *     description: |
 *       Takes a person's access away, now or at a scheduled time. As the settings or the
 *       template say, it hands over their files and mail, removes them from groups,
 *       resets the password, signs their devices out, and suspends or deletes the
 *       account. `steps_skipped` holds the
 *       steps nobody asked for and those that could not be done; for the second
 *       kind `errors` says why.
 *       Some settings are stored but not carried out, and cannot be turned on
 *       (400 `setting_not_available`): `drive_action` archive and delete,
 *       `email_action` archive, `email_forward_duration_days`,
 *       `set_offboarding_signature`, `remove_from_shared_drives`,
 *       `revoke_app_passwords`, `wipe_mobile_devices`,
 *       `wipe_requires_confirmation`, `account_action` suspend_on_last_day,
 *       `delete_account` without `delete_immediately`, `notify_manager`, `notify_it_admin`,
 *       `notify_hr` and `notification_email_addresses`.
 *       A template or a scheduled action that already has one runs, and the
 *       reply says that it was not done.
 *       `delete_account` with `delete_immediately` deletes the account at the
 *       end of the run, at Google and at Microsoft, only when every step that
 *       keeps data is confirmed: `drive_action` other than keep, the calendar
 *       transfer, `email_action` archive, and the group on a released address.
 *       Otherwise the account is suspended instead, and `delete_account` and
 *       `m365_offboard` are in `steps_failed` with the step that held them back.
 *       It cannot be combined with `preserve_with_vault` (400
 *       `invalid_request`): Google does not delete an account on a Vault hold.
 *       A scheduled offboarding that is tried again does not repeat the steps
 *       that are done: they are skipped, and their log rows say so. It is
 *       cancelled when the person is made active, restored, or removed from
 *       Helios with their Google account kept.
 *       `config_overrides` goes with `template_id`; with `config` it is refused.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - person_id
 *             properties:
 *               person_id:
 *                 type: string
 *               template_id:
 *                 type: string
 *               scheduled_for:
 *                 type: string
 *                 format: date-time
 *     responses:
 *       200:
 *         description: User offboarded
 *       201:
 *         description: Offboarding scheduled
 *       207:
 *         description: Partial success
 *       400:
 *         description: Missing or invalid fields, or a `config` sent with `scheduled_for` or `config_overrides`, or a setting Helios does not carry out, or a Vault hold with "delete now"
 */
router.post('/offboard', requirePermission('people:offboard'), refuseRetiredNames(OFFBOARD_NAMES), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const {
      person_id: personId,
      template_id: templateId,
      scheduled_for: scheduledFor,
      last_day: lastDay,
      config_overrides: configOverrides,
      config,
    } = req.body;

    // The target rule: an owner is offboarded only by an owner, an
    // administrator only by an owner or admin, and never the last of either.
    // It is asked of every field that names the person, and they must all be
    // the same one (lib/offboarding-target.ts). It comes before anything else
    // is said about the settings.
    const target = await resolveOffboardingTarget(req.user!.userId, personId, { config, config_overrides: configOverrides });
    if (!target.ok) return refuseTarget(res, target);
    if (refusedOldOffboardingConfig(res, [config, configOverrides])) return;
    const problem = settingsProblem(config) ?? settingsProblem(configOverrides) ?? await holdProblem(templateId, configOverrides);
    if (problem) return fail(res, 400, problem.code, problem.message);

    // Raw-config path (developer console `gw offboard`): a config assembled from
    // flags, run through the SAME audited + guarded orchestrator as the template
    // path. Suspend stays the default and deletion stays opt-in + guarded inside
    // executeOffboardingFromConfig / executeOffboarding. Org-policy defaults are
    // resolved and merged there (per-offboard override wins).
    if (config && typeof config === 'object' && !Array.isArray(config)) {
      const personEmail = (config.person_email || config.email)?.trim();
      if (!personEmail) return badRequest(res, 'config.person_email is required.');
      // Per-run settings go over a template's. A config is all there is to its
      // run, so a second set of settings beside it is refused, not left out.
      if (configOverrides && typeof configOverrides === 'object' && Object.keys(configOverrides).length > 0) {
        return badRequest(res, 'config_overrides goes with template_id, not with config. Put those settings in config.');
      }
      // Only a template offboarding is stored to run later.
      if (scheduledFor) {
        return badRequest(res, 'config runs at once and cannot be scheduled. Schedule with person_id and template_id.');
      }

      enrichAuditLog(req, { targetIdentifier: personEmail });
      const result = await userOffboardingService.executeOffboardingFromConfig(
        organizationId,
        { ...config, person_id: target.person_id ?? undefined, person_email: personEmail },
        {
          triggeredBy: 'user',
          triggeredByUserId: req.user?.userId,
        }
      );

      return runReply(res, 200, result);
    }

    // Validate required fields
    if (!personId) return badRequest(res, 'person_id is required.');
    const targetId = target.person_id ?? personId;

    // The audit row names the person by address: the URL carries no id and
    // the request body only a user id, which nobody searches for.
    const personEmail = await userOffboardingService.emailOfUser(organizationId, targetId);
    if (personEmail) enrichAuditLog(req, { targetIdentifier: personEmail });

    // If scheduled_for is provided, schedule the action
    if (scheduledFor) {
      if (Number.isNaN(new Date(scheduledFor).getTime())) {
        return badRequest(res, 'scheduled_for is not a valid date. Use an ISO date such as 2026-12-01T09:00:00Z.');
      }
      const action = await scheduledActionService.scheduleAction(
        organizationId,
        {
          action_type: 'offboard',
          person_id: targetId,
          offboarding_template_id: templateId,
          scheduled_for: scheduledFor,
          config_overrides: configOverrides,
        },
        req.user?.userId
      );

      return created(res, action);
    }

    // Execute immediately
    if (!templateId) return badRequest(res, 'template_id is required for offboarding.');
    const result = await userOffboardingService.executeFromTemplate(
      organizationId,
      templateId,
      targetId,
      {
        triggeredBy: 'user',
        triggeredByUserId: req.user?.userId,
        lastDay: lastDay ? new Date(lastDay) : undefined,
        configOverrides,
      }
    );

    return runReply(res, 200, result);
  } catch (error: any) {
    logger.error('Error offboarding user', { error: error.message });
    return serverError(res, 'The offboarding could not be run.');
  }
});

// ==========================================
// SCHEDULED ACTIONS
// ==========================================

/**
 * @openapi
 * /api/v1/lifecycle/scheduled-actions:
 *   get:
 *     summary: List scheduled actions
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *       - in: query
 *         name: action_type
 *         schema:
 *           type: string
 *       - in: query
 *         name: person_id
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Scheduled actions
 */
router.get('/scheduled-actions', requirePermission('lifecycle:read'), refuseOldActionFilter, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const q = readListQuery(req, res, 50);
    if (!q) return;

    const { status, action_type, person_id, from_date, to_date } = req.query;

    const result = await scheduledActionService.getActions(organizationId, {
      status: status as any,
      actionType: action_type as any,
      userId: person_id as string,
      fromDate: from_date ? new Date(from_date as string) : undefined,
      toDate: to_date ? new Date(to_date as string) : undefined,
      limit: q.limit + 1,
      offset: q.offset,
    });

    return listReply(res, result.actions, q);
  } catch (error: any) {
    logger.error('Error listing scheduled actions', { error: error.message });
    return serverError(res, 'The scheduled actions could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/scheduled-actions/pending-approval:
 *   get:
 *     operationId: list_lifecycle_actions_pending_approval
 *     summary: Get actions pending approval
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Actions pending approval
 */
router.get('/scheduled-actions/pending-approval', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const q = readListQuery(req, res);
    if (!q) return;

    const actions = await scheduledActionService.getActionsPendingApproval(organizationId);
    return pageOf(res, actions, q);
  } catch (error: any) {
    logger.error('Error getting actions pending approval', { error: error.message });
    return serverError(res, 'The actions waiting for approval could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/scheduled-actions/{id}:
 *   get:
 *     summary: Get scheduled action
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Action details
 *       404:
 *         description: Action not found
 */
router.get('/scheduled-actions/:id', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const action = await scheduledActionService.getAction(req.params.id, organizationId);
    if (!action) return notFound(res, 'Action not found.');
    return ok(res, action);
  } catch (error: any) {
    logger.error('Error getting scheduled action', { error: error.message });
    return serverError(res, 'The scheduled action could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/scheduled-actions/{id}:
 *   put:
 *     summary: Update scheduled action
 *     description: |
 *       `config_overrides` cannot turn on a setting that offboarding refuses.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Action updated
 *       404:
 *         description: Action not found
 */
router.put('/scheduled-actions/:id', requirePermission('admin:full'), refuseRetiredNames(SCHEDULED_ACTION_NAMES), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    // config_overrides is merged into what the action stores, so a retired name
    // there would be kept and never read. The action may be an onboarding or an
    // offboarding, so the old names of both are refused.
    const overrides = req.body?.config_overrides;
    if (refusedOldOnboardingConfig(res, overrides) || refusedOldOffboardingConfig(res, overrides) || refusedOldDrive(res, overrides?.shared_drive_access)) return;
    const retired = retiredReportsToName(overrides);
    if (retired) return badRequest(res, retiredReportsToMessage(retired));
    const retiredTitle = retiredJobTitleOverride(overrides);
    if (retiredTitle) return badRequest(res, retiredJobTitleMessage(retiredTitle));
    // The action as it would be stored: changing it is acting on its person.
    const current = await scheduledActionService.getAction(req.params.id, organizationId);
    if (current) {
      const d = await checkActionTarget(req.user!.userId, {
        ...current,
        config_overrides: overrides ?? current.config_overrides,
        action_config: { ...current.action_config, ...overrides },
      });
      if (!d.ok) return refuseTarget(res, d);
      const stored = current.config_overrides ?? {};
      const problem = current.action_type === 'offboard'
        ? settingsProblem(overrides, stored) ?? await holdProblem(current.offboarding_template_id, overrides, stored) : null;
      if (problem) return fail(res, 400, problem.code, problem.message);
    }
    const action = await scheduledActionService.updateAction(req.params.id, req.body, organizationId);
    if (!action) return notFound(res, 'Action not found.');
    return ok(res, action);
  } catch (error: any) {
    // A change to an action that is no longer pending was a 500 and stays one
    // (statuses unchanged); its code and message now say why.
    return stepFailure(res, error, 'Error updating scheduled action', 'The scheduled action could not be changed.', 500);
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/scheduled-actions/{id}/approve:
 *   post:
 *     summary: Approve scheduled action
 *     description: >-
 *       Lets an action that needs approval run at its scheduled time. An offboarding then
 *       suspends or deletes the person's accounts as its settings say.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Action approved
 *       404:
 *         description: Action not found
 */
router.post('/scheduled-actions/:id/approve', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const { notes } = req.body;

    // An approved action runs: approving it is acting on its person.
    const current = await scheduledActionService.getAction(req.params.id, organizationId);
    if (current) {
      const d = await checkActionTarget(req.user!.userId, current);
      if (!d.ok) return refuseTarget(res, d);
    }

    const action = await scheduledActionService.approveAction(
      req.params.id,
      req.user?.userId!,
      notes,
      organizationId
    );
    if (!action) return notFound(res, 'Action not found.');
    return ok(res, action);
  } catch (error: any) {
    return stepFailure(res, error, 'Error approving scheduled action', 'The scheduled action could not be approved.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/scheduled-actions/{id}/reject:
 *   post:
 *     summary: Reject scheduled action
 *     description: >-
 *       Cancels an action that is waiting to run, with a reason, so it is not carried out.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - reason
 *             properties:
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Action rejected
 *       400:
 *         description: Reason required
 *       404:
 *         description: Action not found
 */
router.post('/scheduled-actions/:id/reject', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const { reason } = req.body;
    if (!reason) return badRequest(res, 'Rejection reason is required.');

    const action = await scheduledActionService.rejectAction(
      req.params.id,
      req.user?.userId!,
      reason,
      organizationId
    );
    if (!action) return notFound(res, 'Action not found.');
    return ok(res, action);
  } catch (error: any) {
    return stepFailure(res, error, 'Error rejecting scheduled action', 'The scheduled action could not be rejected.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/scheduled-actions/{id}:
 *   delete:
 *     operationId: cancel_lifecycle_scheduled_action
 *     summary: Cancel scheduled action
 *     description: >-
 *       Cancels an onboarding or offboarding that is still waiting to run, so it is not carried
 *       out. An offboarding that is in progress can be cancelled too: it stops before its next
 *       suspension or deletion, and what it did stays. It stays listed as cancelled.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Action cancelled
 *       404:
 *         description: Action not found
 */
router.delete('/scheduled-actions/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const { reason } = req.body ?? {};

    const action = await scheduledActionService.cancelAction(
      req.params.id,
      req.user?.userId!,
      reason,
      organizationId
    );
    if (!action) return notFound(res, 'Action not found.');
    return ok(res, action);
  } catch (error: any) {
    return stepFailure(res, error, 'Error cancelling scheduled action', 'The scheduled action could not be cancelled.');
  }
});

// ==========================================
// LIFECYCLE LOGS
// ==========================================

/**
 * @openapi
 * /api/v1/lifecycle/logs:
 *   get:
 *     summary: Get lifecycle logs
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: person_id
 *         schema:
 *           type: string
 *       - in: query
 *         name: action_id
 *         schema:
 *           type: string
 *       - in: query
 *         name: action_type
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Lifecycle logs
 */
router.get('/logs', requirePermission('lifecycle:read'), refuseOldLogFilter, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const q = readListQuery(req, res, 50);
    if (!q) return;

    const { person_id, action_id, action_type } = req.query;

    // If action_id provided, get logs for that action
    if (action_id) {
      const logs = await lifecycleLogService.getLogsForAction(action_id as string, organizationId);
      return pageOf(res, logs, q);
    }

    // If person_id provided, get logs for that user
    if (person_id) {
      const result = await lifecycleLogService.getLogsForUser(organizationId, person_id as string, {
        actionType: action_type as any,
        limit: q.limit + 1,
        offset: q.offset,
      });
      return listReply(res, result.logs, q);
    }

    // Otherwise, return activity feed
    const result = await lifecycleLogService.getActivityFeed(organizationId, {
      actionType: action_type as any,
      limit: q.limit + 1,
      offset: q.offset,
    });

    return listReply(res, result.items, q);
  } catch (error: any) {
    logger.error('Error getting lifecycle logs', { error: error.message });
    return serverError(res, 'The lifecycle log could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/logs/errors:
 *   get:
 *     summary: Get recent errors
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Recent errors
 */
router.get('/logs/errors', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const q = readListQuery(req, res, 10);
    if (!q) return;

    const errors = await lifecycleLogService.getRecentErrors(organizationId, q.limit + 1, q.offset);
    return listReply(res, errors, q);
  } catch (error: any) {
    logger.error('Error getting lifecycle errors', { error: error.message });
    return serverError(res, 'The lifecycle errors could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/actions/{id}/summary:
 *   get:
 *     summary: Get action summary
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Action summary
 *       404:
 *         description: Action not found
 */
router.get('/actions/:id/summary', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const summary = await lifecycleLogService.getActionSummary(req.params.id, organizationId);
    if (!summary) return notFound(res, 'Action not found.');
    return ok(res, summary);
  } catch (error: any) {
    logger.error('Error getting action summary', { error: error.message });
    return serverError(res, 'The action summary could not be read.');
  }
});

// ==========================================
// LIFECYCLE REQUESTS
// ==========================================

/**
 * @openapi
 * /api/v1/lifecycle/requests:
 *   get:
 *     summary: List lifecycle requests
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *       - in: query
 *         name: request_type
 *         schema:
 *           type: string
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *       - in: query
 *         name: reports_to_id
 *         description: Only requests for a person who will report to this person.
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Lifecycle requests
 *       400:
 *         description: The retired reports-to parameter name or a bad list query
 */
router.get('/requests', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const q = readListQuery(req, res, 50);
    if (!q) return;
    // The Active and Completed tabs send two statuses, `approved,in_progress`.
    const statuses = readStatuses(req, res, REQUEST_STATUSES);
    if (statuses === null) return;

    const retired = retiredReportsToName(req.query);
    if (retired) return badRequest(res, retiredReportsToMessage(retired));
    const { request_type, search, requested_by, reports_to_id, from_date, to_date } = req.query;

    const result = await lifecycleRequestService.listRequests(organizationId, {
      status: statuses as RequestStatus[] | undefined,
      request_type: request_type as RequestType,
      requested_by: requested_by as string,
      reports_to_id: reports_to_id as string,
      from_date: from_date as string,
      to_date: to_date as string,
      search: search as string,
      limit: q.limit + 1,
      offset: q.offset,
    });

    return listReply(res, result.requests, q);
  } catch (error: any) {
    logger.error('Error listing lifecycle requests', { error: error.message });
    return serverError(res, 'The requests could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/requests/counts:
 *   get:
 *     summary: Get request counts by status
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Request counts
 */
router.get('/requests/counts', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const counts = await lifecycleRequestService.getRequestCounts(organizationId);
    return ok(res, counts);
  } catch (error: any) {
    logger.error('Error getting request counts', { error: error.message });
    return serverError(res, 'The request counts could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/requests:
 *   post:
 *     summary: Create a lifecycle request
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - request_type
 *               - email
 *               - first_name
 *               - last_name
 *             properties:
 *               request_type:
 *                 type: string
 *                 enum: [onboard, offboard, transfer]
 *               email:
 *                 type: string
 *               first_name:
 *                 type: string
 *               last_name:
 *                 type: string
 *               start_date:
 *                 type: string
 *               template_id:
 *                 type: string
 *               job_title_name:
 *                 type: string
 *                 description: The new person's job title (text)
 *               reports_to_id:
 *                 type: string
 *                 format: uuid
 *                 description: The person the new person will report to
 *     responses:
 *       201:
 *         description: Request created
 */
router.post('/requests', requirePermission('lifecycle:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const {
      request_type,
      email,
      first_name,
      last_name,
      personal_email,
      user_id,
      start_date,
      end_date,
      template_id,
      job_title_name,
      department_id,
      reports_to_id,
      location,
      metadata,
    } = req.body;

    // Validate required fields
    if (!request_type || !email || !first_name || !last_name) {
      return badRequest(res, 'request_type, email, first_name, and last_name are required.');
    }
    const retired = retiredReportsToName(req.body);
    if (retired) return badRequest(res, retiredReportsToMessage(retired));
    const retiredTitle = retiredJobTitleName(req.body);
    if (retiredTitle) return badRequest(res, retiredJobTitleMessage(retiredTitle));

    const request = await lifecycleRequestService.createRequest({
      organization_id: organizationId,
      request_type,
      email,
      first_name,
      last_name,
      personal_email,
      user_id,
      start_date,
      end_date,
      template_id,
      job_title_name,
      department_id,
      reports_to_id,
      location,
      metadata,
      requested_by: req.user?.userId,
    });

    return created(res, request);
  } catch (error: any) {
    logger.error('Error creating lifecycle request', { error: error.message });
    return serverError(res, 'The request could not be created.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/requests/{id}:
 *   get:
 *     summary: Get a lifecycle request
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Request details
 *       404:
 *         description: Request not found
 */
router.get('/requests/:id', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const request = await lifecycleRequestService.getRequest(req.params.id, organizationId);
    if (!request) return notFound(res, 'Request not found.');

    // Get associated tasks
    const { tasks } = await lifecycleTaskService.listTasks(organizationId, {
      request_id: req.params.id,
      limit: 100,
    });

    return ok(res, { ...request, tasks });
  } catch (error: any) {
    logger.error('Error getting lifecycle request', { error: error.message });
    return serverError(res, 'The request could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/requests/{id}:
 *   patch:
 *     summary: Update a lifecycle request
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Request updated
 *       404:
 *         description: Request not found
 */
router.patch('/requests/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const unknown = unknownRequestFields(req.body);
    if (unknown.length > 0) {
      return fail(res, 400, 'invalid_field', `Not an updatable field: ${unknown.join(', ')}.`, {
        fields: unknown,
        allowed: UPDATABLE_REQUEST_FIELDS,
      });
    }

    const request = await lifecycleRequestService.updateRequest(
      req.params.id,
      organizationId,
      req.body
    );
    if (!request) return notFound(res, 'Request not found.');

    return ok(res, request);
  } catch (error: any) {
    logger.error('Error updating lifecycle request', { error: error.message });
    return serverError(res, 'The request could not be updated.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/requests/{id}/approve:
 *   post:
 *     summary: Approve a lifecycle request
 *     description: >-
 *       Approves a pending request and creates the tasks of its template.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Request approved
 *       400:
 *         description: Cannot approve request
 *       404:
 *         description: Request not found
 */
router.post('/requests/:id/approve', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const request = await lifecycleRequestService.approveRequest(
      req.params.id,
      organizationId,
      req.user?.userId!
    );
    if (!request) return notFound(res, 'Request not found.');

    // Generate tasks from template timeline
    await timelineGeneratorService.generateFromRequest(request);

    // Refresh request to get updated task counts
    const updatedRequest = await lifecycleRequestService.getRequest(req.params.id, organizationId);

    return ok(res, updatedRequest);
  } catch (error: any) {
    return requestStepFailure(res, error, 'Error approving lifecycle request', 'The request could not be approved.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/requests/{id}/reject:
 *   post:
 *     summary: Reject a lifecycle request
 *     description: >-
 *       Rejects a pending request. No tasks are created.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Request rejected
 *       400:
 *         description: Cannot reject request
 *       404:
 *         description: Request not found
 */
router.post('/requests/:id/reject', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const { reason } = req.body;

    const request = await lifecycleRequestService.rejectRequest(
      req.params.id,
      organizationId,
      req.user?.userId!,
      reason
    );
    if (!request) return notFound(res, 'Request not found.');

    return ok(res, request);
  } catch (error: any) {
    return requestStepFailure(res, error, 'Error rejecting lifecycle request', 'The request could not be rejected.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/requests/{id}:
 *   delete:
 *     operationId: cancel_lifecycle_request
 *     summary: Cancel a lifecycle request
 *     description: >-
 *       Marks the request cancelled; it stays listed. Accounts and tasks already made for it are
 *       not undone.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Request cancelled
 *       400:
 *         description: Cannot cancel request
 *       404:
 *         description: Request not found
 */
router.delete('/requests/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const request = await lifecycleRequestService.cancelRequest(
      req.params.id,
      organizationId,
      req.user?.userId!
    );
    if (!request) return notFound(res, 'Request not found.');

    return ok(res, request);
  } catch (error: any) {
    return requestStepFailure(res, error, 'Error cancelling lifecycle request', 'The request could not be cancelled.');
  }
});

// ==========================================
// LIFECYCLE TASKS
// ==========================================

/**
 * @openapi
 * /api/v1/lifecycle/tasks:
 *   get:
 *     summary: List lifecycle tasks
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: request_id
 *         schema:
 *           type: string
 *       - in: query
 *         name: assignee_type
 *         schema:
 *           type: string
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *       - in: query
 *         name: overdue_only
 *         schema:
 *           type: boolean
 *     responses:
 *       200:
 *         description: Lifecycle tasks
 */
router.get('/tasks', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const q = readListQuery(req, res, 50);
    if (!q) return;

    const {
      request_id,
      user_id,
      assignee_type,
      assignee_id,
      status,
      category,
      overdue_only,
      due_before,
      due_after,
    } = req.query;

    const result = await lifecycleTaskService.listTasks(organizationId, {
      request_id: request_id as string,
      user_id: user_id as string,
      assignee_type: assignee_type as AssigneeType | AssigneeType[],
      assignee_id: assignee_id as string,
      status: status as TaskStatus | TaskStatus[],
      category: category as string,
      overdue_only: overdue_only === 'true',
      due_before: due_before as string,
      due_after: due_after as string,
      limit: q.limit + 1,
      offset: q.offset,
    });

    return listReply(res, result.tasks, q);
  } catch (error: any) {
    logger.error('Error listing lifecycle tasks', { error: error.message });
    return serverError(res, 'The tasks could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/tasks/my:
 *   get:
 *     operationId: list_my_lifecycle_tasks
 *     summary: Get my assigned tasks
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: My tasks
 */
router.get('/tasks/my', async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    if (!organizationId || !userId) return unauthorized(res, 'Authentication required.');
    const q = readListQuery(req, res, 50);
    if (!q) return;

    const statuses = readStatuses(req, res, TASK_STATUSES);
    if (statuses === null) return;

    const result = await lifecycleTaskService.getMyTasks(organizationId, userId, {
      status: statuses as TaskStatus[] | undefined,
      limit: q.limit + 1,
      offset: q.offset,
    });

    return listReply(res, result.tasks, q);
  } catch (error: any) {
    logger.error('Error getting my tasks', { error: error.message });
    return serverError(res, 'Your tasks could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/tasks/counts:
 *   get:
 *     summary: Get task counts
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Task counts
 */
router.get('/tasks/counts', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const { user_id } = req.query;

    const counts = await lifecycleTaskService.getTaskCounts(
      organizationId,
      user_id as string || req.user?.userId
    );

    return ok(res, counts);
  } catch (error: any) {
    logger.error('Error getting task counts', { error: error.message });
    return serverError(res, 'The task counts could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/tasks/overdue:
 *   get:
 *     operationId: list_overdue_lifecycle_tasks
 *     summary: Get overdue tasks
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Overdue tasks
 */
router.get('/tasks/overdue', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    const q = readListQuery(req, res);
    if (!q) return;

    const tasks = await lifecycleTaskService.getOverdueTasks(organizationId);
    return pageOf(res, tasks, q);
  } catch (error: any) {
    logger.error('Error getting overdue tasks', { error: error.message });
    return serverError(res, 'The overdue tasks could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/tasks/{id}:
 *   get:
 *     summary: Get a lifecycle task
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Task details
 *       404:
 *         description: Task not found
 */
/**
 * A task is worked by the person it is assigned to, or by someone holding
 * the lifecycle permission (read to see it, write to change it). Answers
 * 404 for a task the caller may not see, so its existence is not revealed.
 */
async function taskForCaller(req: Request, res: Response, permission: 'lifecycle:read' | 'lifecycle:write'): Promise<boolean> {
  const organizationId = req.user?.organizationId;
  if (!organizationId) {
    noOrganization(res);
    return false;
  }
  if (sessionHolds(req.user, permission)) return true;
  const task = await lifecycleTaskService.getTask(req.params.id, organizationId);
  if (!task || task.assignee_id !== req.user?.userId) {
    notFound(res, 'Task not found.');
    return false;
  }
  return true;
}

router.get('/tasks/:id', async (req: Request, res: Response) => {
  try {
    if (!(await taskForCaller(req, res, 'lifecycle:read'))) return;
    const organizationId = req.user!.organizationId!;

    const task = await lifecycleTaskService.getTask(req.params.id, organizationId);
    if (!task) return notFound(res, 'Task not found.');
    return ok(res, task);
  } catch (error: any) {
    logger.error('Error getting lifecycle task', { error: error.message });
    return serverError(res, 'The task could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/tasks/{id}/complete:
 *   post:
 *     summary: Complete a lifecycle task
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               notes:
 *                 type: string
 *     responses:
 *       200:
 *         description: Task completed
 *       400:
 *         description: Cannot complete task
 *       404:
 *         description: Task not found
 */
router.post('/tasks/:id/complete', async (req: Request, res: Response) => {
  try {
    if (!(await taskForCaller(req, res, 'lifecycle:write'))) return;
    const organizationId = req.user!.organizationId!;

    const { notes } = req.body ?? {};

    const task = await lifecycleTaskService.completeTask(
      req.params.id,
      organizationId,
      req.user?.userId!,
      notes
    );
    if (!task) return notFound(res, 'Task not found.');
    return ok(res, task);
  } catch (error: any) {
    return stepFailure(res, error, 'Error completing lifecycle task', 'The task could not be completed.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/tasks/{id}/skip:
 *   post:
 *     summary: Skip a lifecycle task
 *     description: >-
 *       Closes the task without doing it.
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason:
 *                 type: string
 *     responses:
 *       200:
 *         description: Task skipped
 *       400:
 *         description: Cannot skip task
 *       404:
 *         description: Task not found
 */
router.post('/tasks/:id/skip', async (req: Request, res: Response) => {
  try {
    if (!(await taskForCaller(req, res, 'lifecycle:write'))) return;
    const organizationId = req.user!.organizationId!;

    const { reason } = req.body ?? {};

    const task = await lifecycleTaskService.skipTask(
      req.params.id,
      organizationId,
      req.user?.userId!,
      reason
    );
    if (!task) return notFound(res, 'Task not found.');
    return ok(res, task);
  } catch (error: any) {
    return stepFailure(res, error, 'Error skipping lifecycle task', 'The task could not be skipped.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/tasks/{id}/start:
 *   post:
 *     summary: Mark task as in progress
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Task started
 *       404:
 *         description: Task not found
 */
router.post('/tasks/:id/start', async (req: Request, res: Response) => {
  try {
    if (!(await taskForCaller(req, res, 'lifecycle:write'))) return;
    const organizationId = req.user!.organizationId!;

    const task = await lifecycleTaskService.startTask(req.params.id, organizationId);
    if (!task) return notFound(res, 'Task not found or not pending.');
    return ok(res, task);
  } catch (error: any) {
    return stepFailure(res, error, 'Error starting lifecycle task', 'The task could not be started.');
  }
});

// ==========================================
// DASHBOARD DATA
// ==========================================

/**
 * @openapi
 * /api/v1/lifecycle/dashboard/metrics:
 *   get:
 *     summary: Get HR dashboard metrics
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Dashboard metrics
 */
router.get('/dashboard/metrics', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    if (!organizationId) return noOrganization(res);

    // Get request counts
    const requestCounts = await lifecycleRequestService.getRequestCounts(organizationId);
    // Onboardings only: an approved offboarding is not an active onboarding.
    const onboardCounts = await lifecycleRequestService.getRequestCounts(organizationId, 'onboard');

    // Get task counts for current user
    const taskCounts = await lifecycleTaskService.getTaskCounts(organizationId, userId);

    // Get overdue tasks count
    const overdueTasks = await lifecycleTaskService.getOverdueTasks(organizationId);

    // Calculate completed this month (from request counts)
    const completedThisMonth = requestCounts.completed || 0;

    // Not measured yet. This was a fixed 14 shown as if measured; null tells
    // the screen to say nothing rather than invent a figure.
    const avgOnboardingDays: number | null = null;

    return ok(res, {
        pending_requests: requestCounts.pending || 0,
        // An approved request is active: its tasks exist and its start date is
        // coming. Counting only in_progress showed 0 while Requests showed 2.
        active_onboardings: (onboardCounts.approved || 0) + (onboardCounts.in_progress || 0),
        overdue_tasks_count: overdueTasks.length,
        my_tasks_count: taskCounts.pending + taskCounts.in_progress,
        completed_this_month: completedThisMonth,
        avg_onboarding_days: avgOnboardingDays,
    });
  } catch (error: any) {
    logger.error('Error getting dashboard metrics', { error: error.message });
    return serverError(res, 'The dashboard figures could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/dashboard/active-onboardings:
 *   get:
 *     summary: Get active onboardings for dashboard
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Active onboardings with progress
 */
router.get('/dashboard/active-onboardings', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    // Approved and in-progress requests (approved ones have tasks already)
    const { requests } = await lifecycleRequestService.listRequests(organizationId, {
      status: ['approved', 'in_progress'] as RequestStatus[],
      request_type: 'onboard',
      limit: 20,
    });

    // Enrich with task data
    const onboardings = await Promise.all(
      requests.map(async (request: any) => {
        const progress = await onboardingProgress(organizationId, request.id);

        // Determine status
        let status: 'on_track' | 'at_risk' | 'overdue' = 'on_track';
        if (progress.overdue_tasks > 0) {
          status = 'overdue';
        } else if (progress.progress_percentage < 50 && isBeforeToday(request.start_date)) {
          status = 'at_risk';
        }

        return {
          id: request.id,
          user_name: `${request.first_name} ${request.last_name}`,
          user_email: request.email,
          start_date: request.start_date,
          template_name: request.template_name || 'Default Template',
          department: request.department_name,
          reports_to_name: request.reports_to_name,
          ...progress,
          status,
        };
      })
    );

    return ok(res, { onboardings });
  } catch (error: any) {
    logger.error('Error getting active onboardings', { error: error.message });
    return serverError(res, 'The active onboardings could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/dashboard/attention:
 *   get:
 *     summary: Get items requiring attention
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Attention items
 */
router.get('/dashboard/attention', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const items: Array<{
      id: string;
      type: 'overdue_task' | 'stale_request' | 'blocked_onboarding';
      title: string;
      description: string;
      severity: 'warning' | 'critical';
      days_overdue?: number;
      related_user?: string;
    }> = [];

    // Get overdue tasks
    const overdueTasks = await lifecycleTaskService.getOverdueTasks(organizationId);
    for (const task of overdueTasks.slice(0, 5)) {
      const daysOverdue = Math.floor(
        (Date.now() - new Date(task.due_date!).getTime()) / (1000 * 60 * 60 * 24)
      );

      items.push({
        id: task.id,
        type: 'overdue_task',
        title: task.title,
        description: `Assigned to ${task.assignee_type}`,
        severity: daysOverdue > 3 ? 'critical' : 'warning',
        days_overdue: daysOverdue,
        related_user: (task as any).user_name || undefined,
      });
    }

    // Get stale pending requests (pending for more than 3 days)
    const { requests: pendingRequests } = await lifecycleRequestService.listRequests(organizationId, {
      status: 'pending',
      limit: 10,
    });

    for (const request of pendingRequests) {
      const daysWaiting = Math.floor(
        (Date.now() - new Date(request.created_at).getTime()) / (1000 * 60 * 60 * 24)
      );

      if (daysWaiting >= 3) {
        items.push({
          id: request.id,
          type: 'stale_request',
          title: `${request.request_type} request pending`,
          description: `For ${request.first_name} ${request.last_name}`,
          severity: daysWaiting > 5 ? 'critical' : 'warning',
          days_overdue: daysWaiting,
          related_user: `${request.first_name} ${request.last_name}`,
        });
      }
    }

    return ok(res, { items });
  } catch (error: any) {
    logger.error('Error getting attention items', { error: error.message });
    return serverError(res, 'The items needing attention could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/dashboard/manager:
 *   get:
 *     summary: Get manager dashboard data
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Manager dashboard data
 */
router.get('/dashboard/manager', async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    if (!organizationId || !userId) return unauthorized(res, 'Authentication required.');

    // Get requests where current user is the manager
    const { requests: teamOnboardings, total: teamOnboardingsTotal } = await lifecycleRequestService.listRequests(organizationId, {
      reports_to_id: userId,
      status: ['approved', 'in_progress'] as RequestStatus[],
      request_type: 'onboard',
      limit: 10,
    });

    // Get my pending tasks
    const { tasks: myTasks, total: myTasksTotal } = await lifecycleTaskService.getMyTasks(organizationId, userId, {
      status: ['pending', 'in_progress'],
      limit: 10,
    });

    // Get upcoming starts (next 30 days)
    const thirtyDaysFromNow = new Date();
    thirtyDaysFromNow.setDate(thirtyDaysFromNow.getDate() + 30);
    const today = new Date().toISOString().split('T')[0];

    const { requests: upcomingStarts } = await lifecycleRequestService.listRequests(organizationId, {
      reports_to_id: userId,
      status: ['approved', 'in_progress'] as RequestStatus[],
      request_type: 'onboard',
      from_date: today,
      to_date: thirtyDaysFromNow.toISOString().split('T')[0],
      limit: 10,
    });

    // Progress from the tasks, as the HR dashboard counts it. The stored
    // progress_percentage is never updated, so this page showed 0% for an
    // onboarding the HR dashboard showed at 1/3 (2026-12-01).
    const progressByRequest = new Map<string, number>(
      await Promise.all(teamOnboardings.map(async (r: any) =>
        [r.id, (await onboardingProgress(organizationId, r.id)).progress_percentage] as [string, number]))
    );

    // Calculate metrics
    const overdueMyTasks = myTasks.filter(
      (t: any) => isBeforeToday(t.due_date) && t.status !== 'completed' && t.status !== 'skipped'
    );

    return ok(res, {
        team_onboardings: {
          items: teamOnboardings.map((r: any) => ({
            id: r.id,
            user_name: `${r.first_name} ${r.last_name}`,
            email: r.email,
            start_date: r.start_date,
            status: r.status,
            department: r.department_name,
            job_title_name: r.job_title_name,
            progress_percentage: progressByRequest.get(r.id) ?? 0,
          })),
          total: teamOnboardingsTotal,
        },
        my_tasks: {
          items: myTasks.map((t: any) => ({
            id: t.id,
            title: t.title,
            description: t.description,
            due_date: t.due_date,
            status: t.status,
            category: t.category,
            priority: t.priority,
            user_name: t.user_name,
          })),
          total: myTasksTotal,
        },
        upcoming_starts: upcomingStarts.map((r: any) => ({
          id: r.id,
          user_name: `${r.first_name} ${r.last_name}`,
          email: r.email,
          start_date: r.start_date,
          department: r.department_name,
          job_title_name: r.job_title_name,
        })),
        metrics: {
          team_onboardings_count: teamOnboardingsTotal,
          my_pending_tasks_count: myTasks.filter((t: any) => t.status === 'pending').length,
          my_in_progress_tasks_count: myTasks.filter((t: any) => t.status === 'in_progress').length,
          overdue_tasks_count: overdueMyTasks.length,
          upcoming_starts_count: upcomingStarts.length,
        },
    });
  } catch (error: any) {
    logger.error('Error getting manager dashboard', { error: error.message });
    return serverError(res, 'The manager dashboard could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/dashboard/team-onboardings:
 *   get:
 *     summary: Get team onboardings for manager
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Team onboardings with progress
 */
router.get('/dashboard/team-onboardings', async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    if (!organizationId || !userId) return unauthorized(res, 'Authentication required.');

    const q = readListQuery(req, res, 20);
    if (!q) return;

    // Get requests where current user is the manager
    const { requests } = await lifecycleRequestService.listRequests(organizationId, {
      reports_to_id: userId,
      status: ['approved', 'in_progress'] as RequestStatus[],
      request_type: 'onboard',
      limit: q.limit + 1,
      offset: q.offset,
    });

    // Enrich with task data
    const onboardings = await Promise.all(
      requests.map(async (request: any) => {
        const { tasks } = await lifecycleTaskService.listTasks(organizationId, {
          request_id: request.id,
        });

        const totalTasks = tasks.length;
        const completedTasks = tasks.filter((t: any) => t.status === 'completed' || t.status === 'skipped').length;
        const myPendingTasks = tasks.filter(
          (t: any) => t.assignee_id === userId && (t.status === 'pending' || t.status === 'in_progress')
        ).length;
        const progressPercentage = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

        return {
          id: request.id,
          user_name: `${request.first_name} ${request.last_name}`,
          user_email: request.email,
          start_date: request.start_date,
          job_title_name: request.job_title_name,
          department: request.department_name,
          status: request.status,
          total_tasks: totalTasks,
          completed_tasks: completedTasks,
          my_pending_tasks: myPendingTasks,
          progress_percentage: progressPercentage,
        };
      })
    );

    return listReply(res, onboardings, q);
  } catch (error: any) {
    logger.error('Error getting team onboardings', { error: error.message });
    return serverError(res, 'The team onboardings could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/dashboard:
 *   get:
 *     summary: Get lifecycle dashboard data
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Dashboard data
 */
router.get('/dashboard', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    if (!organizationId) return noOrganization(res);

    // Get request counts
    const requestCounts = await lifecycleRequestService.getRequestCounts(organizationId);

    // Get active onboardings
    const activeOnboardings = await lifecycleRequestService.getActiveOnboardings(organizationId);

    // Get task counts for current user
    const taskCounts = await lifecycleTaskService.getTaskCounts(organizationId, userId);

    // Get overdue tasks
    const overdueTasks = await lifecycleTaskService.getOverdueTasks(organizationId);

    return ok(res, {
        requests: requestCounts,
        active_onboardings: activeOnboardings,
        tasks: taskCounts,
        overdue_tasks: overdueTasks.slice(0, 5), // Top 5 overdue
    });
  } catch (error: any) {
    logger.error('Error getting lifecycle dashboard', { error: error.message });
    return serverError(res, 'The lifecycle dashboard could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/lifecycle/templates/{id}/preview-tasks:
 *   get:
 *     operationId: preview_lifecycle_template_tasks
 *     summary: Preview tasks that would be generated from a template
 *     tags: [Lifecycle]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: start_date
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Task preview
 */
router.get('/templates/:id/preview-tasks', requirePermission('lifecycle:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const { start_date } = req.query;
    if (!start_date) return badRequest(res, 'start_date is required.');

    const preview = await timelineGeneratorService.previewTasks(
      req.params.id,
      organizationId,
      start_date as string
    );

    return ok(res, preview);
  } catch (error: any) {
    logger.error('Error previewing tasks', { error: error.message });
    return serverError(res, 'The task preview could not be built.');
  }
});

export default router;
