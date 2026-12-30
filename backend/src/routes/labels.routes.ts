import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { sessionHolds } from '../utils/roles.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { fail, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { refusePermission } from '../lib/refusals.js';
import { orgOf } from '../lib/signature-replies.js';
import {
  getLabels,
  updateLabels,
  resetLabelsToDefaults,
  getLabelsWithAvailability,
} from '../services/label.service.js';
import {
  getAvailableEntities,
  getAvailableEntitiesDetailed,
} from '../services/entity-availability.service.js';

const router = Router();

/**
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`, the entity list
 * as `{ data, next_cursor }`, and `{ error: { code, message, details? } }`.
 * A failure is logged with fixed text and the organization id only, and a
 * server error sends fixed text.
 */
const noOrganization = (res: Response, message = 'Organization ID not found') =>
  fail(res, 400, 'no_organization', message);

// All routes require authentication
router.use(authenticateToken);

/**
 * @openapi
 * /api/v1/organization/labels:
 *   get:
 *     summary: Get custom labels
 *     description: Get all custom labels for the organization (e.g., "Department" -> "Team").
 *     tags: [Labels]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Custom labels configuration
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   additionalProperties:
 *                     type: string
 *                   example:
 *                     department: "Team"
 *                     location: "Office"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }

    ok(res, await getLabels(organizationId));
  } catch {
    logger.error('Failed to get labels', orgOf(req));
    serverError(res, 'Failed to get labels');
  }
});

/**
 * @openapi
 * /api/v1/organization/labels/with-availability:
 *   get:
 *     summary: Get labels with entity availability
 *     description: Get labels along with information about which entities are available based on enabled modules.
 *     tags: [Labels]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Labels with availability information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     labels:
 *                       type: object
 *                     availability:
 *                       type: object
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/with-availability', async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }

    ok(res, await getLabelsWithAvailability(organizationId));
  } catch {
    logger.error('Failed to get labels with availability', orgOf(req));
    serverError(res, 'Failed to get labels with availability');
  }
});

/**
 * @openapi
 * /api/v1/organization/labels:
 *   patch:
 *     summary: Update custom labels
 *     description: Update custom labels for the organization. Admin only.
 *     tags: [Labels]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               labels:
 *                 type: object
 *                 additionalProperties:
 *                   type: string
 *                 example:
 *                   department: "Team"
 *                   location: "Office"
 *     responses:
 *       200:
 *         description: Labels updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 */
router.patch('/', requirePermission('settings:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      noOrganization(res, 'Organization ID or User ID not found');
      return;
    }

    // Check admin role
    if (!sessionHolds(req.user, 'settings:write')) {
      refusePermission(res, 'settings:write', 'Only administrators can update custom labels');
      return;
    }

    const { labels } = req.body;

    if (!labels || typeof labels !== 'object') {
      fail(res, 400, 'validation_failed', 'Labels object is required', {
        fields: [{ field: 'labels', message: 'Labels object is required' }],
      });
      return;
    }

    // A label the service refuses (length, characters) is still a 500, as
    // before; its text is no longer sent.
    ok(res, await updateLabels(organizationId, labels, userId));
  } catch {
    logger.error('Failed to update labels', orgOf(req));
    serverError(res, 'Failed to update labels');
  }
});

/**
 * @openapi
 * /api/v1/organization/labels/reset:
 *   post:
 *     operationId: reset_labels
 *     summary: Reset labels to defaults
 *     description: Reset all custom labels to their default values. Admin only.
 *     tags: [Labels]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Labels reset to defaults
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 */
router.post('/reset', requirePermission('settings:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      noOrganization(res, 'Organization ID or User ID not found');
      return;
    }

    // Check admin role
    if (!sessionHolds(req.user, 'settings:write')) {
      refusePermission(res, 'settings:write', 'Only administrators can reset labels');
      return;
    }

    ok(res, await resetLabelsToDefaults(organizationId, userId));
  } catch {
    logger.error('Failed to reset labels', orgOf(req));
    serverError(res, 'Failed to reset labels');
  }
});

/**
 * @openapi
 * /api/v1/organization/labels/available-entities:
 *   get:
 *     summary: Get available entities
 *     description: Get list of available canonical entities based on enabled modules, as `{ data, next_cursor }`.
 *     tags: [Labels]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: List of available entities
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     type: string
 *                   example: ["users", "groups", "devices"]
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/available-entities', async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const q = readListQuery(req, res);
    if (!q) return;

    // A handful of names worked out from the enabled modules: paged in memory.
    pageOf(res, await getAvailableEntities(organizationId), q);
  } catch {
    logger.error('Failed to get available entities', orgOf(req));
    serverError(res, 'Failed to get available entities');
  }
});

/**
 * @openapi
 * /api/v1/organization/labels/available-entities/detailed:
 *   get:
 *     summary: Get detailed entity availability
 *     description: Get detailed availability info showing which modules provide which entities.
 *     tags: [Labels]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Detailed entity availability
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     entities:
 *                       type: object
 *                     modules:
 *                       type: array
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/available-entities/detailed', async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }

    ok(res, await getAvailableEntitiesDetailed(organizationId));
  } catch {
    logger.error('Failed to get detailed entity availability', orgOf(req));
    serverError(res, 'Failed to get detailed entity availability');
  }
});

export default router;
