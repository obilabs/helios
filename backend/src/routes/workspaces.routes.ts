import { requirePermission } from '../middleware/require-permission.js';
import { guardKnownTarget } from '../lib/account-guard.js';
import { Router, Request, Response } from 'express';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { db } from '../database/connection.js';
import { created, fail, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';

/**
 * Workspaces (spaces), on core's reply shapes (lib/api-reply.ts): the list is
 * `{ data, next_cursor }`, a workspace with its members `{ data: { workspace,
 * members } }`, errors `{ error: { code, message } }` with fixed text.
 */
const router = Router();

/**
 * @openapi
 * tags:
 *   - name: Workspaces
 *     description: Organization workspace management
 */

// All routes require authentication
router.use(authenticateToken);

/**
 * @openapi
 * /api/v1/organization/workspaces:
 *   get:
 *     summary: List workspaces
 *     description: List all workspaces for the organization.
 *     tags: [Workspaces]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`, by name; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`), or no organization (`no_organization`)"
 */
router.get('/', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      fail(res, 400, 'no_organization', 'Organization ID not found');
      return;
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const result = await db.query(
      `SELECT
        id,
        name,
        description,
        email,
        platform,
        external_id,
        external_url,
        workspace_type,
        is_active,
        is_archived,
        created_at,
        synced_at,
        metadata
      FROM workspaces
      WHERE organization_id = $1 AND is_active = true
      ORDER BY name ASC, id
      LIMIT $2 OFFSET $3`,
      [organizationId, q.limit + 1, q.offset]
    );

    listReply(res, result.rows, q);
  } catch {
    logger.error('Failed to list workspaces', { organizationId: req.user?.organizationId });
    serverError(res, 'Failed to list workspaces');
  }
});

/**
 * @openapi
 * /api/v1/organization/workspaces/{id}:
 *   get:
 *     summary: Get workspace details
 *     description: Get workspace details including members.
 *     tags: [Workspaces]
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
 *         description: "`{ data: { workspace, members } }`"
 *       404:
 *         description: "Workspace not found (`not_found`)"
 */
router.get('/:id', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    // Get workspace
    const workspaceResult = await db.query(
      `SELECT * FROM workspaces WHERE id = $1 AND organization_id = $2`,
      [id, organizationId]
    );

    if (workspaceResult.rows.length === 0) {
      notFound(res, 'Workspace not found');
      return;
    }

    // Get members
    const membersResult = await db.query(
      `SELECT
        wm.id,
        wm.role,
        wm.is_active,
        wm.joined_at,
        ou.id as user_id,
        ou.email,
        ou.first_name,
        ou.last_name
      FROM workspace_members wm
      JOIN person_directory ou ON ou.id = wm.user_id
      WHERE wm.workspace_id = $1 AND wm.is_active = true
      ORDER BY ou.first_name, ou.last_name`,
      [id]
    );

    ok(res, {
      workspace: workspaceResult.rows[0],
      members: membersResult.rows,
    });
  } catch {
    logger.error('Failed to get workspace', { organizationId: req.user?.organizationId });
    serverError(res, 'Failed to get workspace');
  }
});

/**
 * @openapi
 * /api/v1/organization/workspaces:
 *   post:
 *     summary: Create workspace
 *     description: Create a new manual workspace.
 *     tags: [Workspaces]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               workspaceType:
 *                 type: string
 *     responses:
 *       201:
 *         description: "`{ data: workspace }`"
 *       400:
 *         description: "Name missing (`validation_failed`)"
 */
router.post('/', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { name, description, workspaceType } = req.body;

    if (!name) {
      fail(res, 400, 'validation_failed', 'Workspace name is required', {
        fields: [{ field: 'name', message: 'Workspace name is required' }],
      });
      return;
    }

    const result = await db.query(
      `INSERT INTO workspaces (
        organization_id,
        name,
        description,
        platform,
        workspace_type,
        created_by
      ) VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *`,
      [organizationId, name, description, 'manual', workspaceType || 'general', userId]
    );

    logger.info('Workspace created', {
      workspaceId: result.rows[0].id,
      name,
      organizationId,
    });

    created(res, result.rows[0]);
  } catch {
    logger.error('Failed to create workspace', { organizationId: req.user?.organizationId });
    serverError(res, 'Failed to create workspace');
  }
});

/**
 * @openapi
 * /api/v1/organization/workspaces/{id}/members:
 *   post:
 *     operationId: add_workspace_member
 *     summary: Add workspace member
 *     description: >-
 *       Adds a person to the workspace in Helios, or changes the role of one who is already in
 *       it.
 *     tags: [Workspaces]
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
 *               - userId
 *             properties:
 *               userId:
 *                 type: string
 *               role:
 *                 type: string
 *     responses:
 *       200:
 *         description: "`{ data: { added: true, workspaceId, userId, role } }`"
 *       404:
 *         description: "Workspace not found (`not_found`)"
 */
router.post('/:id/members', requirePermission('groups:write'), guardKnownTarget((r) => r.body?.userId), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const { userId, role } = req.body;

    // Verify workspace exists and belongs to org
    const workspaceCheck = await db.query(
      'SELECT id FROM workspaces WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    if (workspaceCheck.rows.length === 0) {
      notFound(res, 'Workspace not found');
      return;
    }

    // Add member
    await db.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = $3, is_active = true`,
      [id, userId, role || 'member']
    );

    ok(res, { added: true, workspaceId: id, userId, role: role || 'member' });
  } catch {
    logger.error('Failed to add workspace member', { organizationId: req.user?.organizationId });
    serverError(res, 'Failed to add member');
  }
});

export default router;
