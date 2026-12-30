/**
 * Settings > Email: the organization's outgoing email provider.
 *
 *   GET  /settings/email           core settings.email.get (404 before the first save)
 *   PUT  /settings/email           core settings.email.update: save provider, provider settings and sender
 *   GET  /settings/email/config    the provider settings without credentials, for the form
 *   POST /settings/email/test      send a test email to the signed-in admin
 *   GET  /settings/email/attempts  recent send attempts (the send log)
 *   GET  /settings/email/queue     outgoing queue: switch, limit, counts, unsent emails
 *   PUT  /settings/email/queue     pause or resume sending, change the limit
 *   POST /settings/email/queue/:id/retry    try a failed or cancelled email again
 *   POST /settings/email/queue/:id/cancel   do not send a waiting email
 *   POST /settings/email/queue/cancel-waiting  cancel every waiting email
 *
 * Admin only: these read and change organization-wide configuration.
 * Credentials are validated with the @obilabs/email provider schemas, stored
 * encrypted, and never returned (services/email-delivery.service.ts).
 */
import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import {
  getEmailSettingsCore,
  getEmailSettingsView,
  getStoredConfig,
  listRecentAttempts,
  saveEmailSettings,
  sendTestEmail,
  validateEmailSettingsInput,
} from '../services/email-delivery.service.js';
import {
  cancelAllWaiting,
  cancelQueuedEmail,
  getQueueOverview,
  retryQueuedEmail,
  setQueueControls,
  type EmailOutcome,
} from '../services/email-queue.service.js';
import { MAX_RATE_PER_MINUTE, MIN_RATE_PER_MINUTE } from '../lib/email-queue-policy.js';
import { securityAudit } from '../services/security-audit.service.js';
import { badRequest, fail, notFound, ok, serverError } from '../lib/api-reply.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { logger } from '../utils/logger.js';

const router = Router();

/** Field names this API had before they were snake_case: refused, naming the new one. */
const refuseOldNames = refuseRetiredNames({ ratePerMinute: 'rate_per_minute' });

// Test sends: at most 5 per admin per rolling hour (per process).
const TEST_WINDOW_MS = 60 * 60 * 1000;
const TEST_MAX = 5;
const testSends = new Map<string, number[]>();

/** Counts a test send; answers how many seconds to wait when there were too many, or 0. */
function consumeTestSend(userId: string): number {
  const now = Date.now();
  const recent = (testSends.get(userId) ?? []).filter((t) => now - t < TEST_WINDOW_MS);
  if (recent.length >= TEST_MAX) {
    return Math.max(1, Math.ceil((recent[0] + TEST_WINDOW_MS - now) / 1000));
  }
  recent.push(now);
  testSends.set(userId, recent);
  return 0;
}

/** Test hook. */
export function resetTestSendLimitForTests(): void {
  testSends.clear();
}

/** A sender error code ('email-not-configured') as an error-shape code ('email_not_configured'). */
function snakeCode(code: string): string {
  const snake = code.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[a-z][a-z0-9_]*$/.test(snake) ? snake : 'send_failed';
}

/**
 * @openapi
 * /settings/email:
 *   get:
 *     summary: Get the outgoing email settings
 *     description: Core settings.email.get. Provider, sender, last results and the queue controls; the provider config is never returned (`has_config` says whether one is saved). 404 before the first save.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     responses:
 *       200: { description: Email settings without credentials }
 *       401: { $ref: '#/components/responses/Unauthorized' }
 *       403: { $ref: '#/components/responses/Forbidden' }
 */
router.get('/', requirePermission('settings:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return badRequest(res, 'No organization context');
    }
    const settings = await getEmailSettingsCore(organizationId);
    if (!settings) return notFound(res, 'Email is not set up yet.');
    return ok(res, settings);
  } catch (error: any) {
    logger.error('Failed to load email settings', { error: error?.message });
    return serverError(res, 'Failed to load email settings');
  }
});

