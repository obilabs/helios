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
 * Core `job_titles`: name, description, is_active. A job title no longer
 * belongs to a department, so departmentId / departmentName answer null and a
 * departmentId in a request is ignored.
 */

/**
 * @openapi
 * /organization/job-titles:
 *   get:
 *     summary: List all job titles
 *     description: Get all job titles for the organization including user counts.
 *     tags: [Job Titles]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: List of job titles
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
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                         format: uuid
 *                       name:
 *                         type: string
 *                       description:
 *                         type: string
 *                       departmentId:
 *                         type: string
 *                         format: uuid
 *                       departmentName:
 *                         type: string
 *                       userCount:
 *                         type: integer
 *                       isActive:
 *                         type: boolean
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/', requirePermission('job_titles:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return validationErrorResponse(res, [{ field: 'organizationId', message: 'Organization ID not found' }]);
    }

    // Check if job_titles table exists
    const tableCheck = await db.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables
        WHERE table_schema = 'public'
        AND table_name = 'job_titles'
      ) as exists
    `);

    if (!tableCheck.rows[0]?.exists) {
      // Table doesn't exist yet - return empty array
      logger.debug('job_titles table does not exist yet');
      return successResponse(res, []);
    }

    const result = await db.query(`
      SELECT
        jt.id,
        jt.name,
        jt.description,
        NULL::uuid as "departmentId",
        jt.is_active as "isActive",
        jt.created_at as "createdAt",
        jt.updated_at as "updatedAt",
        NULL::text as "departmentName",
        (SELECT COUNT(*) FROM people p WHERE p.job_title_id = jt.id AND p.deleted_at IS NULL) as "userCount"
      FROM job_titles jt
      WHERE jt.organization_id = $1
      ORDER BY jt.name
    `, [organizationId]);

    successResponse(res, result.rows);
  } catch (error: any) {
    logger.error('Failed to fetch job titles', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to fetch job titles');
  }
});

/**
 * @openapi
 * /organization/job-titles/{id}:
 *   get:
 *     summary: Get a job title
 *     description: Get details of a specific job title including user count.
 *     tags: [Job Titles]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Job Title ID
 *     responses:
 *       200:
 *         description: Job title details
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/:id', requirePermission('job_titles:read'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const result = await db.query(`
      SELECT
        jt.id,
        jt.name,
        jt.description,
        NULL::uuid as "departmentId",
        jt.is_active as "isActive",
        jt.created_at as "createdAt",
        jt.updated_at as "updatedAt",
        NULL::text as "departmentName",
        (SELECT COUNT(*) FROM people p WHERE p.job_title_id = jt.id AND p.deleted_at IS NULL) as "userCount"
      FROM job_titles jt
      WHERE jt.id = $1 AND jt.organization_id = $2
    `, [id, organizationId]);

    if (result.rows.length === 0) {
      return notFoundResponse(res, 'Job Title');
    }

    successResponse(res, result.rows[0]);
  } catch (error: any) {
    logger.error('Failed to fetch job title', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to fetch job title');
  }
});

/**
 * @openapi
 * /organization/job-titles:
 *   post:
 *     summary: Create a job title
 *     description: Create a new job title in the organization.
 *     tags: [Job Titles]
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
 *                 description: Job title name
 *                 example: Software Engineer
 *               description:
 *                 type: string
 *               departmentId:
 *                 type: string
 *                 format: uuid
 *                 description: Optional department association
 *     responses:
 *       201:
 *         description: Job title created
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       409:
 *         description: Job title name already exists
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.post('/', requirePermission('job_titles:write'), [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('description').optional().trim(),
    body('departmentId').optional().isUUID(),
  ], async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return validationErrorResponse(res, errors.array().map(e => ({ field: (e as any).path, message: e.msg })));
    }

    try {
      const organizationId = req.user?.organizationId;
      const userId = req.user?.userId;
      const { name, description } = req.body;

      // Check if job title name already exists
      const existing = await db.query(
        'SELECT id FROM job_titles WHERE organization_id = $1 AND LOWER(name) = LOWER($2)',
        [organizationId, name]
      );

      if (existing.rows.length > 0) {
        return errorResponse(res, ErrorCode.CONFLICT, 'Job title with this name already exists');
      }

      const result = await db.query(`
        INSERT INTO job_titles (organization_id, name, description, created_by)
        VALUES ($1, $2, $3, $4)
        RETURNING
          id,
          name,
          description,
          NULL::uuid as "departmentId",
          is_active as "isActive",
          created_at as "createdAt"
      `, [
        organizationId,
        name,
        description || null,
        userId
      ]);

      logger.info('Job title created', {
        jobTitleId: result.rows[0].id,
        name,
        createdBy: userId
      });

      createdResponse(res, result.rows[0]);
    } catch (error: any) {
      if (error?.code === '23505') {
        return errorResponse(res, ErrorCode.CONFLICT, 'Job title with this name already exists');
      }
      logger.error('Failed to create job title', { error: error.message });
      errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to create job title');
    }
  }
);

/**
 * @openapi
 * /organization/job-titles/{id}:
 *   put:
 *     summary: Update a job title
 *     description: Update an existing job title.
 *     tags: [Job Titles]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Job Title ID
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
 *               departmentId:
 *                 type: string
 *                 format: uuid
 *               isActive:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Job title updated
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.put('/:id', requirePermission('job_titles:write'), [
    body('name').optional().trim().notEmpty(),
    body('description').optional().trim(),
    body('departmentId').optional().isUUID(),
    body('isActive').optional().isBoolean(),
  ], async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return validationErrorResponse(res, errors.array().map(e => ({ field: (e as any).path, message: e.msg })));
    }

    try {
      const { id } = req.params;
      const organizationId = req.user?.organizationId;
      const { name, description, isActive } = req.body;

      // Check if job title exists
      const existing = await db.query(
        'SELECT id FROM job_titles WHERE id = $1 AND organization_id = $2',
        [id, organizationId]
      );

      if (existing.rows.length === 0) {
        return notFoundResponse(res, 'Job Title');
      }

      const result = await db.query(`
        UPDATE job_titles SET
          name = COALESCE($1, name),
          description = COALESCE($2, description),
          is_active = COALESCE($3, is_active),
          updated_at = now()
        WHERE id = $4 AND organization_id = $5
        RETURNING
          id,
          name,
          description,
          NULL::uuid as "departmentId",
          is_active as "isActive",
          updated_at as "updatedAt"
      `, [
        name,
        description,
        isActive,
        id,
        organizationId
      ]);

      logger.info('Job title updated', {
        jobTitleId: id,
        updatedBy: req.user?.userId
      });

      successResponse(res, result.rows[0]);
    } catch (error: any) {
      if (error?.code === '23505') {
        return errorResponse(res, ErrorCode.CONFLICT, 'Job title with this name already exists');
      }
      logger.error('Failed to update job title', { error: error.message });
      errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to update job title');
    }
  }
);

/**
 * @openapi
 * /organization/job-titles/{id}:
 *   delete:
 *     summary: Delete a job title
 *     description: |
 *       Delete a job title. This does not affect users who have this job title.
 *       Users will retain their job title text value.
 *     tags: [Job Titles]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Job Title ID
 *     responses:
 *       200:
 *         description: Job title deleted
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.delete('/:id', requirePermission('job_titles:delete'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    // Check if job title exists
    const jtResult = await db.query(
      'SELECT id, name FROM job_titles WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    if (jtResult.rows.length === 0) {
      return notFoundResponse(res, 'Job Title');
    }

    // People hold the job title by reference: deleting it would clear theirs.
    const inUse = await db.query(
      'SELECT COUNT(*) as count FROM people WHERE job_title_id = $1',
      [id]
    );
    if (parseInt(inUse.rows[0].count) > 0) {
      return errorResponse(res, ErrorCode.CONFLICT, 'Cannot delete a job title that people hold. Deactivate it or reassign them first.');
    }

    await db.query(
      'DELETE FROM job_titles WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    logger.info('Job title deleted', {
      jobTitleId: id,
      jobTitleName: jtResult.rows[0].name,
      deletedBy: req.user?.userId
    });

    successResponse(res, { message: 'Job title deleted successfully' });
  } catch (error: any) {
    logger.error('Failed to delete job title', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to delete job title');
  }
});

export default router;
