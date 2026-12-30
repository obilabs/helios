import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { sessionHolds } from '../utils/roles.js';
import { checkTarget } from '../lib/account-guard.js';
import { refusePermission, refuseTarget } from '../lib/refusals.js';
import { authenticateToken } from '../middleware/auth.js';
import { customFieldsService } from '../services/custom-fields.service.js';
import { logger } from '../utils/logger.js';
import { fail, isUuid, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { orgOf } from '../lib/signature-replies.js';

const router = Router();

/**
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`, the field lists
 * as `{ data, next_cursor }` (paged in the query, ties broken by id), and
 * `{ error: { code, message, details? } }`. A user id in the path that is not
 * a UUID is 400 `invalid_id`, after the permission check. A failure is logged
 * with fixed text and the organization id only, and a server error sends
 * fixed text.
 */
const noOrganization = (res: Response, message = 'Organization ID not found') =>
  fail(res, 400, 'no_organization', message);
/** Field names this API had before they were snake_case: refused, naming the new one. */
const refuseOldNames = refuseRetiredNames({
  fieldKey: 'field_key', fieldLabel: 'field_label', fieldType: 'field_type',
  fieldCategory: 'field_category', isRequired: 'is_required', isVisibleToUser: 'is_visible_to_user',
  isVisibleInDirectory: 'is_visible_in_directory', isVisibleInProfile: 'is_visible_in_profile', isUsedInSignatures: 'is_used_in_signatures',
  validationRules: 'validation_rules', fieldOptions: 'field_options', helpText: 'help_text',
  defaultValue: 'default_value', displayOrder: 'display_order', iconName: 'icon_name',
  maxFileSize: 'max_file_size', allowedFileTypes: 'allowed_file_types', imageDimensions: 'image_dimensions',
});
const invalidId = (res: Response) => fail(res, 400, 'invalid_id', 'Invalid user ID');

/**
 * @openapi
 * tags:
 *   - name: Custom Fields
 *     description: Custom field definitions and user field values management
 */

// All routes require authentication
router.use(authenticateToken);

/**
 * @openapi
 * /api/v1/organization/custom-fields/definitions:
 *   get:
 *     summary: Get custom field definitions
 *     description: Get all custom field definitions for the organization, as `{ data, next_cursor }` (`limit` 1 to 500, default 100, and `cursor`).
 *     tags: [Custom Fields]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Field definitions
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/definitions', async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const q = readListQuery(req, res);
    if (!q) return;

    listReply(res, await customFieldsService.getFieldDefinitions(organizationId, { limit: q.limit + 1, offset: q.offset }), q);
  } catch {
    logger.error('Failed to get custom field definitions', orgOf(req));
    serverError(res, 'Failed to get custom field definitions');
  }
});

/**
 * @openapi
 * /api/v1/organization/custom-fields/definitions/category/{category}:
 *   get:
 *     operationId: list_custom_field_definitions_by_category
 *     summary: Get fields by category
 *     description: Get custom field definitions filtered by category, as `{ data, next_cursor }`.
 *     tags: [Custom Fields]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: category
 *         required: true
 *         schema:
 *           type: string
 *         description: Field category
 *     responses:
 *       200:
 *         description: Field definitions for category
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/definitions/category/:category', async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { category } = req.params;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const q = readListQuery(req, res);
    if (!q) return;

    listReply(res, await customFieldsService.getFieldsByCategory(organizationId, category, { limit: q.limit + 1, offset: q.offset }), q);
  } catch {
    logger.error('Failed to get fields by category', orgOf(req));
    serverError(res, 'Failed to get fields by category');
  }
});

/**
 * @openapi
 * /api/v1/organization/custom-fields/signature-fields:
 *   get:
 *     summary: Get signature fields
 *     description: Get fields that can be used in email signatures, as `{ data, next_cursor }`.
 *     tags: [Custom Fields]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Signature-eligible fields
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/signature-fields', requirePermission('signatures:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const q = readListQuery(req, res);
    if (!q) return;

    listReply(res, await customFieldsService.getSignatureFields(organizationId, { limit: q.limit + 1, offset: q.offset }), q);
  } catch {
    logger.error('Failed to get signature fields', orgOf(req));
    serverError(res, 'Failed to get signature fields');
  }
});

/**
 * @openapi
 * /api/v1/organization/custom-fields/available-defaults:
 *   get:
 *     summary: Get available default fields
 *     description: Get available default fields that can be enabled, as `{ data, next_cursor }`.
 *     tags: [Custom Fields]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Available default fields
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/available-defaults', requirePermission('settings:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const q = readListQuery(req, res);
    if (!q) return;

    listReply(res, await customFieldsService.getAvailableDefaultFields({ limit: q.limit + 1, offset: q.offset }), q);
  } catch {
    logger.error('Failed to get available default fields', orgOf(req));
    serverError(res, 'Failed to get available default fields');
  }
});

/**
 * @openapi
 * /api/v1/organization/custom-fields/definitions:
 *   post:
 *     summary: Create or update field definition
 *     description: Create or update a custom field definition (admin only).
 *     tags: [Custom Fields]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - field_key
 *               - field_label
 *             properties:
 *               field_key:
 *                 type: string
 *               field_label:
 *                 type: string
 *               field_type:
 *                 type: string
 *               field_category:
 *                 type: string
 *     responses:
 *       200:
 *         description: Field definition saved
 *       400:
 *         description: Missing required fields
 *       403:
 *         description: Admin access required
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/definitions', requirePermission('settings:write'), refuseOldNames, async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      noOrganization(res, 'Organization or user ID not found');
      return;
    }

    // Field definitions are organization settings (settings:write).
    if (!sessionHolds(req.user, 'settings:write')) {
      refusePermission(res, 'settings:write', 'Only administrators can manage custom field definitions');
      return;
    }

    const fieldData = req.body ?? {};

    if (!fieldData.field_key || !fieldData.field_label) {
      fail(res, 400, 'validation_failed', 'Field key and label are required', {
        fields: [
          ...(fieldData.field_key ? [] : [{ field: 'field_key', message: 'Field key is required' }]),
          ...(fieldData.field_label ? [] : [{ field: 'field_label', message: 'Field label is required' }]),
        ],
      });
      return;
    }

    ok(res, await customFieldsService.upsertFieldDefinition(organizationId, fieldData, userId));
  } catch {
    logger.error('Failed to save custom field definition', orgOf(req));
    serverError(res, 'Failed to save custom field definition');
  }
});

/**
 * @openapi
 * /api/v1/organization/custom-fields/definitions/{field_key}:
 *   delete:
 *     summary: Delete field definition
 *     description: Delete (deactivate) a custom field definition (admin only).
 *     tags: [Custom Fields]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: field_key
 *         required: true
 *         schema:
 *           type: string
 *         description: Field key to delete
 *     responses:
 *       200:
 *         description: Field deleted
 *       403:
 *         description: Admin access required
 *       404:
 *         description: Field not found
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.delete('/definitions/:field_key', requirePermission('settings:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { field_key: fieldKey } = req.params;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    // Only admins can delete field definitions
    if (!sessionHolds(req.user, 'settings:write')) {
      refusePermission(res, 'settings:write', 'Only administrators can delete custom field definitions');
      return;
    }

    const deleted = await customFieldsService.deleteFieldDefinition(organizationId, fieldKey);

    if (!deleted) {
      notFound(res, 'Custom field definition not found');
      return;
    }

    ok(res, { deleted: true, field_key: fieldKey });
  } catch {
    logger.error('Failed to delete custom field definition', orgOf(req));
    serverError(res, 'Failed to delete custom field definition');
  }
});

/**
 * @openapi
 * /api/v1/organization/custom-fields/user/{user_id}:
 *   get:
 *     operationId: get_user_custom_fields
 *     summary: Get user's field values
 *     description: Get a user's custom field values.
 *     tags: [Custom Fields]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: user_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: The person's id
 *     responses:
 *       200:
 *         description: User's field values
 *       403:
 *         description: Insufficient permissions
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/user/:user_id', async (req: Request, res: Response): Promise<void> => {
  try {
    const { user_id: userId } = req.params;
    const requestingUserId = req.user?.userId;

    // Your own fields, or anyone's with people:read.
    if (userId !== requestingUserId && !sessionHolds(req.user, 'people:read')) {
      refusePermission(res, 'people:read', 'Insufficient permissions to view user custom fields');
      return;
    }

    if (!isUuid(userId)) {
      invalidId(res);
      return;
    }

    ok(res, await customFieldsService.getUserFieldValues(userId));
  } catch {
    logger.error('Failed to get user custom field values', orgOf(req));
    serverError(res, 'Failed to get user custom field values');
  }
});

/**
 * @openapi
 * /api/v1/organization/custom-fields/user/{user_id}:
 *   put:
 *     operationId: update_user_custom_fields
 *     summary: Update user's field values
 *     description: Update a user's custom field values.
 *     tags: [Custom Fields]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: user_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: The person's id
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: true
 *     responses:
 *       200:
 *         description: Field values updated
 *       403:
 *         description: Insufficient permissions
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.put('/user/:user_id', async (req: Request, res: Response): Promise<void> => {
  try {
    const { user_id: userId } = req.params;
    const requestingUserId = req.user?.userId;
    const fieldValues = req.body;

    // Your own fields, or someone else's with people:write and the target
    // rule (lib/account-guard.ts).
    if (userId !== requestingUserId) {
      if (!sessionHolds(req.user, 'people:write')) {
        refusePermission(res, 'people:write', 'Insufficient permissions to update user custom fields');
        return;
      }
      if (!isUuid(userId)) {
        invalidId(res);
        return;
      }
      const d = await checkTarget(requestingUserId!, userId);
      if (!d.ok) {
        refuseTarget(res, d);
        return;
      }
    }

    await customFieldsService.updateUserFieldValues(userId, fieldValues);

    ok(res, { updated: true, person_id: userId });
  } catch {
    logger.error('Failed to update user custom field values', orgOf(req));
    serverError(res, 'Failed to update custom field values');
  }
});

/**
 * @openapi
 * /api/v1/organization/custom-fields/initialize-defaults:
 *   post:
 *     operationId: add_default_custom_fields
 *     summary: Initialize default fields
 *     description: Initialize default custom fields for the organization (admin only).
 *     tags: [Custom Fields]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Default fields initialized
 *       403:
 *         description: Admin access required
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/initialize-defaults', requirePermission('settings:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      noOrganization(res, 'Organization or user ID not found');
      return;
    }

    // Field definitions are organization settings (settings:write).
    if (!sessionHolds(req.user, 'settings:write')) {
      refusePermission(res, 'settings:write', 'Only administrators can initialize default fields');
      return;
    }

    await customFieldsService.initializeDefaultFields(organizationId, userId);

    ok(res, { initialized: true });
  } catch {
    logger.error('Failed to initialize default fields', orgOf(req));
    serverError(res, 'Failed to initialize default fields');
  }
});

export default router;