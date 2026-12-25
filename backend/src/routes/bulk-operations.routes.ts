import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import multer from 'multer';
import { bulkOperationsService } from '../services/bulk-operations.service.js';
import { csvParserService } from '../services/csv-parser.service.js';
import { authenticateToken } from '../middleware/auth.js';
import { logger } from '../utils/logger.js';
import { fail, isUuid, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { refuseSignedOut } from '../lib/refusals.js';
import { invalid, orgOf } from '../lib/signature-replies.js';
import { bulkValidationRules, retiredBulkHeaders, RETIRED_ITEM_FIELDS } from '../lib/bulk-fields.js';
import { refuseRetiredNames, retiredNameMessage, retiredNamesCheck } from '../lib/retired-names.js';

const router = Router();

/*
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`, the history and
 * template lists as `{ data, next_cursor }`, and
 * `{ error: { code, message, details? } }`. Statuses are those the routes
 * always had (a create answers 200). A CSV template or export is sent as the
 * file itself. A server error sends fixed text, and is logged with fixed text
 * and the organization id only.
 */
const signedOut = (res: Response) => refuseSignedOut(res, 'Authentication required');
const invalidId = (res: Response, what: string) => fail(res, 400, 'invalid_id', `Invalid ${what} ID`);

/** The names these routes' fields had before; a request that uses one is refused (lib/retired-names.ts). */
const refuseOldNames = refuseRetiredNames({
  operationType: 'operation_type',
  operationName: 'operation_name',
  templateData: 'template_data',
  syncToGoogleWorkspace: 'sync_to_google_workspace',
  userEmails: 'person_emails',
  targetOU: 'target_organizational_unit',
  itemCount: 'item_count',
});
/** The same for the rows inside a request: items, operations and a template's data. */
const refusedOldRow = retiredNamesCheck(RETIRED_ITEM_FIELDS);

/**
 * @openapi
 * tags:
 *   - name: Bulk Operations
 *     description: Bulk data operations with CSV import/export and Google Workspace sync
 *
 * components:
 *   schemas:
 *     BulkOperation:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *           format: uuid
 *         operation_type:
 *           type: string
 *         status:
 *           type: string
 *           enum: [pending, processing, completed, failed]
 *         total_items:
 *           type: integer
 *         processed_items:
 *           type: integer
 *         success_count:
 *           type: integer
 *         failure_count:
 *           type: integer
 *         created_at:
 *           type: string
 *           format: date-time
 *     BulkTemplate:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *           format: uuid
 *         name:
 *           type: string
 *         description:
 *           type: string
 *         operation_type:
 *           type: string
 *         template_data:
 *           type: object
 */

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype !== 'text/csv' && !file.originalname.endsWith('.csv')) {
      cb(new Error('Only CSV files are allowed'));
      return;
    }
    cb(null, true);
  },
});

const BULK_OPERATION_TYPES = [
  'user_update',
  'user_create',
  'user_suspend',
  'group_membership_add',
  'group_membership_remove',
];

function unknownOperationType(operationType: unknown): string | null {
  return typeof operationType === 'string' && BULK_OPERATION_TYPES.includes(operationType)
    ? null
    : `Unknown operation type. Supported: ${BULK_OPERATION_TYPES.join(', ')}`;
}

