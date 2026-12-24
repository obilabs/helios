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
import { DEPARTMENT_COLUMNS, DEPARTMENT_JOINS, departmentItem } from '../lib/core-items.js';

const router = Router();

/*
 * Core `departments` (core endpoints departments.list, .get, .create,
 * .update, .delete). Replies are core's department item. The Google org-unit
 * link (org_unit_id, org_unit_path, auto_sync_to_ou, in
 * helios_department_details) and the number of people are on GET /details.
 * Request bodies use the same field names; a `parent_id` of null means none,
 * and on update it clears the parent.
 */

/** The names these request fields had before; refused with the new one. */
const refuseOldNames = refuseRetiredNames({
  orgUnitId: 'org_unit_id',
  orgUnitPath: 'org_unit_path',
  autoSyncToOu: 'auto_sync_to_ou',
  isActive: 'is_active',
});

function invalid(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  badRequest(res, 'Validation failed', errors.array().map((e) => ({ field: (e as any).path, message: e.msg })));
  return true;
}

async function readDepartment(id: string, organizationId: unknown) {
  const result = await db.query(
    `SELECT ${DEPARTMENT_COLUMNS}
       FROM departments d
      ${DEPARTMENT_JOINS}
      WHERE d.id = $1 AND d.organization_id = $2`,
    [id, organizationId],
  );
  return result.rows[0] ? departmentItem(result.rows[0]) : null;
}

/**
 * @openapi
 * /organization/departments:
 *   get:
 *     summary: List departments
 *     description: Core departments.list. Paged with `limit` (1-500, default 100) and `cursor`.
 *     tags: [Departments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 500 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200:
 *         description: "`{ data: Department[], next_cursor }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('departments:read'), async (req: Request, res: Response) => {
  const q = readListQuery(req, res);
  if (!q) return;
  try {
    const result = await db.query(
      `SELECT ${DEPARTMENT_COLUMNS}
         FROM departments d
        ${DEPARTMENT_JOINS}
        WHERE d.organization_id = $1
        ORDER BY d.name, d.id
        LIMIT $2 OFFSET $3`,
      [req.user?.organizationId, q.limit + 1, q.offset],
    );
    return listReply(res, result.rows.map(departmentItem), q);
  } catch (error: any) {
    logger.error('Failed to fetch departments', { error: error.message });
    return serverError(res, 'Failed to fetch departments');
  }
});

/**
 * @openapi
 * /organization/departments/details:
 *   get:
 *     summary: Department org-unit links and people counts
 *     description: "`{ data: [{ id, org_unit_id, org_unit_path, auto_sync_to_ou, person_count }] }` for every department."
 *     tags: [Departments]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Details
 */
router.get('/details', requirePermission('departments:read'), async (req: Request, res: Response) => {
  try {
    const result = await db.query(
      `SELECT d.id, hd.org_unit_id, hd.org_unit_path, COALESCE(hd.auto_sync_to_ou, false) AS auto_sync_to_ou,
              (SELECT COUNT(*) FROM people p WHERE p.department_id = d.id AND p.deleted_at IS NULL)::int AS person_count
         FROM departments d
         LEFT JOIN helios_department_details hd ON hd.department_id = d.id
        WHERE d.organization_id = $1
        ORDER BY d.name, d.id`,
      [req.user?.organizationId],
    );
    return ok(res, result.rows.map((r: any) => ({
      id: r.id,
      org_unit_id: r.org_unit_id ?? null,
      org_unit_path: r.org_unit_path ?? null,
      auto_sync_to_ou: Boolean(r.auto_sync_to_ou),
      person_count: Number(r.person_count) || 0,
    })));
  } catch (error: any) {
    logger.error('Failed to fetch department details', { error: error.message });
    return serverError(res, 'Failed to fetch department details');
  }
});

/**
 * @openapi
 * /organization/departments/{id}:
 *   get:
 *     summary: Get a department
 *     description: Core departments.get.
 *     tags: [Departments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: Department }`"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id', requirePermission('departments:read'), async (req: Request, res: Response) => {
  try {
    const item = await readDepartment(req.params.id, req.user?.organizationId);
    if (!item) return notFound(res, 'Department not found.');
    return ok(res, item);
  } catch (error: any) {
    logger.error('Failed to fetch department', { error: error.message });
    return serverError(res, 'Failed to fetch department');
  }
});

/**
 * @openapi
 * /organization/departments:
 *   post:
 *     summary: Create a department
 *     description: Core departments.create. Body `{ name, description?, parent_id?, org_unit_id?, org_unit_path?, auto_sync_to_ou? }`.
 *     tags: [Departments]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       201:
 *         description: "`{ data: Department }`"
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       409:
 *         description: A department with this name exists
 */
