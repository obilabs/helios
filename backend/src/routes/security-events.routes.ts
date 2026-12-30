import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { listReply, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { orgOf, refuseBadId } from '../lib/signature-replies.js';

/*
 * Replies are core's shapes (lib/api-reply.ts):
 *
 *   200 { data, next_cursor }    the events, newest first
 *   200 { data }                 an acknowledgement
 *   400 invalid_request          `limit` outside 1 to 500, or a cursor this server did not issue
 *   400 invalid_id               the event id in the path is not a UUID
 *   500 internal_error           fixed text; never what the database said
 *
 * The count of events not yet acknowledged is no longer in the list reply:
 * read `?acknowledged=false` and count the rows.
 */

const router = Router();

// All routes require authentication
router.use(authenticateToken);

/**
 * @openapi
 * /api/v1/organization/security-events:
 *   get:
 *     summary: List security events
 *     description: Get security events for the organization with optional filtering.
 *     tags: [Security Events]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: severity
 *         schema:
 *           type: string
 *           enum: [low, medium, high, critical]
 *         description: Filter by severity level
 *       - in: query
 *         name: acknowledged
 *         schema:
 *           type: boolean
 *         description: Filter by acknowledgment status
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 100
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           default: 0
 *     responses:
 *       200:
 *         description: Security events list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       event_type:
 *                         type: string
 *                       severity:
 *                         type: string
 *                       title:
 *                         type: string
 *                       acknowledged:
 *                         type: boolean
 *                       created_at:
 *                         type: string
 *                         format: date-time
 *                 next_cursor:
 *                   type: string
 *                   nullable: true
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('security:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const q = readListQuery(req, res);
    if (!q) return;
    const { severity, acknowledged } = req.query;

    let query = `
      SELECT
        id,
        event_type,
        severity,
        user_id,
        user_email,
        title,
        description,
        details,
        source,
        acknowledged,
        acknowledged_by,
        acknowledged_at,
        created_at
      FROM security_events
      WHERE organization_id = $1
    `;

    const params: any[] = [organizationId];

    if (severity) {
      params.push(severity);
      query += ` AND severity = $${params.length}`;
    }

    if (acknowledged === 'true') {
      query += ` AND acknowledged = true`;
    } else if (acknowledged === 'false') {
      query += ` AND acknowledged = false`;
    }

    query += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(q.limit + 1, q.offset);

    const result = await db.query(query, params);

    return listReply(res, result.rows, q);
  } catch {
    logger.error('Failed to fetch security events', orgOf(req));
    return serverError(res, 'Failed to fetch security events');
  }
});

/**
 * @openapi
 * /api/v1/organization/security-events/{id}/acknowledge:
 *   patch:
 *     operationId: acknowledge_security_event
 *     summary: Acknowledge security event
 *     description: Mark a security event as acknowledged with optional note.
 *     tags: [Security Events]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               note:
 *                 type: string
 *                 description: Optional note about acknowledgment
 *     responses:
 *       200:
 *         description: Event acknowledged
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.patch('/:id/acknowledge', requirePermission('security:write'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (refuseBadId(res, id, 'security event')) return;
    const { note } = req.body ?? {};
    const organizationId = req.user?.organizationId;

    await db.query(`
      UPDATE security_events
      SET
        acknowledged = true,
        acknowledged_by = $1,
        acknowledged_at = NOW(),
        acknowledged_note = $2
      WHERE id = $3 AND organization_id = $4
    `, [req.user?.userId, note, id, organizationId]);

    return ok(res, { id, acknowledged: true });
  } catch {
    logger.error('Failed to acknowledge security event', orgOf(req));
    return serverError(res, 'Failed to acknowledge event');
  }
});

export default router;