/**
 * @openapi
 * /settings/email/config:
 *   get:
 *     summary: The provider settings for the form
 *     description: |
 *       `{ provider, configured, config_unreadable, config, secret_fields }`:
 *       the provider fields that are not credentials, and which credentials
 *       are saved. Credentials are never returned.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     responses:
 *       200: { description: Provider settings without credentials }
 *       401: { $ref: '#/components/responses/Unauthorized' }
 *       403: { $ref: '#/components/responses/Forbidden' }
 */
router.get('/config', requirePermission('settings:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return badRequest(res, 'No organization context');
    }
    const view = await getEmailSettingsView(organizationId);
    return ok(res, {
      provider: view.provider,
      configured: view.configured,
      config_unreadable: view.configUnreadable,
      config: view.config,
      secret_fields: view.secretFields,
    });
  } catch (error: any) {
    logger.error('Failed to load email settings', { error: error?.message });
    return serverError(res, 'Failed to load email settings');
  }
});

/**
 * @openapi
 * /settings/email:
 *   put:
 *     summary: Save the outgoing email settings
 *     description: |
 *       Body: provider, config (provider fields), from_address, from_name,
 *       reply_to. A credential left blank keeps the saved one for the same
 *       provider. Admin only.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     responses:
 *       200: { description: "Core settings.email.update: the saved settings" }
 *       400: { $ref: '#/components/responses/ValidationError' }
 *       401: { $ref: '#/components/responses/Unauthorized' }
 *       403: { $ref: '#/components/responses/Forbidden' }
 */
router.put('/', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return badRequest(res, 'No organization context');
    }
    const stored = await getStoredConfig(organizationId);
    const validated = validateEmailSettingsInput(req.body, stored);
    if (validated.ok === false) {
      return badRequest(res, 'Validation failed', validated.errors);
    }
    await saveEmailSettings(organizationId, validated.value);
    logger.info('Email settings saved', {
      organizationId,
      userId: req.user?.userId,
      provider: validated.value.provider,
    });
    const settings = await getEmailSettingsCore(organizationId);
    if (!settings) return serverError(res, 'Failed to save email settings');
    return ok(res, settings);
  } catch (error: any) {
    logger.error('Failed to save email settings', { error: error?.message });
    return serverError(res, 'Failed to save email settings');
  }
});

/**
 * @openapi
 * /settings/email/test:
 *   post:
 *     summary: Send a test email to the signed-in admin
 *     description: Uses the saved settings. Limited to 5 per admin per hour. Admin only.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     responses:
 *       200: { description: Test email sent }
 *       400: { description: Email is not configured, or the provider refused the message }
 *       429: { description: Too many test emails }
 */
router.post('/test', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const to = req.user?.email;
    if (!organizationId || !to) {
      return badRequest(res, 'No organization or email address for this account');
    }
    const waitSeconds = consumeTestSend(req.user!.userId);
    if (waitSeconds > 0) {
      res.setHeader('Retry-After', String(waitSeconds));
      return fail(
        res,
        429,
        'rate_limited',
        `Too many test emails. Try again in ${Math.ceil(waitSeconds / 60)} minutes.`,
      );
    }
    const result = await sendTestEmail(organizationId, to);
    if (!result.success) {
      // The sender's codes are kebab-case ('email-not-configured'); the error shape is snake_case.
      return fail(
        res,
        400,
        snakeCode(result.error?.code ?? 'send-failed'),
        result.error?.message ?? 'The test email was not sent.',
      );
    }
    return ok(res, { sent: true, to });
  } catch (error: any) {
    logger.error('Email test send failed', { error: error?.message });
    return serverError(res, 'The test email was not sent.');
  }
});

