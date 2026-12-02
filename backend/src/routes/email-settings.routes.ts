/**
 * Settings > Email: the organization's outgoing email provider.
 *
 *   GET  /settings/email           current settings, credentials removed
 *   PUT  /settings/email           save provider, provider settings and sender
 *   POST /settings/email/test      send a test email to the signed-in admin
 *   GET  /settings/email/attempts  recent send attempts (the send log)
 *
 * Admin only: these read and change organization-wide configuration.
 * Credentials are validated with the @obilabs/email provider schemas, stored
 * encrypted, and never returned (services/email-delivery.service.ts).
 */
import { Router, Request, Response } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import {
  getEmailSettingsView,
  getStoredConfig,
  listRecentAttempts,
  saveEmailSettings,
  sendTestEmail,
  validateEmailSettingsInput,
} from '../services/email-delivery.service.js';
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
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: Email settings without credentials }
 *       401: { $ref: '#/components/responses/Unauthorized' }
 *       403: { $ref: '#/components/responses/Forbidden' }
 */
router.get('/', requireAuth, requireAdmin, async (req: Request, res: Response) => {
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
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: Saved settings without credentials }
 *       400: { $ref: '#/components/responses/ValidationError' }
 *       401: { $ref: '#/components/responses/Unauthorized' }
 *       403: { $ref: '#/components/responses/Forbidden' }
 */
router.put('/', requireAuth, requireAdmin, async (req: Request, res: Response) => {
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
 *     security: [{ BearerAuth: [] }]
 *     responses:
 *       200: { description: Test email sent }
 *       400: { description: Email is not configured, or the provider refused the message }
 *       429: { description: Too many test emails }
 */
router.post('/test', requireAuth, requireAdmin, async (req: Request, res: Response) => {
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
 *     security: [{ BearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 25 }
 *     responses:
 *       200: { description: Array of attempts }
 */
router.get('/attempts', requireAuth, requireAdmin, async (req: Request, res: Response) => {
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

export default router;
