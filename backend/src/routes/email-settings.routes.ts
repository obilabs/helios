/**
 * Settings > Email: the organization's outgoing email provider.
 *
 *   GET  /settings/email           current settings, credentials removed
 *   PUT  /settings/email           save provider, provider settings and sender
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
} from '../services/email-queue.service.js';
import { MAX_RATE_PER_MINUTE, MIN_RATE_PER_MINUTE } from '../lib/email-queue-policy.js';
import { securityAudit } from '../services/security-audit.service.js';
import { successResponse, errorResponse, validationErrorResponse } from '../utils/response.js';
import { ErrorCode } from '../types/error-codes.js';
import { logger } from '../utils/logger.js';

const router = Router();

// Test sends: at most 5 per admin per rolling hour (per process).
const TEST_WINDOW_MS = 60 * 60 * 1000;
const TEST_MAX = 5;
const testSends = new Map<string, number[]>();

function consumeTestSend(userId: string): { ok: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  const recent = (testSends.get(userId) ?? []).filter((t) => now - t < TEST_WINDOW_MS);
  if (recent.length >= TEST_MAX) {
    return { ok: false, retryAfterSeconds: Math.ceil((recent[0] + TEST_WINDOW_MS - now) / 1000) };
  }
  recent.push(now);
  testSends.set(userId, recent);
  return { ok: true, retryAfterSeconds: 0 };
}

/** Test hook. */
export function resetTestSendLimitForTests(): void {
  testSends.clear();
}

/**
 * @openapi
 * /settings/email:
 *   get:
 *     summary: Get the outgoing email settings
 *     description: Provider, sender and last results. Credentials are never returned; `secretFields` says which are saved. Admin only.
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
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'No organization context');
    }
    return successResponse(res, await getEmailSettingsView(organizationId));
  } catch (error: any) {
    logger.error('Failed to load email settings', { error: error?.message });
    return errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to load email settings');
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
 *       200: { description: Saved settings without credentials }
 *       400: { $ref: '#/components/responses/ValidationError' }
 *       401: { $ref: '#/components/responses/Unauthorized' }
 *       403: { $ref: '#/components/responses/Forbidden' }
 */
router.put('/', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'No organization context');
    }
    const stored = await getStoredConfig(organizationId);
    const validated = validateEmailSettingsInput(req.body, stored);
    if (validated.ok === false) {
      return validationErrorResponse(res, validated.errors);
    }
    await saveEmailSettings(organizationId, validated.value);
    logger.info('Email settings saved', {
      organizationId,
      userId: req.user?.userId,
      provider: validated.value.provider,
    });
    return successResponse(res, await getEmailSettingsView(organizationId));
  } catch (error: any) {
    logger.error('Failed to save email settings', { error: error?.message });
    return errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to save email settings');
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
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'No organization or email address for this account');
    }
    const limit = consumeTestSend(req.user!.userId);
    if (!limit.ok) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      return errorResponse(
        res,
        ErrorCode.RATE_LIMIT_EXCEEDED,
        `Too many test emails. Try again in ${Math.ceil(limit.retryAfterSeconds / 60)} minutes.`,
        null,
        429,
      );
    }
    const result = await sendTestEmail(organizationId, to);
    if (!result.success) {
      return errorResponse(
        res,
        result.error?.code ?? 'send-failed',
        result.error?.message ?? 'The test email was not sent.',
        null,
        400,
      );
    }
    return successResponse(res, { sent: true, to });
  } catch (error: any) {
    logger.error('Email test send failed', { error: error?.message });
    return errorResponse(res, ErrorCode.INTERNAL_ERROR, 'The test email was not sent.');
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
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'No organization context');
    }
    const limit = Number(req.query.limit ?? 25);
    return successResponse(res, await listRecentAttempts(organizationId, limit));
  } catch (error: any) {
    logger.error('Failed to list email attempts', { error: error?.message });
    return errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to list email attempts');
  }
});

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
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'No organization context');
    }
    return successResponse(res, await getQueueOverview(organizationId));
  } catch (error: any) {
    logger.error('Failed to load the email queue', { error: error?.message });
    return errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to load the email queue');
  }
});

/**
 * @openapi
 * /settings/email/queue:
 *   put:
 *     summary: Pause or resume sending, or change the sending limit
 *     description: Body `{ paused?: boolean, ratePerMinute?: number }`. Admin only.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     responses:
 *       200: { description: Queue overview after the change }
 *       400: { $ref: '#/components/responses/ValidationError' }
 *       409: { description: Email has not been set up yet }
 */