/**
 * @openapi
 * /settings/email/attempts:
 *   get:
 *     summary: Recent outgoing email attempts
 *     description: Recipient, subject, purpose and outcome of recent sends, newest first. No message bodies. Admin only.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 25 }
 *     responses:
 *       200: { description: Array of attempts }
 */
router.get('/attempts', requirePermission('settings:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return badRequest(res, 'No organization context');
    }
    const limit = Number(req.query.limit ?? 25);
    return ok(res, await listRecentAttempts(organizationId, limit));
  } catch (error: any) {
    logger.error('Failed to list email attempts', { error: error?.message });
    return serverError(res, 'Failed to list email attempts');
  }
});

/** Where a retried email stands, as this API answers it. */
function retryOutcome(outcome: EmailOutcome) {
  switch (outcome.state) {
    case 'sent':
      return { state: outcome.state, queue_id: outcome.queueId };
    case 'queued':
      return {
        state: outcome.state, queue_id: outcome.queueId, reason: outcome.reason,
        next_attempt_at: outcome.nextAttemptAt, last_error: outcome.lastError,
      };
    case 'failed':
      return { state: outcome.state, queue_id: outcome.queueId, code: outcome.code, message: outcome.message };
    case 'duplicate':
      return { state: outcome.state, queue_id: outcome.queueId, existing_status: outcome.existingStatus };
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function auditQueueAction(
  req: Request,
  action: string,
  changes: Record<string, unknown>,
  targetId?: string,
): Promise<void> {
  await securityAudit.log({
    action,
    actionCategory: 'admin',
    actorId: req.user?.userId,
    actorEmail: req.user?.email,
    actorIp: req.ip || undefined,
    actorUserAgent: req.get('User-Agent') || undefined,
    targetType: 'email_queue',
    targetId,
    organizationId: req.user?.organizationId,
    outcome: 'success',
    changesAfter: changes,
  });
}

/**
 * @openapi
 * /settings/email/queue:
 *   get:
 *     summary: The outgoing email queue
 *     description: |
 *       Whether sending is paused, the sending limit per minute, how many
 *       emails are waiting, sending, sent, failed or cancelled, and the ones
 *       not sent (recipient, kind, attempts, last error). Never a message
 *       body or a link. Admin only.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     responses:
 *       200: { description: Queue overview }
 */
router.get('/queue', requirePermission('settings:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return badRequest(res, 'No organization context');
    }
    return ok(res, await getQueueOverview(organizationId));
  } catch (error: any) {
    logger.error('Failed to load the email queue', { error: error?.message });
    return serverError(res, 'Failed to load the email queue');
  }
});

/**
 * @openapi
 * /settings/email/queue:
 *   put:
 *     summary: Pause or resume sending, or change the sending limit
 *     description: Give `paused`, `rate_per_minute` or both. Needs `settings:write`.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             minProperties: 1
 *             properties:
 *               paused:
 *                 type: boolean
 *                 description: true pauses sending, false resumes it
 *               rate_per_minute:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 600
 *                 description: The most emails sent in a minute
 *     responses:
 *       200: { description: Queue overview after the change }
 *       400: { $ref: '#/components/responses/ValidationError' }
 *       409: { description: Email has not been set up yet }
 */
