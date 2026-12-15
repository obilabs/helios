import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import {
  successResponse,
  errorResponse,
  createdResponse,
  notFoundResponse,
  validationErrorResponse
} from '../utils/response.js';
import { ErrorCode } from '../types/error-codes.js';

const router = Router();

/*
 * Core `departments` holds name, description, parent_id and is_active; the
 * Google org-unit link (org_unit_id, org_unit_path, auto_sync_to_ou) lives in
 * helios_department_details. The API keeps its field names.
 */
const DEPARTMENT_FIELDS = `
        d.id,
        d.name,
        d.description,
        d.parent_id as "parentDepartmentId",
        hd.org_unit_id as "orgUnitId",
        hd.org_unit_path as "orgUnitPath",
        COALESCE(hd.auto_sync_to_ou, false) as "autoSyncToOu",
        d.is_active as "isActive"`;

/** People (not deleted) in a department. */
const USER_COUNT = `(SELECT COUNT(*) FROM people p WHERE p.department_id = d.id AND p.deleted_at IS NULL)`;

/**
 * @openapi
 * /departments:
 *   get:
 *     summary: List all departments
 *     description: Get all departments for the organization including user counts.
 *     tags: [Departments]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: List of departments
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Department'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/', requirePermission('departments:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return validationErrorResponse(res, [{ field: 'organizationId', message: 'Organization ID not found' }]);
    }

    const result = await db.query(`
      SELECT
${DEPARTMENT_FIELDS},
        d.created_at as "createdAt",
        d.updated_at as "updatedAt",
        parent.name as "parentDepartmentName",
        ${USER_COUNT} as "userCount"
      FROM departments d
      LEFT JOIN helios_department_details hd ON hd.department_id = d.id
      LEFT JOIN departments parent ON d.parent_id = parent.id
      WHERE d.organization_id = $1
      ORDER BY d.name
    `, [organizationId]);

    successResponse(res, result.rows);
  } catch (error: any) {
    logger.error('Failed to fetch departments', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to fetch departments');
  }
});

/**
 * @openapi
 * /departments/{id}:
 *   get:
 *     summary: Get a department
 *     description: Get details of a specific department including user count.
 *     tags: [Departments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Department ID
 *     responses:
 *       200:
 *         description: Department details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: '#/components/schemas/Department'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/:id', requirePermission('departments:read'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const result = await db.query(`
      SELECT
${DEPARTMENT_FIELDS},
        d.created_at as "createdAt",
        d.updated_at as "updatedAt",
        parent.name as "parentDepartmentName",
        ${USER_COUNT} as "userCount"
      FROM departments d
      LEFT JOIN helios_department_details hd ON hd.department_id = d.id
      LEFT JOIN departments parent ON d.parent_id = parent.id
      WHERE d.id = $1 AND d.organization_id = $2
    `, [id, organizationId]);

    if (result.rows.length === 0) {
      return notFoundResponse(res, 'Department');
    }

    successResponse(res, result.rows[0]);
  } catch (error: any) {
    logger.error('Failed to fetch department', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to fetch department');
  }
});

/**
 * @openapi
 * /departments:
 *   post:
 *     summary: Create a department
 *     description: Create a new department in the organization.
 *     tags: [Departments]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:
 *                 type: string
 *                 description: Department name
 *                 example: Engineering
 *               description:
 *                 type: string
 *               parentDepartmentId:
 *                 type: string
 *                 format: uuid
 *                 description: Parent department for hierarchy
 *               orgUnitId:
 *                 type: string
 *                 description: Google Workspace Org Unit ID
 *               orgUnitPath:
 *                 type: string
 *                 description: Google Workspace Org Unit Path
 *               autoSyncToOu:
 *                 type: boolean
 *                 description: Auto-sync users to Google OU
 *     responses:
 *       201:
 *         description: Department created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                 data:
 *                   $ref: '#/components/schemas/Department'
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       409:
 *         description: Department name already exists
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.post('/', requirePermission('departments:write'), [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('description').optional().trim(),
    body('parentDepartmentId').optional().isUUID(),
    body('orgUnitId').optional().trim(),
    body('orgUnitPath').optional().trim(),
    body('autoSyncToOu').optional().isBoolean(),
  ], async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return validationErrorResponse(res, errors.array().map(e => ({ field: (e as any).path, message: e.msg })));
    }

    try {
      const organizationId = req.user?.organizationId;
      const userId = req.user?.userId;
      const {
        name,
        description,
        parentDepartmentId,
        orgUnitId,
        orgUnitPath,
        autoSyncToOu
      } = req.body;

      // Check if department name already exists
      const existing = await db.query(
        'SELECT id FROM departments WHERE organization_id = $1 AND LOWER(name) = LOWER($2)',
        [organizationId, name]
      );

      if (existing.rows.length > 0) {
        return errorResponse(res, ErrorCode.CONFLICT, 'Department with this name already exists');
      }

      const result = await db.inTransaction(async () => {
        const inserted = await db.query(`
          INSERT INTO departments (organization_id, name, description, parent_id, created_by)
          VALUES ($1, $2, $3, $4, $5)
          RETURNING id
        `, [
          organizationId,
          name,
          description || null,
          parentDepartmentId || null,
          userId
        ]);
        const departmentId = inserted.rows[0].id;
        await db.query(`
          INSERT INTO helios_department_details (department_id, org_unit_id, org_unit_path, auto_sync_to_ou)
          VALUES ($1, $2, $3, $4)
        `, [departmentId, orgUnitId || null, orgUnitPath || null, autoSyncToOu || false]);
        return db.query(`
          SELECT
${DEPARTMENT_FIELDS},
            d.created_at as "createdAt"
          FROM departments d
          LEFT JOIN helios_department_details hd ON hd.department_id = d.id
          WHERE d.id = $1
        `, [departmentId]);
      });

      logger.info('Department created', {
        departmentId: result.rows[0].id,
        name,
        createdBy: userId
      });

      createdResponse(res, result.rows[0]);
    } catch (error: any) {
      if (error?.code === '23505') {
        return errorResponse(res, ErrorCode.CONFLICT, 'Department with this name already exists');
      }
      logger.error('Failed to create department', { error: error.message });
      errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to create department');
    }
  }
);

/**
 * @openapi
 * /departments/{id}:
 *   put:
 *     summary: Update a department
 *     description: Update an existing department.
 *     tags: [Departments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Department ID
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               parentDepartmentId:
 *                 type: string
 *                 format: uuid
 *               orgUnitId:
 *                 type: string
 *               orgUnitPath:
 *                 type: string
 *               autoSyncToOu:
 *                 type: boolean
 *               isActive:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Department updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                 data:
 *                   $ref: '#/components/schemas/Department'
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.put('/:id', requirePermission('departments:write'), [
    body('name').optional().trim().notEmpty(),
    body('description').optional().trim(),
    body('parentDepartmentId').optional().isUUID(),
    body('orgUnitId').optional().trim(),
    body('orgUnitPath').optional().trim(),
    body('autoSyncToOu').optional().isBoolean(),
    body('isActive').optional().isBoolean(),
  ], async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return validationErrorResponse(res, errors.array().map(e => ({ field: (e as any).path, message: e.msg })));
    }

    try {
      const { id } = req.params;
      const organizationId = req.user?.organizationId;
      const {
        name,
        description,
        parentDepartmentId,
        orgUnitId,
        orgUnitPath,
        autoSyncToOu,
        isActive
      } = req.body;

      // Check if department exists
      const existing = await db.query(
        'SELECT id FROM departments WHERE id = $1 AND organization_id = $2',
        [id, organizationId]
      );

      if (existing.rows.length === 0) {
        return notFoundResponse(res, 'Department');
      }

      const result = await db.inTransaction(async () => {
        await db.query(`
          UPDATE departments SET
            name = COALESCE($1, name),
            description = COALESCE($2, description),
            parent_id = COALESCE($3, parent_id),
            is_active = COALESCE($4, is_active),
            updated_at = now()
          WHERE id = $5 AND organization_id = $6
        `, [name, description, parentDepartmentId, isActive, id, organizationId]);
        await db.query(`
          INSERT INTO helios_department_details (department_id, org_unit_id, org_unit_path, auto_sync_to_ou)
          VALUES ($1, $2, $3, COALESCE($4, false))
          ON CONFLICT (department_id) DO UPDATE SET
            org_unit_id = COALESCE($2, helios_department_details.org_unit_id),
            org_unit_path = COALESCE($3, helios_department_details.org_unit_path),
            auto_sync_to_ou = COALESCE($4, helios_department_details.auto_sync_to_ou)
        `, [id, orgUnitId ?? null, orgUnitPath ?? null, autoSyncToOu ?? null]);
        return db.query(`
          SELECT
${DEPARTMENT_FIELDS},
            d.updated_at as "updatedAt"
          FROM departments d
          LEFT JOIN helios_department_details hd ON hd.department_id = d.id
          WHERE d.id = $1
        `, [id]);
      });

      logger.info('Department updated', {
        departmentId: id,
        updatedBy: req.user?.userId
      });

      successResponse(res, result.rows[0]);
    } catch (error: any) {
      if (error?.code === '23505') {
        return errorResponse(res, ErrorCode.CONFLICT, 'Department with this name already exists');
      }
      if (error?.code === '23514') {
        return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'A department cannot be its own parent');
      }
      logger.error('Failed to update department', { error: error.message });
      errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to update department');
    }
  }
);

/**
 * @openapi
 * /departments/{id}:
 *   delete:
 *     summary: Delete a department
 *     description: |
 *       Delete a department. Only allowed if no users are assigned to it.
 *       Users must be reassigned before deleting.
 *     tags: [Departments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Department ID
 *     responses:
 *       200:
 *         description: Department deleted
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *       400:
 *         description: Cannot delete - users still assigned
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.delete('/:id', requirePermission('departments:delete'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    // Check if department exists
    const deptResult = await db.query(
      'SELECT id, name FROM departments WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    if (deptResult.rows.length === 0) {
      return notFoundResponse(res, 'Department');
    }

    // Check if any users are assigned
    const userCount = await db.query(
      'SELECT COUNT(*) as count FROM people WHERE department_id = $1',
      [id]
    );

    if (parseInt(userCount.rows[0].count) > 0) {
      return errorResponse(res, ErrorCode.VALIDATION_ERROR, 'Cannot delete department with assigned users. Please reassign users first.');
    }

    await db.query(
      'DELETE FROM departments WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    logger.info('Department deleted', {
      departmentId: id,
      departmentName: deptResult.rows[0].name,
      deletedBy: req.user?.userId
    });

    successResponse(res, { message: 'Department deleted successfully' });
  } catch (error: any) {
    if (error?.code === '23503') {
      // Core refuses deleting a department that sub-departments still sit under.
      return errorResponse(res, ErrorCode.CONFLICT, 'Cannot delete a department that has sub-departments. Move or delete them first.');
    }
    logger.error('Failed to delete department', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to delete department');
  }
});

export default router;
