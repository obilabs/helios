import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import {
  badRequest,
  conflict,
  created,
  noContent,
  notFound,
  ok,
  readListQuery,
  listReply,
  serverError,
} from '../lib/api-reply.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { JOB_TITLE_COLUMNS, jobTitleItem } from '../lib/core-items.js';

const router = Router();

/*
 * Core `job_titles` (core endpoints job_titles.list, .get, .create, .update,
 * .delete): name, description, is_active. Replies are core's job title item;
 * the number of people holding each title is on GET /details.
 * Request bodies use the same field names.
 */

/** The names these request fields had before; refused with the new one. */
const refuseOldNames = refuseRetiredNames({ isActive: 'is_active' });

/** A validation refusal in the error shape, with the fields that failed. */
function invalid(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  badRequest(res, 'Validation failed', errors.array().map((e) => ({ field: (e as any).path, message: e.msg })));
  return true;
}

async function readJobTitle(id: string, organizationId: unknown) {
  const result = await db.query(
    `SELECT ${JOB_TITLE_COLUMNS} FROM job_titles jt WHERE jt.id = $1 AND jt.organization_id = $2`,
    [id, organizationId],
  );
  return result.rows[0] ? jobTitleItem(result.rows[0]) : null;
}

/**
 * @openapi
 * /organization/job-titles:
 *   get:
 *     summary: List job titles
 *     description: Core job_titles.list. Paged with `limit` (1-500, default 100) and `cursor`.
 *     tags: [Job Titles]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 500 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200:
 *         description: "`{ data: JobTitle[], next_cursor }`"
 *       400:
 *         description: Bad limit or cursor
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('job_titles:read'), async (req: Request, res: Response) => {
  const q = readListQuery(req, res);
  if (!q) return;
  try {
    const result = await db.query(
      `SELECT ${JOB_TITLE_COLUMNS} FROM job_titles jt
        WHERE jt.organization_id = $1
        ORDER BY jt.name, jt.id
        LIMIT $2 OFFSET $3`,
      [req.user?.organizationId, q.limit + 1, q.offset],
    );
    return listReply(res, result.rows.map(jobTitleItem), q);
  } catch (error: any) {
    logger.error('Failed to fetch job titles', { error: error.message });
    return serverError(res, 'Failed to fetch job titles');
  }
});

/**
 * @openapi
 * /organization/job-titles/details:
 *   get:
 *     summary: People per job title
 *     description: "`{ data: [{ id, person_count }] }` for every job title."
 *     tags: [Job Titles]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Counts
 */
router.get('/details', requirePermission('job_titles:read'), async (req: Request, res: Response) => {
  try {
    const result = await db.query(
      `SELECT jt.id,
              (SELECT COUNT(*) FROM people p WHERE p.job_title_id = jt.id AND p.deleted_at IS NULL)::int AS person_count
         FROM job_titles jt
        WHERE jt.organization_id = $1
        ORDER BY jt.name, jt.id`,
      [req.user?.organizationId],
    );
    return ok(res, result.rows.map((r: any) => ({ id: r.id, person_count: Number(r.person_count) || 0 })));
  } catch (error: any) {
    logger.error('Failed to fetch job title details', { error: error.message });
    return serverError(res, 'Failed to fetch job title details');
  }
});

/**
 * @openapi
 * /organization/job-titles/{id}:
 *   get:
 *     summary: Get a job title
 *     description: Core job_titles.get.
 *     tags: [Job Titles]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: JobTitle }`"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id', requirePermission('job_titles:read'), async (req: Request, res: Response) => {
  try {
    const item = await readJobTitle(req.params.id, req.user?.organizationId);
    if (!item) return notFound(res, 'Job title not found.');
    return ok(res, item);
  } catch (error: any) {
    logger.error('Failed to fetch job title', { error: error.message });
    return serverError(res, 'Failed to fetch job title');
  }
});

/**
 * @openapi
 * /organization/job-titles:
 *   post:
 *     summary: Create a job title
 *     description: Core job_titles.create. Body `{ name, description? }`.
 *     tags: [Job Titles]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       201:
 *         description: "`{ data: JobTitle }`"
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       409:
 *         description: A job title with this name exists
 */