router.put('/queue', requirePermission('settings:write'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return badRequest(res, 'No organization context');
    }
    const { paused, rate_per_minute: ratePerMinute } = req.body ?? {};
    const errors: Array<{ field: string; message: string }> = [];
    if (paused !== undefined && typeof paused !== 'boolean') {
      errors.push({ field: 'paused', message: 'Must be true or false' });
    }
    if (
      ratePerMinute !== undefined &&
      (!Number.isInteger(ratePerMinute) || ratePerMinute < MIN_RATE_PER_MINUTE || ratePerMinute > MAX_RATE_PER_MINUTE)
    ) {
      errors.push({
        field: 'rate_per_minute',
        message: `Must be a whole number from ${MIN_RATE_PER_MINUTE} to ${MAX_RATE_PER_MINUTE}`,
      });
    }
    if (paused === undefined && ratePerMinute === undefined) {
      errors.push({ field: 'body', message: 'Give paused or rate_per_minute' });
    }
    if (errors.length > 0) return badRequest(res, 'Validation failed', errors);

    const saved = await setQueueControls(organizationId, { paused, ratePerMinute }, req.user?.userId ?? null);
    if (!saved) {
      return fail(res, 409, 'not_set_up', 'Set up email first.');
    }
    await auditQueueAction(req, paused === true ? 'email.queue_paused' : paused === false ? 'email.queue_resumed' : 'email.queue_limit_changed', {
      paused,
      rate_per_minute: ratePerMinute,
    });
    return ok(res, await getQueueOverview(organizationId));
  } catch (error: any) {
    logger.error('Failed to change the email queue', { error: error?.message });
    return serverError(res, 'Failed to change the email queue');
  }
});

/**
 * @openapi
 * /settings/email/queue/{id}/retry:
 *   post:
 *     operationId: retry_queued_email
 *     summary: Try a failed or cancelled email again
 *     description: The email is built again from the current data and tried now, unless sending is paused or at its limit. Admin only.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200: { description: Where the email stands now (sent, queued or failed) }
 *       404: { description: No failed or cancelled email with this id }
 *       409: { description: An equal email is already waiting }
 */
router.post('/queue/:id/retry', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return badRequest(res, 'No organization context');
    }
    const id = String(req.params['id']);
    if (!UUID_RE.test(id)) return notFound(res, 'No failed or cancelled email with this id');
    const result = await retryQueuedEmail(organizationId, id);
    if (result.result === 'not-found') {
      return notFound(res, 'No failed or cancelled email with this id');
    }
    if (result.result === 'duplicate') {
      return fail(res, 409, 'conflict', 'An equal email is already waiting to be sent.');
    }
    await auditQueueAction(req, 'email.queue_retry', { state: result.outcome.state }, id);
    return ok(res, retryOutcome(result.outcome));
  } catch (error: any) {
    logger.error('Failed to retry a queued email', { error: error?.message });
    return serverError(res, 'Failed to retry the email');
  }
});

/**
 * @openapi
 * /settings/email/queue/{id}/cancel:
 *   post:
 *     operationId: cancel_waiting_email
 *     summary: Do not send a waiting email
 *     description: >-
 *       The email stays listed as cancelled and can be tried again later.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200: { description: Cancelled }
 *       404: { description: No waiting email with this id }
 */
router.post('/queue/:id/cancel', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return badRequest(res, 'No organization context');
    }
    const id = String(req.params['id']);
    if (!UUID_RE.test(id) || !(await cancelQueuedEmail(organizationId, id))) {
      return notFound(res, 'No waiting email with this id');
    }
    await auditQueueAction(req, 'email.queue_cancel', {}, id);
    return ok(res, { cancelled: true });
  } catch (error: any) {
    logger.error('Failed to cancel a queued email', { error: error?.message });
    return serverError(res, 'Failed to cancel the email');
  }
});

/**
 * @openapi
 * /settings/email/queue/cancel-waiting:
 *   post:
 *     operationId: cancel_all_waiting_emails
 *     summary: Cancel every waiting email
 *     description: For stopping a run of unwanted emails, after pausing. Emails already sent are not affected. Admin only.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     responses:
 *       200: { description: How many were cancelled }
 */
router.post('/queue/cancel-waiting', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return badRequest(res, 'No organization context');
    }
    const cancelled = await cancelAllWaiting(organizationId);
    await auditQueueAction(req, 'email.queue_cancel_waiting', { cancelled });
    return ok(res, { cancelled });
  } catch (error: any) {
    logger.error('Failed to cancel waiting emails', { error: error?.message });
    return serverError(res, 'Failed to cancel the waiting emails');
  }
});

export default router;
