import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { dataQualityService } from '../services/data-quality.service.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { fail, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { refuseSignedOut } from '../lib/refusals.js';
import { invalid, orgOf } from '../lib/signature-replies.js';

const router = Router();

/**
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`, the orphan list
 * as `{ data, next_cursor }`, and `{ error: { code, message, details? } }`.
 * A validation refusal names the field and the rule in `details.fields`,
 * never the value sent. A failure is logged with fixed text and the
 * organization id only.
 */
const noOrganization = (res: Response) => refuseSignedOut(res, 'Organization ID not found');

/** The names these request fields had before; refused with the new one. */
const refuseOldNames = refuseRetiredNames({
  entityType: 'entity_type',
  orphanedValue: 'orphaned_value',
  targetId: 'target_id',
});

/** 400 `validation_failed` from express-validator's result: field and rule, never the value. */
function validationRefusal(req: Request, res: Response): Response | null {
  const errors = validationResult(req);
  if (errors.isEmpty()) return null;
  const fields = errors.array().map((e: any) => ({ field: String(e.path ?? e.param ?? ''), message: String(e.msg) }));
  return fail(res, 400, 'validation_failed', 'Validation failed', { fields });
}

/**
 * @openapi
 * tags:
 *   - name: Data Quality
 *     description: Data quality monitoring and orphan value resolution
 */

/**
 * @openapi
 * /api/v1/organization/data-quality/orphans:
 *   get:
 *     summary: Get all orphaned values
 *     description: Get all orphaned values (combined from departments, locations, cost centers), as `{ data, next_cursor }`.
 *     tags: [Data Quality]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "{ data: [orphan], next_cursor }"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/orphans', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const q = readListQuery(req, res);
    if (!q) return;

    const [deptQuality, locQuality, ccQuality] = await Promise.all([
      dataQualityService.getDepartmentQuality(organizationId),
      dataQualityService.getLocationQuality(organizationId),
      dataQualityService.getCostCenterQuality(organizationId)
    ]);

    // Combine all orphaned values with field indicator
    const orphans = [
      ...deptQuality.orphaned.map(o => ({ ...o, field: 'department' })),
      ...locQuality.orphaned.map(o => ({ ...o, field: 'location' })),
      ...ccQuality.orphaned.map(o => ({ ...o, field: 'cost_center' }))
    ];

    return pageOf(res, orphans, q);
  } catch {
    logger.error('Failed to fetch orphaned values', orgOf(req));
    return serverError(res, 'Failed to fetch orphaned values');
  }
});

/**
 * @openapi
 * /api/v1/organization/data-quality/report:
 *   get:
 *     summary: Get data quality report
 *     description: Get comprehensive data quality report.
 *     tags: [Data Quality]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Data quality report
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/report', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const report = await dataQualityService.getDataQualityReport(organizationId);

    return ok(res, report);
  } catch {
    logger.error('Failed to fetch data quality report', orgOf(req));
    return serverError(res, 'Failed to fetch data quality report');
  }
});

/**
 * @openapi
 * /api/v1/organization/data-quality/departments:
 *   get:
 *     summary: Get department data quality
 *     description: Get department-specific data quality metrics.
 *     tags: [Data Quality]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Department quality metrics
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/departments', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const quality = await dataQualityService.getDepartmentQuality(organizationId);

    return ok(res, quality);
  } catch {
    logger.error('Failed to fetch department quality', orgOf(req));
    return serverError(res, 'Failed to fetch department quality');
  }
});

/**
 * @openapi
 * /api/v1/organization/data-quality/locations:
 *   get:
 *     summary: Get location data quality
 *     description: Get location-specific data quality metrics.
 *     tags: [Data Quality]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Location quality metrics
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/locations', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const quality = await dataQualityService.getLocationQuality(organizationId);

    return ok(res, quality);
  } catch {
    logger.error('Failed to fetch location quality', orgOf(req));
    return serverError(res, 'Failed to fetch location quality');
  }
});

/**
 * @openapi
 * /api/v1/organization/data-quality/cost-centers:
 *   get:
 *     summary: Get cost center data quality
 *     description: Get cost center-specific data quality metrics.
 *     tags: [Data Quality]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Cost center quality metrics
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/cost-centers', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const quality = await dataQualityService.getCostCenterQuality(organizationId);

    return ok(res, quality);
  } catch {
    logger.error('Failed to fetch cost center quality', orgOf(req));
    return serverError(res, 'Failed to fetch cost center quality');
  }
});

/**
 * @openapi
 * /api/v1/organization/data-quality/managers:
 *   get:
 *     summary: Get manager relationship quality
 *     description: Get manager relationship data quality metrics.
 *     tags: [Data Quality]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Manager relationship quality metrics
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/managers', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const quality = await dataQualityService.getManagerQuality(organizationId);

    return ok(res, quality);
  } catch {
    logger.error('Failed to fetch manager quality', orgOf(req));
    return serverError(res, 'Failed to fetch manager quality');
  }
});

/**
 * @openapi
 * /api/v1/organization/data-quality/resolve-orphan:
 *   post:
 *     summary: Resolve an orphaned value
 *     description: Resolve an orphaned value by mapping to master data or creating new entry.
 *     tags: [Data Quality]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - entity_type
 *               - orphaned_value
 *               - resolution
 *             properties:
 *               entity_type:
 *                 type: string
 *                 enum: [department, location, cost_center]
 *               orphaned_value:
 *                 type: string
 *               resolution:
 *                 type: string
 *                 enum: [map, create, ignore]
 *               target_id:
 *                 type: string
 *                 format: uuid
 *     responses:
 *       200:
 *         description: "Orphan resolved (`{ data: { affected } }`)"
 *       400:
 *         description: Invalid request (`validation_failed`)
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       501:
 *         description: Cost center resolution is not implemented (`not_implemented`)
 */