/**
 * @openapi
 * /api/v1/bulk/upload:
 *   post:
 *     summary: Upload and validate CSV file
 *     description: Upload a CSV file for bulk operations. Returns validated and transformed data.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required:
 *               - file
 *               - operation_type
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *               operation_type:
 *                 type: string
 *                 enum: [user_update, user_create, group_membership_add, group_membership_remove, user_suspend, user_delete]
 *     responses:
 *       200:
 *         description: CSV read; `valid` says whether every row passed
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     valid:
 *                       type: boolean
 *                     rows:
 *                       type: array
 *                       items:
 *                         type: object
 *                     errors:
 *                       type: array
 *                       items:
 *                         type: object
 *                     meta:
 *                       type: object
 *                     headers:
 *                       type: array
 *                       items:
 *                         type: string
 *       400:
 *         description: Missing file or type, or a column under its old name (`validation_failed`), or the CSV could not be read (`csv_invalid`, `details.errors`)
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/upload', requirePermission('admin:full'), upload.single('file'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    if (!req.file) {
      return invalid(res, 'file', 'No file uploaded');
    }

    const { operation_type: operationType } = req.body;
    if (!operationType) {
      return invalid(res, 'operation_type', 'Operation type is required');
    }

    // Parse CSV
    const csvContent = req.file.buffer.toString('utf-8');
    const parseResult = csvParserService.parseCSV(csvContent);

    if (!parseResult.success) {
      return fail(res, 400, 'csv_invalid', 'Failed to parse CSV', { errors: parseResult.errors });
    }
    // An old column would be dropped and its values lost, so the file is refused, naming each one.
    const oldHeaders = retiredBulkHeaders(operationType, parseResult.headers).map(({ header, use }) => (
      { field: header, message: retiredNameMessage(header, { [header]: use }) }));
    if (oldHeaders.length > 0) {
      return fail(res, 400, 'validation_failed', oldHeaders.map((h) => h.message).join(' '), { fields: oldHeaders });
    }

    // Define validation rules based on operation type
    const validationRules = bulkValidationRules(operationType);

    // Validate data
    const validationResult = csvParserService.validateData(
      parseResult.data || [],
      validationRules
    );

    // Transform to system format
    const transformedData = csvParserService.transformToSystemFormat(
      validationResult.data || [],
      operationType
    );

    // 200 either way: `valid` says whether every row passed, `errors` which did not.
    return ok(res, {
      valid: validationResult.success,
      rows: transformedData,
      errors: validationResult.errors ?? [],
      meta: validationResult.meta,
      headers: parseResult.headers,
    });
  } catch {
    logger.error('CSV upload error', orgOf(req));
    return serverError(res, 'Failed to process CSV file');
  }
});

/**
 * @openapi
 * /api/v1/bulk/preview:
 *   post:
 *     summary: Preview bulk operation changes
 *     description: Preview changes before executing a bulk operation.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - operation_type
 *               - items
 *             properties:
 *               operation_type:
 *                 type: string
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *     responses:
 *       200:
 *         description: Preview generated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     operation_type:
 *                       type: string
 *                     total_items:
 *                       type: integer
 *                     sample_items:
 *                       type: array
 *                     estimated_time:
 *                       type: integer
 *       400:
 *         description: Invalid request body
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/preview', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    if (refusedOldRow(res, req.body?.items)) return;
    const { operation_type: operationType, items } = req.body;

    if (!operationType || !items || !Array.isArray(items)) {
      return invalid(res, operationType ? 'items' : 'operation_type', 'Invalid request body');
    }

    const previewTypeError = unknownOperationType(operationType);
    if (previewTypeError) {
      return invalid(res, 'operation_type', previewTypeError);
    }

    // Generate preview summary
    const preview = {
      operation_type: operationType,
      total_items: items.length,
      sample_items: items.slice(0, 5), // Show first 5 items
      estimated_time: Math.ceil(items.length / 10) * 2, // Rough estimate: 10 items per 2 seconds
    };

    return ok(res, preview);
  } catch {
    logger.error('Preview error', orgOf(req));
    return serverError(res, 'Failed to generate preview');
  }
});

/**
 * @openapi
 * /api/v1/bulk/execute:
 *   post:
 *     summary: Execute bulk operation
 *     description: Queue a bulk operation for background processing.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - operation_type
 *               - items
 *             properties:
 *               operation_type:
 *                 type: string
 *               operation_name:
 *                 type: string
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *     responses:
 *       200:
 *         description: Operation queued
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     bulk_operation_id:
 *                       type: string
 *                       format: uuid
 *                     status:
 *                       type: string
 *                     total_items:
 *                       type: integer
 *       400:
 *         description: Invalid request body
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/execute', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    if (refusedOldRow(res, req.body?.items)) return;
    const { operation_type: operationType, operation_name: operationName, items } = req.body;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      return signedOut(res);
    }

    if (!operationType || !items || !Array.isArray(items) || items.length === 0) {
      return invalid(res, operationType ? 'items' : 'operation_type', 'Invalid request body');
    }

    const typeError = unknownOperationType(operationType);
    if (typeError) {
      return invalid(res, 'operation_type', typeError);
    }

    // Create bulk operation
    const operation = await bulkOperationsService.createBulkOperation({
      organizationId,
      operationType,
      operationName,
      items,
      createdBy: userId,
    });

    // Queue for processing
    await bulkOperationsService.queueBulkOperation(operation.id);

    return ok(res, {
      bulk_operation_id: operation.id,
      status: operation.status,
      total_items: operation.total_items,
    });
  } catch {
    logger.error('Execute error', orgOf(req));
    return serverError(res, 'Failed to execute bulk operation');
  }
});

/**
 * @openapi
 * /api/v1/bulk/status/{id}:
 *   get:
 *     summary: Get bulk operation status
 *     description: Get the current status and progress of a bulk operation.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Bulk operation ID
 *     responses:
 *       200:
 *         description: Operation status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   allOf:
 *                     - $ref: '#/components/schemas/BulkOperation'
 *                     - type: object
 *                       properties:
 *                         progress:
 *                           type: integer
 *                           description: Progress percentage
 *       404:
 *         description: Operation not found
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/status/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!isUuid(id)) return invalidId(res, 'bulk operation');
    const operation = await bulkOperationsService.getBulkOperation(id);

    if (!operation) {
      return notFound(res, 'Bulk operation not found');
    }

    // Calculate progress percentage
    const progress = operation.total_items > 0
      ? Math.floor((operation.processed_items / operation.total_items) * 100)
      : 0;

    return ok(res, { ...operation, progress });
  } catch {
    logger.error('Status error', orgOf(req));
    return serverError(res, 'Failed to get bulk operation status');
  }
});

/**
 * @openapi
 * /api/v1/bulk/history:
 *   get:
 *     summary: Get bulk operation history
 *     description: Get list of past bulk operations for the organization.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *           minimum: 1
 *           maximum: 500
 *         description: Operations per page, newest first
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: The next_cursor of the previous page
 *     responses:
 *       200:
 *         description: Operation history
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/BulkOperation'
 *                 next_cursor:
 *                   type: string
 *                   nullable: true
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/history', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return signedOut(res);
    }

    // Newest first, 50 a page unless `limit` says otherwise.
    const q = readListQuery(req, res, 50);
    if (!q) return;
    const operations = await bulkOperationsService.getBulkOperations(organizationId, { limit: q.limit + 1, offset: q.offset });

    return listReply(res, operations, q);
  } catch {
    logger.error('History error', orgOf(req));
    return serverError(res, 'Failed to get bulk operation history');
  }
});

/**
 * @openapi
 * /api/v1/bulk/template/{operation_type}:
 *   get:
 *     summary: Download CSV template
 *     description: Download a CSV template for a specific operation type.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: operation_type
 *         required: true
 *         schema:
 *           type: string
 *           enum: [user_update, user_create, group_membership_add, group_membership_remove, user_suspend, user_delete]
 *         description: Operation type
 *     responses:
 *       200:
 *         description: CSV template file
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 *       404:
 *         description: Template not found for this operation type
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/template/:operation_type', requirePermission('admin:full'), (req: Request, res: Response) => {
  try {
    const { operation_type: operationType } = req.params;
    const template = csvParserService.generateTemplate(operationType);

    if (!template) {
      return notFound(res, 'Template not found for this operation type');
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${operationType}_template.csv"`);
    res.send(template);
  } catch {
    logger.error('Template error', orgOf(req));
    return serverError(res, 'Failed to generate template');
  }
});

/**
 * @openapi
 * /api/v1/bulk/export:
 *   post:
 *     summary: Export data to CSV
 *     description: Export data array to a CSV file.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - data
 *             properties:
 *               data:
 *                 type: array
 *                 items:
 *                   type: object
 *               headers:
 *                 type: array
 *                 items:
 *                   type: string
 *               filename:
 *                 type: string
 *                 default: export.csv
 *     responses:
 *       200:
 *         description: CSV file
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 *       400:
 *         description: Invalid data
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/export', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const { data, headers, filename } = req.body;

    if (!data || !Array.isArray(data)) {
      return invalid(res, 'data', 'Invalid data');
    }

    const csv = csvParserService.exportToCSV(data, headers);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename || 'export.csv'}"`);
    res.send(csv);
  } catch {
    logger.error('Export error', orgOf(req));
    return serverError(res, 'Failed to export data');
  }
});

// ===== TEMPLATE MANAGEMENT ROUTES =====

/**
 * @openapi
 * /api/v1/bulk/templates:
 *   post:
 *     summary: Create a bulk operation template
 *     description: Create a reusable template for bulk operations.
 *     tags: [Bulk Operations]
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
 *               - operation_type
 *               - template_data
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               operation_type:
 *                 type: string
 *               template_data:
 *                 type: object
 *     responses:
 *       200:
 *         description: Template created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/BulkTemplate'
 *       400:
 *         description: Missing required fields
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/templates', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    if (refusedOldRow(res, req.body?.template_data)) return;
    const { name, description, operation_type: operationType, template_data: templateData } = req.body;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      return signedOut(res);
    }

    if (!name || !operationType || !templateData) {
      const missing = (['name', 'operation_type', 'template_data'] as const).find((f) => !req.body?.[f]) ?? 'name';
      return invalid(res, missing, 'name, operation_type and template_data are required');
    }

    const template = await bulkOperationsService.createTemplate({
      organizationId,
      name,
      description,
      operationType,
      templateData,
      createdBy: userId,
    });

    return ok(res, template);
  } catch {
    logger.error('Create template error', orgOf(req));
    return serverError(res, 'Failed to create template');
  }
});

/**
 * @openapi
 * /api/v1/bulk/templates:
 *   get:
 *     summary: List bulk operation templates
 *     description: Get all bulk operation templates for the organization.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Template list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/BulkTemplate'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/templates', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return signedOut(res);
    }

    const q = readListQuery(req, res);
    if (!q) return;
    const templates = await bulkOperationsService.getTemplates(organizationId, { limit: q.limit + 1, offset: q.offset });

    return listReply(res, templates, q);
  } catch {
    logger.error('Get templates error', orgOf(req));
    return serverError(res, 'Failed to get templates');
  }
});

/**
 * @openapi
 * /api/v1/bulk/templates/{id}:
 *   get:
 *     summary: Get template by ID
 *     description: Get a single bulk operation template by ID.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Template ID
 *     responses:
 *       200:
 *         description: Template details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/BulkTemplate'
 *       404:
 *         description: Template not found
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/templates/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!isUuid(id)) return invalidId(res, 'template');
    const template = await bulkOperationsService.getTemplate(id);

    if (!template) {
      return notFound(res, 'Template not found');
    }

    return ok(res, template);
  } catch {
    logger.error('Get template error', orgOf(req));
    return serverError(res, 'Failed to get template');
  }
});

/**
 * @openapi
 * /api/v1/bulk/templates/{id}:
 *   put:
 *     summary: Update template
 *     description: Update a bulk operation template.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Template ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               template_data:
 *                 type: object
 *     responses:
 *       200:
 *         description: Template updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/BulkTemplate'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.put('/templates/:id', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!isUuid(id)) return invalidId(res, 'template');
    if (refusedOldRow(res, req.body?.template_data)) return;
    const { name, description, template_data: templateData } = req.body;

    const template = await bulkOperationsService.updateTemplate(id, {
      name,
      description,
      templateData,
    });

    return ok(res, template);
  } catch {
    logger.error('Update template error', orgOf(req));
    return serverError(res, 'Failed to update template');
  }
});

/**
 * @openapi
 * /api/v1/bulk/templates/{id}:
 *   delete:
 *     summary: Delete template
 *     description: Delete a bulk operation template.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Template ID
 *     responses:
 *       200:
 *         description: Template deleted
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.delete('/templates/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!isUuid(id)) return invalidId(res, 'template');
    await bulkOperationsService.deleteTemplate(id);

    return ok(res, { deleted: true, id });
  } catch {
    logger.error('Delete template error', orgOf(req));
    return serverError(res, 'Failed to delete template');
  }
});

// ===== GOOGLE WORKSPACE SYNC ROUTES =====

/**
 * @openapi
 * /api/v1/bulk/sync/users:
 *   post:
 *     summary: Bulk update users with Google Workspace sync
 *     description: Bulk update users locally and sync changes to Google Workspace.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - items
 *             properties:
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *               sync_to_google_workspace:
 *                 type: boolean
 *                 default: true
 *     responses:
 *       200:
 *         description: Users updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     total_items:
 *                       type: integer
 *                     local_results:
 *                       type: object
 *                     google_workspace_results:
 *                       type: object
 *       400:
 *         description: Invalid items
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/sync/users', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    if (refusedOldRow(res, req.body?.items)) return;
    const { items, sync_to_google_workspace: syncToGoogleWorkspace = true } = req.body;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      return signedOut(res);
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return invalid(res, 'items', 'Items array is required and must not be empty');
    }

    // Get estimated time
    const estimate = bulkOperationsService.estimateBulkOperationTime(
      items.length,
      syncToGoogleWorkspace
    );

    // Process with sync
    const result = await bulkOperationsService.processBulkUserUpdatesWithSync(
      organizationId,
      items,
      userId
    );

    // 200 either way: `failure_count` above zero means some items did not go through.
    return ok(res, {
      total_items: items.length,
      failure_count: result.failureCount,
      local_results: {
        success_count: result.localResults.filter(r => r.success).length,
        failure_count: result.localResults.filter(r => !r.success).length,
      },
      google_workspace_results: {
        success_count: result.gwResults.filter(r => r.success).length,
        failure_count: result.gwResults.filter(r => !r.success).length,
        synced: result.gwResults.length > 0,
      },
      estimated_time: estimate,
    });
  } catch {
    logger.error('Bulk sync users error', orgOf(req));
    return serverError(res, 'Failed to process bulk user updates');
  }
});

/**
 * @openapi
 * /api/v1/bulk/sync/suspend:
 *   post:
 *     summary: Bulk suspend users with Google Workspace sync
 *     description: Suspend multiple users locally and in Google Workspace.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - person_emails
 *             properties:
 *               person_emails:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: email
 *     responses:
 *       200:
 *         description: Users suspended
 *       400:
 *         description: Invalid user emails
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/sync/suspend', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { person_emails: personEmails } = req.body;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      return signedOut(res);
    }

    if (!personEmails || !Array.isArray(personEmails) || personEmails.length === 0) {
      return invalid(res, 'person_emails', 'person_emails array is required and must not be empty');
    }

    const result = await bulkOperationsService.processBulkSuspendWithSync(
      organizationId,
      personEmails,
      userId
    );

    // 200 either way: `failure_count` above zero means some items did not go through.
    return ok(res, {
      total_items: personEmails.length,
      failure_count: result.failureCount,
      local_results: {
        success_count: result.localResults.filter(r => r.success).length,
        failure_count: result.localResults.filter(r => !r.success).length,
      },
      google_workspace_results: {
        success_count: result.gwResults.filter(r => r.success).length,
        failure_count: result.gwResults.filter(r => !r.success).length,
        synced: result.gwResults.length > 0,
      },
    });
  } catch {
    logger.error('Bulk sync suspend error', orgOf(req));
    return serverError(res, 'Failed to process bulk suspend');
  }
});

/**
 * @openapi
 * /api/v1/bulk/sync/move-ou:
 *   post:
 *     summary: Bulk move users to organizational unit
 *     description: Move multiple users to a new organizational unit in Google Workspace.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - person_emails
 *               - target_organizational_unit
 *             properties:
 *               person_emails:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: email
 *               target_organizational_unit:
 *                 type: string
 *                 description: Target organizational unit path
 *     responses:
 *       200:
 *         description: Users moved
 *       400:
 *         description: Invalid request
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/sync/move-ou', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const { person_emails: personEmails, target_organizational_unit: targetOrganizationalUnit } = req.body;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      return signedOut(res);
    }

    if (!personEmails || !Array.isArray(personEmails) || personEmails.length === 0) {
      return invalid(res, 'person_emails', 'person_emails array is required and must not be empty');
    }

    if (!targetOrganizationalUnit) {
      return invalid(res, 'target_organizational_unit', 'target_organizational_unit is required');
    }

    const result = await bulkOperationsService.processBulkMoveOUWithSync(
      organizationId,
      personEmails,
      targetOrganizationalUnit,
      userId
    );

    // 200 either way: `failure_count` above zero means some items did not go through.
    return ok(res, {
      total_items: personEmails.length,
      target_organizational_unit: targetOrganizationalUnit,
      failure_count: result.failureCount,
      local_results: {
        success_count: result.localResults.filter(r => r.success).length,
        failure_count: result.localResults.filter(r => !r.success).length,
      },
      google_workspace_results: {
        success_count: result.gwResults.filter(r => r.success).length,
        failure_count: result.gwResults.filter(r => !r.success).length,
        synced: result.gwResults.length > 0,
      },
    });
  } catch {
    logger.error('Bulk sync move OU error', orgOf(req));
    return serverError(res, 'Failed to process bulk OU move');
  }
});

/**
 * @openapi
 * /api/v1/bulk/sync/group-members:
 *   post:
 *     summary: Bulk manage group memberships
 *     description: Add or remove multiple group members with Google Workspace sync.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - operations
 *             properties:
 *               operations:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required:
 *                     - person_email
 *                     - group_id
 *                     - operation
 *                   properties:
 *                     person_email:
 *                       type: string
 *                       format: email
 *                     group_id:
 *                       type: string
 *                       format: uuid
 *                     operation:
 *                       type: string
 *                       enum: [add, remove]
 *     responses:
 *       200:
 *         description: Group memberships updated
 *       400:
 *         description: Invalid operations
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/sync/group-members', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    if (refusedOldRow(res, req.body?.operations)) return;
    const { operations } = req.body;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      return signedOut(res);
    }

    if (!operations || !Array.isArray(operations) || operations.length === 0) {
      return invalid(res, 'operations', 'operations array is required and must not be empty');
    }

    // Validate each operation
    for (const op of operations) {
      if (!op.person_email || !op.group_id || !['add', 'remove'].includes(op.operation)) {
        return invalid(res, 'operations', 'Each operation must have person_email, group_id, and operation (add/remove)');
      }
    }

    const result = await bulkOperationsService.processBulkGroupMembershipWithSync(
      organizationId,
      operations,
      userId
    );

    // 200 either way: `failure_count` above zero means some items did not go through.
    return ok(res, {
      total_operations: operations.length,
      failure_count: result.failureCount,
      local_results: {
        success_count: result.localResults.filter(r => r.success).length,
        failure_count: result.localResults.filter(r => !r.success).length,
      },
      google_workspace_results: {
        success_count: result.gwResults.filter(r => r.success).length,
        failure_count: result.gwResults.filter(r => !r.success).length,
        synced: result.gwResults.length > 0,
      },
    });
  } catch {
    logger.error('Bulk sync group members error', orgOf(req));
    return serverError(res, 'Failed to process bulk group membership operations');
  }
});

/**
 * @openapi
 * /api/v1/bulk/sync/estimate:
 *   get:
 *     summary: Get estimated time for bulk operation
 *     description: Get an estimated completion time for a bulk operation based on item count.
 *     tags: [Bulk Operations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: item_count
 *         required: true
 *         schema:
 *           type: integer
 *         description: Number of items to process
 *       - in: query
 *         name: sync_to_google_workspace
 *         schema:
 *           type: boolean
 *           default: false
 *         description: Include Google Workspace sync time
 *     responses:
 *       200:
 *         description: Time estimate
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     local_estimate_seconds:
 *                       type: number
 *                     gw_estimate_seconds:
 *                       type: number
 *                     total_estimate_seconds:
 *                       type: number
 *                     total_estimate_minutes:
 *                       type: number
 *       400:
 *         description: Invalid item count
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/sync/estimate', requirePermission('admin:full'), refuseOldNames, (req: Request, res: Response) => {
  try {
    const itemCount = parseInt(req.query.item_count as string) || 0;
    const includeGoogleWorkspace = req.query.sync_to_google_workspace === 'true';

    if (itemCount <= 0) {
      return invalid(res, 'item_count', 'item_count must be a positive number');
    }

    const estimate = bulkOperationsService.estimateBulkOperationTime(
      itemCount,
      includeGoogleWorkspace
    );

    return ok(res, estimate);
  } catch {
    logger.error('Estimate error', orgOf(req));
    return serverError(res, 'Failed to calculate estimate');
  }
});

export default router;