router.post('/', requirePermission('departments:write'), refuseOldNames, [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('description').optional().trim(),
    body('parent_id').optional({ values: 'null' }).isUUID(),
    body('org_unit_id').optional().trim(),
    body('org_unit_path').optional().trim(),
    body('auto_sync_to_ou').optional().isBoolean(),
  ], async (req: Request, res: Response) => {
    if (invalid(req, res)) return;

    try {
      const organizationId = req.user?.organizationId;
      const userId = req.user?.userId;
      const {
        name, description, parent_id, org_unit_id: orgUnitId, org_unit_path: orgUnitPath, auto_sync_to_ou: autoSyncToOu,
      } = req.body;

      const existing = await db.query(
        'SELECT id FROM departments WHERE organization_id = $1 AND LOWER(name) = LOWER($2)',
        [organizationId, name]
      );
      if (existing.rows.length > 0) return conflict(res, 'Department with this name already exists');

      const item = await db.inTransaction(async () => {
        const inserted = await db.query(`
          INSERT INTO departments (organization_id, name, description, parent_id, created_by)
          VALUES ($1, $2, $3, $4, $5)
          RETURNING id
        `, [organizationId, name, description || null, parent_id || null, userId]);
        const department_id = inserted.rows[0].id;
        await db.query(`
          INSERT INTO helios_department_details (department_id, org_unit_id, org_unit_path, auto_sync_to_ou)
          VALUES ($1, $2, $3, $4)
        `, [department_id, orgUnitId || null, orgUnitPath || null, autoSyncToOu || false]);
        return readDepartment(department_id, organizationId);
      });

      logger.info('Department created', { department_id: item?.id, name, createdBy: userId });
      return created(res, item);
    } catch (error: any) {
      if (error?.code === '23505') return conflict(res, 'Department with this name already exists');
      logger.error('Failed to create department', { error: error.message });
      return serverError(res, 'Failed to create department');
    }
  }
);

/**
 * @openapi
 * /organization/departments/{id}:
 *   put:
 *     summary: Update a department
 *     description: Core departments.update. Body as on create, plus `is_active`.
 *     tags: [Departments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: Department }`"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.put('/:id', requirePermission('departments:write'), refuseOldNames, [
    body('name').optional().trim().notEmpty(),
    body('description').optional().trim(),
    body('parent_id').optional({ values: 'null' }).isUUID(),
    body('org_unit_id').optional().trim(),
    body('org_unit_path').optional().trim(),
    body('auto_sync_to_ou').optional().isBoolean(),
    body('is_active').optional().isBoolean(),
  ], async (req: Request, res: Response) => {
    if (invalid(req, res)) return;

    try {
      const { id } = req.params;
      const organizationId = req.user?.organizationId;
      const {
        name, description, parent_id, org_unit_id: orgUnitId, org_unit_path: orgUnitPath, auto_sync_to_ou: autoSyncToOu,
        is_active: isActive,
      } = req.body;

      const existing = await db.query(
        'SELECT id FROM departments WHERE id = $1 AND organization_id = $2',
        [id, organizationId]
      );
      if (existing.rows.length === 0) return notFound(res, 'Department not found.');

      const item = await db.inTransaction(async () => {
        await db.query(`
          UPDATE departments SET
            name = COALESCE($1, name),
            description = COALESCE($2, description),
            parent_id = CASE WHEN $7::boolean THEN $3::uuid ELSE parent_id END,
            is_active = COALESCE($4, is_active),
            updated_at = now()
          WHERE id = $5 AND organization_id = $6
        `, [name, description, parent_id, isActive, id, organizationId, parent_id !== undefined]);
        await db.query(`
          INSERT INTO helios_department_details (department_id, org_unit_id, org_unit_path, auto_sync_to_ou)
          VALUES ($1, $2, $3, COALESCE($4, false))
          ON CONFLICT (department_id) DO UPDATE SET
            org_unit_id = COALESCE($2, helios_department_details.org_unit_id),
            org_unit_path = COALESCE($3, helios_department_details.org_unit_path),
            auto_sync_to_ou = COALESCE($4, helios_department_details.auto_sync_to_ou)
        `, [id, orgUnitId ?? null, orgUnitPath ?? null, autoSyncToOu ?? null]);
        return readDepartment(id, organizationId);
      });

      logger.info('Department updated', { department_id: id, updatedBy: req.user?.userId });
      return ok(res, item);
    } catch (error: any) {
      if (error?.code === '23505') return conflict(res, 'Department with this name already exists');
      if (error?.code === '23514') return badRequest(res, 'A department cannot be its own parent');
      logger.error('Failed to update department', { error: error.message });
      return serverError(res, 'Failed to update department');
    }
  }
);

/**
 * @openapi
 * /organization/departments/{id}:
 *   delete:
 *     summary: Delete a department
 *     description: Core departments.delete. Refused while people or sub-departments are in it.
 *     tags: [Departments]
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
router.delete('/:id', requirePermission('departments:delete'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const deptResult = await db.query(
      'SELECT id, name FROM departments WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );
    if (deptResult.rows.length === 0) return notFound(res, 'Department not found.');

    const userCount = await db.query('SELECT COUNT(*) as count FROM people WHERE department_id = $1', [id]);
    if (parseInt(userCount.rows[0].count) > 0) {
      return badRequest(res, 'Cannot delete department with assigned users. Please reassign users first.');
    }

    await db.query('DELETE FROM departments WHERE id = $1 AND organization_id = $2', [id, organizationId]);

    logger.info('Department deleted', {
      department_id: id,
      departmentName: deptResult.rows[0].name,
      deletedBy: req.user?.userId
    });
    return noContent(res);
  } catch (error: any) {
    if (error?.code === '23503') {
      // Core refuses deleting a department that sub-departments still sit under.
      return conflict(res, 'Cannot delete a department that has sub-departments. Move or delete them first.');
    }
    logger.error('Failed to delete department', { error: error.message });
    return serverError(res, 'Failed to delete department');
  }
});

export default router;