// A bulk change: it rewrites the field on everyone holding the value,
// administrators and owners included, so it is admin:full.
router.post('/resolve-orphan', requirePermission('admin:full'), refuseOldNames, [
    body('entity_type').isIn(['department', 'location', 'cost_center']).withMessage('Invalid entity type'),
    body('orphaned_value').trim().notEmpty().withMessage('Orphaned value is required'),
    body('resolution').isIn(['map', 'create', 'ignore']).withMessage('Invalid resolution type'),
    body('target_id').optional().isUUID().withMessage('Target ID must be a valid UUID'),
  ], async (req: Request, res: Response) => {
    if (validationRefusal(req, res)) return;

    try {
      const organizationId = req.user?.organizationId;

      if (!organizationId) {
        return noOrganization(res);
      }

      const { entity_type: entityType, orphaned_value: orphanedValue, resolution, target_id: targetId } = req.body;

      // Validate that target_id is provided when resolution is 'map'
      if (resolution === 'map' && !targetId) {
        return invalid(res, 'target_id', 'Target ID is required when mapping to existing entity');
      }

      let result: { affected: number };

      switch (entityType) {
        case 'department':
          result = await dataQualityService.resolveOrphanedDepartment(
            organizationId,
            orphanedValue,
            resolution,
            targetId
          );
          break;
        case 'location':
          result = await dataQualityService.resolveOrphanedLocation(
            organizationId,
            orphanedValue,
            resolution,
            targetId
          );
          break;
        case 'cost_center':
          // TODO: Implement cost center resolution
          return fail(res, 501, 'not_implemented', 'Cost center resolution not yet implemented');
        default:
          return invalid(res, 'entity_type', 'Invalid entity type');
      }

      return ok(res, result);
    } catch {
      logger.error('Failed to resolve orphan', orgOf(req));
      return serverError(res, 'Failed to resolve orphan');
    }
  }
);

/**
 * @openapi
 * /api/v1/organization/data-quality/auto-import:
 *   post:
 *     operationId: import_master_data_from_users
 *     summary: Auto-import master data
 *     description: Auto-import unique values from user records into master data.
 *     tags: [Data Quality]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - entity_type
 *             properties:
 *               entity_type:
 *                 type: string
 *                 enum: [departments, locations, cost_centers]
 *     responses:
 *       200:
 *         description: "Data imported (`{ data: { imported } }`)"
 *       400:
 *         description: Invalid entity type (`validation_failed`)
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/auto-import', requirePermission('admin:full'), refuseOldNames, [
    body('entity_type').isIn(['departments', 'locations', 'cost_centers']).withMessage('Invalid entity type'),
  ], async (req: Request, res: Response) => {
    if (validationRefusal(req, res)) return;

    try {
      const organizationId = req.user?.organizationId;

      if (!organizationId) {
        return noOrganization(res);
      }

      const { entity_type: entityType } = req.body;

      const result = await dataQualityService.autoImportMasterData(organizationId, entityType);

      return ok(res, result);
    } catch {
      logger.error('Failed to auto-import master data', orgOf(req));
      return serverError(res, 'Failed to auto-import master data');
    }
  }
);

export default router;