router.put('/queue', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'No organization context');
    }
    const { paused, ratePerMinute } = req.body ?? {};
    const errors: Array<{ field: string; message: string }> = [];
    if (paused !== undefined && typeof paused !== 'boolean') {
      errors.push({ field: 'paused', message: 'Must be true or false' });
    }
    if (
      ratePerMinute !== undefined &&
      (!Number.isInteger(ratePerMinute) || ratePerMinute < MIN_RATE_PER_MINUTE || ratePerMinute > MAX_RATE_PER_MINUTE)
    ) {
      errors.push({
        field: 'ratePerMinute',
        message: `Must be a whole number from ${MIN_RATE_PER_MINUTE} to ${MAX_RATE_PER_MINUTE}`,
      });
    }
    if (paused === undefined && ratePerMinute === undefined) {
      errors.push({ field: 'body', message: 'Give paused or ratePerMinute' });
    }
    if (errors.length > 0) return validationErrorResponse(res, errors);

    const saved = await setQueueControls(organizationId, { paused, ratePerMinute }, req.user?.userId ?? null);
    if (!saved) {
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'Set up email first.', null, 409);
    }
    await auditQueueAction(req, paused === true ? 'email.queue_paused' : paused === false ? 'email.queue_resumed' : 'email.queue_limit_changed', {
      paused,
      ratePerMinute,
    });
    return successResponse(res, await getQueueOverview(organizationId));
  } catch (error: any) {
    logger.error('Failed to change the email queue', { error: error?.message });
    return errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to change the email queue');
  }
});

/**
 * @openapi
 * /settings/email/queue/{id}/retry:
 *   post:
 *     summary: Try a failed or cancelled email again
 *     description: The email is built again from the current data and tried now, unless sending is paused or at its limit. Admin only.
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     responses:
 *       200: { description: Where the email stands now (sent, queued or failed) }
 *       404: { description: No failed or cancelled email with this id }
 *       409: { description: An equal email is already waiting }
 */
router.post('/queue/:id/retry', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'No organization context');
    }
    const id = String(req.params['id']);
    if (!UUID_RE.test(id)) return errorResponse(res, ErrorCode.NOT_FOUND, 'No failed or cancelled email with this id', null, 404);
    const result = await retryQueuedEmail(organizationId, id);
    if (result.result === 'not-found') {
      return errorResponse(res, ErrorCode.NOT_FOUND, 'No failed or cancelled email with this id', null, 404);
    }
    if (result.result === 'duplicate') {
      return errorResponse(res, ErrorCode.CONFLICT, 'An equal email is already waiting to be sent.', null, 409);
    }
    await auditQueueAction(req, 'email.queue_retry', { state: result.outcome.state }, id);
    return successResponse(res, result.outcome);
  } catch (error: any) {
    logger.error('Failed to retry a queued email', { error: error?.message });
    return errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to retry the email');
  }
});

/**
 * @openapi
 * /settings/email/queue/{id}/cancel:
 *   post:
 *     summary: Do not send a waiting email
 *     tags: [Settings]
 *     security: [{ SessionCookie: [] }]
 *     responses:
 *       200: { description: Cancelled }
 *       404: { description: No waiting email with this id }
 */
router.post('/queue/:id/cancel', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'No organization context');
    }
    const id = String(req.params['id']);
    if (!UUID_RE.test(id) || !(await cancelQueuedEmail(organizationId, id))) {
      return errorResponse(res, ErrorCode.NOT_FOUND, 'No waiting email with this id', null, 404);
    }
    await auditQueueAction(req, 'email.queue_cancel', {}, id);
    return successResponse(res, { cancelled: true });
  } catch (error: any) {
    logger.error('Failed to cancel a queued email', { error: error?.message });
    return errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to cancel the email');
  }
});

/**
 * @openapi
 * /settings/email/queue/cancel-waiting:
 *   post:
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
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'No organization context');
    }
    const cancelled = await cancelAllWaiting(organizationId);
    await auditQueueAction(req, 'email.queue_cancel_waiting', { cancelled });
    return successResponse(res, { cancelled });
  } catch (error: any) {
    logger.error('Failed to cancel waiting emails', { error: error?.message });
    return errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to cancel the waiting emails');
  }
});

export default router;
