/**
 * Signature Sync Routes
 *
 * Routes for deploying and syncing signatures to Google Workspace Gmail.
 *
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`,
 * `{ data, next_cursor }` for the people list, and
 * `{ error: { code, message, details? } }` with the codes in
 * lib/signature-replies.ts, plus:
 *
 *   400 sync_failed   one person's signature was not deployed; the message says why,
 *                     `details` names the person and the sync status
 */

import { guardKnownTarget } from '../lib/account-guard.js';
import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { signatureSyncService } from '../services/signature-sync.service.js';
import { logger } from '../utils/logger.js';
import { fail, listReply, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { noOrganization, orgOf, otherOrganization } from '../lib/signature-replies.js';

const router = Router();

/**
 * @openapi
 * tags:
 *   - name: Signature Sync
 *     description: Signature deployment and synchronization
 */

/**
 * @openapi
 * /api/v1/signatures/sync/status:
 *   get:
 *     summary: Get sync status
 *     description: Get sync status summary for the organization.
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: summary }`"
 */
router.get('/status', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const summary = await signatureSyncService.getOrganizationSyncSummary(organizationId);

    return ok(res, summary);
  } catch {
    logger.error('Failed to read the signature sync summary', orgOf(req));
    return serverError(res, 'Failed to get sync status');
  }
});

/**
 * @openapi
 * /api/v1/signatures/sync/users:
 *   get:
 *     summary: Get user sync statuses
 *     description: Get detailed sync status for all users.
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *           default: 100
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; people by last name, first name, then id"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 */
router.get('/users', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const { status, search } = req.query;

    const result = await signatureSyncService.getUserSyncStatuses(organizationId, {
      status: status as any,
      search: search as string,
      limit: q.limit + 1,
      offset: q.offset,
    });

    return listReply(res, result.users, q);
  } catch {
    logger.error('Failed to list signature sync statuses', orgOf(req));
    return serverError(res, 'Failed to get user sync statuses');
  }
});

/**
 * @openapi
 * /api/v1/signatures/sync/users/{userId}:
 *   get:
 *     summary: Get user sync status
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: status }`, or `{ data: null }` when the person was never synced"
 */
router.get('/users/:userId', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    const status = await signatureSyncService.getUserSyncStatus(userId);

    // Never synced: `{ data: null }`.
    if (!status) {
      return ok(res, null);
    }

    // Verify organization ownership
    if (status.organizationId !== req.user?.organizationId) {
      return otherOrganization(res);
    }

    return ok(res, status);
  } catch {
    logger.error('Failed to read a signature sync status', orgOf(req));
    return serverError(res, 'Failed to get user sync status');
  }
});

/**
 * @openapi
 * /api/v1/signatures/sync/deploy:
 *   post:
 *     summary: Deploy signatures
 *     description: Deploy signatures to all pending users.
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { totalUsers, successCount, failureCount, skippedCount } }`"
 */
router.post('/deploy', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const result = await signatureSyncService.syncOrganizationSignatures(organizationId);

    return ok(res, {
      totalUsers: result.totalUsers,
      successCount: result.successCount,
      failureCount: result.failureCount,
      skippedCount: result.skippedCount,
    });
  } catch {
    logger.error('Failed to deploy signatures', orgOf(req));
    return serverError(res, 'Failed to deploy signatures');
  }
});

/**
 * @openapi
 * /api/v1/signatures/sync/deploy/all:
 *   post:
 *     summary: Force deploy all
 *     description: Force deploy signatures to ALL users.
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { totalUsers, successCount, failureCount, skippedCount } }`"
 */
router.post('/deploy/all', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const result = await signatureSyncService.forceSyncAllUsers(organizationId);

    return ok(res, {
      totalUsers: result.totalUsers,
      successCount: result.successCount,
      failureCount: result.failureCount,
      skippedCount: result.skippedCount,
    });
  } catch {
    logger.error('Failed to force-deploy signatures', orgOf(req));
    return serverError(res, 'Failed to force deploy signatures');
  }
});

/**
 * @openapi
 * /api/v1/signatures/sync/users/{userId}:
 *   post:
 *     summary: Sync user signature
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: { success, userId, userEmail, status } }`"
 *       400:
 *         description: "Not deployed (`sync_failed`; the message says why, `details` names the person)"
 */
router.post('/users/:userId', requirePermission('signatures:write'), guardKnownTarget((r) => r.params.userId), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    const result = await signatureSyncService.syncUserSignature(userId);

    if (!result.success) {
      return fail(res, 400, 'sync_failed', result.error || 'Sync failed', {
        userId: result.userId,
        userEmail: result.userEmail,
        status: result.status,
      });
    }

    return ok(res, result);
  } catch {
    logger.error('Failed to sync a person\'s signature', orgOf(req));
    return serverError(res, 'Failed to sync signature');
  }
});

/**
 * @openapi
 * /api/v1/signatures/sync/retry:
 *   post:
 *     summary: Retry failed syncs
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { retried, successCount, failureCount } }`"
 */
router.post('/retry', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    // Get failed users and reset them to pending
    const failedResult = await signatureSyncService.getUserSyncStatuses(organizationId, {
      status: 'failed',
      limit: 1000,
    });

    if (failedResult.users.length === 0) {
      return ok(res, { retried: 0, successCount: 0, failureCount: 0 });
    }

    // Mark them as pending
    const userIds = failedResult.users.map(u => u.id);
    await signatureSyncService.markUsersPending(userIds);

    // Run sync
    const result = await signatureSyncService.syncOrganizationSignatures(organizationId);

    return ok(res, {
      retried: failedResult.users.length,
      successCount: result.successCount,
      failureCount: result.failureCount,
    });
  } catch {
    logger.error('Failed to retry signature syncs', orgOf(req));
    return serverError(res, 'Failed to retry syncs');
  }
});

export default router;
