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
 *   400 sync_failed   one person's signature was not deployed; the message says why
 *                     in fixed text (lib/signature-sync-errors.ts), `details` names the
 *                     person and the sync status
 *   400 invalid_id    the person id in the path is not a UUID
 */

import { guardKnownTarget } from '../lib/account-guard.js';
import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { signatureSyncService } from '../services/signature-sync.service.js';
import { logger } from '../utils/logger.js';
import { SYNC_ERROR, servedSyncError } from '../lib/signature-sync-errors.js';
import { fail, listReply, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { noOrganization, orgOf, otherOrganization, refuseBadId } from '../lib/signature-replies.js';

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
 * /api/v1/signatures/sync/users/{user_id}:
 *   get:
 *     summary: Get user sync status
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: user_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: status }`, or `{ data: null }` when the person was never synced"
 */
router.get('/users/:user_id', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const { user_id: userId } = req.params;
    if (refuseBadId(res, userId, 'person')) return;

    const status = await signatureSyncService.getUserSyncStatus(userId);

    // Never synced: `{ data: null }`.
    if (!status) {
      return ok(res, null);
    }

    // Verify organization ownership
    if (status.organization_id !== req.user?.organizationId) {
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
 *     operationId: deploy_pending_signatures
 *     summary: Deploy the signatures that are waiting
 *     description: >-
 *       Writes signatures to Gmail now for everyone whose signature is waiting or failed before.
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { person_count, success_count, failure_count, skipped_count } }`"
 */
router.post('/deploy', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const result = await signatureSyncService.syncOrganizationSignatures(organizationId);

    return ok(res, {
      person_count: result.totalUsers,
      success_count: result.successCount,
      failure_count: result.failureCount,
      skipped_count: result.skippedCount,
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
 *     operationId: deploy_all_signatures
 *     summary: Deploy every signature again
 *     description: >-
 *       Writes the signature of every active person to Gmail again, also where it is up to date.
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { person_count, success_count, failure_count, skipped_count } }`"
 */
router.post('/deploy/all', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const result = await signatureSyncService.forceSyncAllUsers(organizationId);

    return ok(res, {
      person_count: result.totalUsers,
      success_count: result.successCount,
      failure_count: result.failureCount,
      skipped_count: result.skippedCount,
    });
  } catch {
    logger.error('Failed to force-deploy signatures', orgOf(req));
    return serverError(res, 'Failed to force deploy signatures');
  }
});

/**
 * @openapi
 * /api/v1/signatures/sync/users/{user_id}:
 *   post:
 *     operationId: deploy_user_signature
 *     summary: Deploy one person's signature
 *     description: >-
 *       Writes the signature the person should have to their Gmail settings now.
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: user_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: { success, person_id, person_email, status } }`"
 *       400:
 *         description: "Not deployed (`sync_failed`; the message says why, `details` names the person)"
 */
router.post('/users/:user_id', requirePermission('signatures:write'), guardKnownTarget((r) => r.params.user_id), async (req: Request, res: Response) => {
  try {
    const { user_id: userId } = req.params;
    if (refuseBadId(res, userId, 'person')) return;

    const result = await signatureSyncService.syncUserSignature(userId);

    if (!result.success) {
      // Fixed text only: never what Google or the database said.
      return fail(res, 400, 'sync_failed', servedSyncError(result.error) ?? SYNC_ERROR.failed, {
        person_id: result.person_id,
        person_email: result.person_email,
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
 *     summary: Retry failed signature syncs and deploy everyone waiting
 *     description: >-
 *       Queues everyone whose last signature sync failed, then deploys to all who are waiting,
 *       not only to those. When no sync has failed it does nothing.
 *     tags: [Signature Sync]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { retried, success_count, failure_count } }`"
 */
router.post('/retry', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    // Everyone whose last sync failed or ended in error, however many: queued in one statement.
    const retried = await signatureSyncService.markFailedPending(organizationId);

    if (retried === 0) {
      return ok(res, { retried: 0, success_count: 0, failure_count: 0 });
    }

    // Run sync
    const result = await signatureSyncService.syncOrganizationSignatures(organizationId);

    return ok(res, {
      retried,
      success_count: result.successCount,
      failure_count: result.failureCount,
    });
  } catch {
    logger.error('Failed to retry signature syncs', orgOf(req));
    return serverError(res, 'Failed to retry syncs');
  }
});

export default router;