router.post('/', requirePermission('job_titles:write'), refuseOldNames, [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('description').optional().trim(),
    body('department_id').optional({ values: 'null' }).isUUID(),
  ], async (req: Request, res: Response) => {
    if (invalid(req, res)) return;

    try {
      const organizationId = req.user?.organizationId;
      const userId = req.user?.userId;
      const { name, description } = req.body;

      const existing = await db.query(
        'SELECT id FROM job_titles WHERE organization_id = $1 AND LOWER(name) = LOWER($2)',
        [organizationId, name]
      );
      if (existing.rows.length > 0) {
        return conflict(res, 'Job title with this name already exists');
      }

      const inserted = await db.query(`
        INSERT INTO job_titles (organization_id, name, description, created_by)
        VALUES ($1, $2, $3, $4)
        RETURNING id, name, description, is_active, created_at, updated_at
      `, [organizationId, name, description || null, userId]);

      logger.info('Job title created', { job_title_id: inserted.rows[0].id, name, createdBy: userId });
      return created(res, jobTitleItem(inserted.rows[0]));
    } catch (error: any) {
      if (error?.code === '23505') return conflict(res, 'Job title with this name already exists');
      logger.error('Failed to create job title', { error: error.message });
      return serverError(res, 'Failed to create job title');
    }
  }
);

/**
 * @openapi
 * /organization/job-titles/{id}:
 *   put:
 *     summary: Update a job title
 *     description: Core job_titles.update. Body `{ name?, description?, is_active? }`.
 *     tags: [Job Titles]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: JobTitle }`"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.put('/:id', requirePermission('job_titles:write'), refuseOldNames, [
    body('name').optional().trim().notEmpty(),
    body('description').optional().trim(),
    body('department_id').optional({ values: 'null' }).isUUID(),
    body('is_active').optional().isBoolean(),
  ], async (req: Request, res: Response) => {
    if (invalid(req, res)) return;

    try {
      const { id } = req.params;
      const organizationId = req.user?.organizationId;
      const { name, description, is_active: isActive } = req.body;

      const existing = await db.query(
        'SELECT id FROM job_titles WHERE id = $1 AND organization_id = $2',
        [id, organizationId]
      );
      if (existing.rows.length === 0) return notFound(res, 'Job title not found.');

      const updated = await db.query(`
        UPDATE job_titles SET
          name = COALESCE($1, name),
          description = COALESCE($2, description),
          is_active = COALESCE($3, is_active),
          updated_at = now()
        WHERE id = $4 AND organization_id = $5
        RETURNING id, name, description, is_active, created_at, updated_at
      `, [name, description, isActive, id, organizationId]);

      logger.info('Job title updated', { job_title_id: id, updatedBy: req.user?.userId });
      return ok(res, jobTitleItem(updated.rows[0]));
    } catch (error: any) {
      if (error?.code === '23505') return conflict(res, 'Job title with this name already exists');
      logger.error('Failed to update job title', { error: error.message });
      return serverError(res, 'Failed to update job title');
    }
  }
);

/**
 * @openapi
 * /organization/job-titles/{id}:
 *   delete:
 *     summary: Delete a job title
 *     description: Core job_titles.delete. Refused (409) while people hold it.
 *     tags: [Job Titles]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       204:
 *         description: Deleted
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       409:
 *         description: People hold this job title
 */
router.delete('/:id', requirePermission('job_titles:delete'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const jtResult = await db.query(
      'SELECT id, name FROM job_titles WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );
    if (jtResult.rows.length === 0) return notFound(res, 'Job title not found.');

    // People hold the job title by reference: deleting it would clear theirs.
    const inUse = await db.query('SELECT COUNT(*) as count FROM people WHERE job_title_id = $1', [id]);
    if (parseInt(inUse.rows[0].count) > 0) {
      return conflict(res, 'Cannot delete a job title that people hold. Deactivate it or reassign them first.');
    }

    await db.query('DELETE FROM job_titles WHERE id = $1 AND organization_id = $2', [id, organizationId]);

    logger.info('Job title deleted', {
      job_title_id: id,
      job_title_name: jtResult.rows[0].name,
      deletedBy: req.user?.userId
    });
    return noContent(res);
  } catch (error: any) {
    logger.error('Failed to delete job title', { error: error.message });
    return serverError(res, 'Failed to delete job title');
  }
});

export default router;
