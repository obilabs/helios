import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import {
  badRequest,
  conflict,
  created,
  listReply,
  noContent,
  notFound,
  ok,
  readListQuery,
  serverError,
} from '../lib/api-reply.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { COST_CENTER_COLUMNS, costCenterItem } from '../lib/core-items.js';

const router = Router();

/*
 * Core `cost_centers` (core endpoints cost_centers.list, .get, .create,
 * .update, .delete): code, name, description, is_active. Replies are core's
 * cost center item; the number of people in each is on GET /details. Budget
 * fields are checked but not stored. Request bodies use the same field names.
 */

/** The names these request fields had before; refused with the new one. */
const refuseOldNames = refuseRetiredNames({
  budgetAmount: 'budget_amount',
  budgetCurrency: 'budget_currency',
  fiscalYear: 'fiscal_year',
  isActive: 'is_active',
});

const RETURNING = `RETURNING id, code, name, description, is_active, created_at, updated_at`;

function invalid(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  badRequest(res, 'Validation failed', errors.array().map((e) => ({ field: (e as any).path, message: e.msg })));
  return true;
}

/**
 * @openapi
 * /organization/cost-centers:
 *   get:
 *     summary: List cost centers
 *     description: Core cost_centers.list. Paged with `limit` (1-500, default 100) and `cursor`.
 *     tags: [Cost Centers]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 500 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200:
 *         description: "`{ data: CostCenter[], next_cursor }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('cost_centers:read'), async (req: Request, res: Response) => {
  const q = readListQuery(req, res);
  if (!q) return;
  try {
    const result = await db.query(
      `SELECT ${COST_CENTER_COLUMNS} FROM cost_centers cc
        WHERE cc.organization_id = $1
        ORDER BY cc.code NULLS LAST, cc.name, cc.id
        LIMIT $2 OFFSET $3`,
      [req.user?.organizationId, q.limit + 1, q.offset],
    );
    return listReply(res, result.rows.map(costCenterItem), q);
  } catch (error: any) {
    logger.error('Failed to fetch cost centers', { error: error.message });
    return serverError(res, 'Failed to fetch cost centers');
  }
});

/**
 * @openapi
 * /organization/cost-centers/details:
 *   get:
 *     summary: People per cost center
 *     description: "`{ data: [{ id, person_count }] }` for every cost center."
 *     tags: [Cost Centers]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Counts
 */
router.get('/details', requirePermission('cost_centers:read'), async (req: Request, res: Response) => {
  try {
    const result = await db.query(
      `SELECT cc.id,
              (SELECT COUNT(*) FROM people p WHERE p.cost_center_id = cc.id AND p.deleted_at IS NULL)::int AS person_count
         FROM cost_centers cc
        WHERE cc.organization_id = $1
        ORDER BY cc.code NULLS LAST, cc.name, cc.id`,
      [req.user?.organizationId],
    );
    return ok(res, result.rows.map((r: any) => ({ id: r.id, person_count: Number(r.person_count) || 0 })));
  } catch (error: any) {
    logger.error('Failed to fetch cost center details', { error: error.message });
    return serverError(res, 'Failed to fetch cost center details');
  }
});

/**
 * @openapi
 * /organization/cost-centers/{id}:
 *   get:
 *     summary: Get a cost center
 *     description: Core cost_centers.get.
 *     tags: [Cost Centers]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: CostCenter }`"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id', requirePermission('cost_centers:read'), async (req: Request, res: Response) => {
  try {
    const result = await db.query(
      `SELECT ${COST_CENTER_COLUMNS} FROM cost_centers cc WHERE cc.id = $1 AND cc.organization_id = $2`,
      [req.params.id, req.user?.organizationId],
    );
    if (result.rows.length === 0) return notFound(res, 'Cost center not found');
    return ok(res, costCenterItem(result.rows[0]));
  } catch (error: any) {
    logger.error('Failed to fetch cost center', { error: error.message });
    return serverError(res, 'Failed to fetch cost center');
  }
});

/**
 * @openapi
 * /organization/cost-centers:
 *   post:
 *     summary: Create a cost center
 *     description: Core cost_centers.create. Body `{ code, name, description? }`.
 *     tags: [Cost Centers]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       201:
 *         description: "`{ data: CostCenter }`"
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       409:
 *         description: The code or name is taken
 */
router.post('/', requirePermission('cost_centers:write'), refuseOldNames, [
    body('code').trim().notEmpty().withMessage('Code is required'),
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('description').optional().trim(),
    body('department_id').optional({ values: 'null' }).isUUID(),
    body('budget_amount').optional().isDecimal(),
    body('budget_currency').optional().isLength({ min: 3, max: 3 }),
    body('fiscal_year').optional().isInt({ min: 2000, max: 2100 }),
  ], async (req: Request, res: Response) => {
    if (invalid(req, res)) return;

    try {
      const organizationId = req.user?.organizationId;
      const userId = req.user?.userId;
      const { code, name, description } = req.body;

      const existing = await db.query(
        'SELECT id FROM cost_centers WHERE organization_id = $1 AND LOWER(code) = LOWER($2)',
        [organizationId, code]
      );
      if (existing.rows.length > 0) return conflict(res, 'Cost center with this code already exists');

      const inserted = await db.query(`
        INSERT INTO cost_centers (organization_id, code, name, description, created_by)
        VALUES ($1, $2, $3, $4, $5)
        ${RETURNING}
      `, [organizationId, code, name, description || null, userId]);

      logger.info('Cost center created', { costCenterId: inserted.rows[0].id, code, createdBy: userId });
      return created(res, costCenterItem(inserted.rows[0]));
    } catch (error: any) {
      if (error?.code === '23505') return conflict(res, 'Cost center with this name already exists');
      logger.error('Failed to create cost center', { error: error.message });
      return serverError(res, 'Failed to create cost center');
    }
  }
);

/**
 * @openapi
 * /organization/cost-centers/{id}:
 *   put:
 *     summary: Update a cost center
 *     description: Core cost_centers.update. Body `{ code?, name?, description?, is_active? }`.
 *     tags: [Cost Centers]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: CostCenter }`"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.put('/:id', requirePermission('cost_centers:write'), refuseOldNames, [
    body('code').optional().trim().notEmpty(),
    body('name').optional().trim().notEmpty(),
    body('description').optional().trim(),
    body('department_id').optional({ values: 'null' }).isUUID(),
    body('budget_amount').optional().isDecimal(),
    body('budget_currency').optional().isLength({ min: 3, max: 3 }),
    body('fiscal_year').optional().isInt({ min: 2000, max: 2100 }),
    body('is_active').optional().isBoolean(),
  ], async (req: Request, res: Response) => {
    if (invalid(req, res)) return;

    try {
      const { id } = req.params;
      const organizationId = req.user?.organizationId;
      const { code, name, description, is_active: isActive } = req.body;

      const existing = await db.query(
        'SELECT id FROM cost_centers WHERE id = $1 AND organization_id = $2',
        [id, organizationId]
      );
      if (existing.rows.length === 0) return notFound(res, 'Cost center not found');

      const updated = await db.query(`
        UPDATE cost_centers SET
          code = COALESCE($1, code),
          name = COALESCE($2, name),
          description = COALESCE($3, description),
          is_active = COALESCE($4, is_active),
          updated_at = now()
        WHERE id = $5 AND organization_id = $6
        ${RETURNING}
      `, [code, name, description, isActive, id, organizationId]);

      logger.info('Cost center updated', { costCenterId: id, updatedBy: req.user?.userId });
      return ok(res, costCenterItem(updated.rows[0]));
    } catch (error: any) {
      if (error?.code === '23505') return conflict(res, 'Cost center with this name already exists');
      logger.error('Failed to update cost center', { error: error.message });
      return serverError(res, 'Failed to update cost center');
    }
  }
);

/**
 * @openapi
 * /organization/cost-centers/{id}:
 *   delete:
 *     summary: Delete a cost center
 *     description: Core cost_centers.delete. Refused (400) while people are in it.
 *     tags: [Cost Centers]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       204:
 *         description: Deleted
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.delete('/:id', requirePermission('cost_centers:delete'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const ccResult = await db.query(
      'SELECT id, code, name FROM cost_centers WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );
    if (ccResult.rows.length === 0) return notFound(res, 'Cost center not found');

    const userCount = await db.query('SELECT COUNT(*) as count FROM people WHERE cost_center_id = $1', [id]);
    if (parseInt(userCount.rows[0].count) > 0) {
      return badRequest(res, 'Cannot delete cost center with assigned users. Please reassign users first.');
    }

    await db.query('DELETE FROM cost_centers WHERE id = $1 AND organization_id = $2', [id, organizationId]);

    logger.info('Cost center deleted', {
      costCenterId: id,
      costCenterCode: ccResult.rows[0].code,
      deletedBy: req.user?.userId
    });
    return noContent(res);
  } catch (error: any) {
    logger.error('Failed to delete cost center', { error: error.message });
    return serverError(res, 'Failed to delete cost center');
  }
});

/**
 * @openapi
 * /organization/cost-centers/{id}/users:
 *   get:
 *     summary: People in a cost center
 *     tags: [Cost Centers]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: [...] }`"
 */
router.get('/:id/users', requirePermission(['cost_centers:read', 'people:read']), async (req: Request, res: Response) => {
  try {
    const result = await db.query(`
      SELECT
        u.id,
        u.email,
        u.first_name,
        u.last_name,
        u.job_title_name,
        u.department,
        u.status
      FROM person_directory u
      WHERE u.cost_center_id = $1 AND u.organization_id = $2
      ORDER BY u.last_name, u.first_name
    `, [req.params.id, req.user?.organizationId]);
    return ok(res, result.rows);
  } catch (error: any) {
    logger.error('Failed to fetch cost center users', { error: error.message });
    return serverError(res, 'Failed to fetch cost center users');
  }
});

export default router;
