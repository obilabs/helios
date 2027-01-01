import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { db } from '../database/connection.js';
import { signatureTemplateService } from '../services/signature-template.service.js';
import { MERGE_FIELDS } from '../types/signatures.js';
import { logger } from '../utils/logger.js';
import { created, fail, listReply, notFound, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { invalid, orgOf, refuseBadId } from '../lib/signature-replies.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { servedSyncError } from '../lib/signature-sync-errors.js';

/**
 * Signature templates, merge fields, the older template assignments and one
 * person's deployed signature.
 *
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`,
 * `{ data, next_cursor }` for the lists, and
 * `{ error: { code, message, details? } }`. Codes beyond the shared ones in
 * lib/signature-replies.ts:
 *
 *   400 name_taken            another template has this name
 *   400 template_in_use       the template is someone's signature now (`details.usage_count`)
 *   400 template_in_campaign  an active or scheduled campaign uses it (`details.campaign_count`)
 */
const router = Router();

const refusePreviewNames = refuseRetiredNames({ user_id: 'person_id', userId: 'person_id' });

// =====================================================
// MERGE FIELDS
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/merge-fields:
 *   get:
 *     summary: Get merge fields grouped by category
 *     description: Returns available merge fields (placeholders) for use in signature templates, grouped by category
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { <category>: [{ key, display_name, description, category, example, database_column? }] } }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/merge-fields', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    return ok(res, signatureTemplateService.getAvailableMergeFields());
  } catch {
    logger.error('Failed to read merge fields', orgOf(req));
    return serverError(res, 'Failed to get merge fields');
  }
});

/**
 * @openapi
 * /api/v1/signatures/merge-fields/list:
 *   get:
 *     summary: Get flat list of merge fields
 *     description: Returns all available merge fields as one list.
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/merge-fields/list', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const q = readListQuery(req, res);
    if (!q) return;
    return pageOf(res, MERGE_FIELDS, q);
  } catch {
    logger.error('Failed to read the merge field list', orgOf(req));
    return serverError(res, 'Failed to get merge fields list');
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates/validate:
 *   post:
 *     summary: Validate merge fields in template HTML
 *     description: Extracts and validates all merge fields from HTML content, identifying any invalid fields
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - html_content
 *             properties:
 *               html_content:
 *                 type: string
 *     responses:
 *       200:
 *         description: "`{ data: { merge_fields, invalid_fields, is_valid } }`"
 *       400:
 *         description: "No html_content (`validation_failed`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/templates/validate', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const { html_content } = req.body;

    if (!html_content) {
      return invalid(res, 'html_content', 'html_content is required');
    }

    const mergeFields = signatureTemplateService.extractMergeFields(html_content);
    const invalidFields = signatureTemplateService.validateMergeFields(mergeFields);

    return ok(res, { merge_fields: mergeFields, invalid_fields: invalidFields, is_valid: invalidFields.length === 0 });
  } catch {
    logger.error('Failed to validate a signature template', orgOf(req));
    return serverError(res, 'Failed to validate template');
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates/preview:
 *   post:
 *     summary: Preview rendered template
 *     description: Renders template HTML with a person's data, or sample data, for preview
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - html_content
 *             properties:
 *               html_content:
 *                 type: string
 *               person_id:
 *                 type: string
 *                 format: uuid
 *     responses:
 *       200:
 *         description: "`{ data: { html, plain_text, merge_fields_used, missing_fields, tracking_enabled, tracking_info } }`"
 *       400:
 *         description: "No html_content (`validation_failed`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/templates/preview', requirePermission('signatures:read'), refusePreviewNames, async (req: Request, res: Response) => {
  try {
    const { html_content, person_id: personId } = req.body;

    if (!html_content) {
      return invalid(res, 'html_content', 'html_content is required');
    }

    const rendered = await signatureTemplateService.previewTemplate(html_content, personId);

    // Check if user tracking is enabled for the organization (if a user was selected)
    let trackingEnabled = false;
    if (personId) {
      trackingEnabled = await signatureTemplateService.isUserTrackingEnabled(personId);
    }

    return ok(res, {
      ...rendered,
      tracking_enabled: trackingEnabled,
      tracking_info: trackingEnabled ? {
        message: 'User tracking pixel will be included when signature is deployed',
        note: 'The tracking pixel is invisible and does not affect signature appearance',
      } : null,
    });
  } catch {
    logger.error('Failed to preview a signature template', orgOf(req));
    return serverError(res, 'Failed to preview template');
  }
});

// =====================================================
// SIGNATURE TEMPLATES
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/templates:
 *   post:
 *     summary: Create signature template
 *     tags: [Signatures]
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
 *               - html_content
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               html_content:
 *                 type: string
 *               mobile_html_content:
 *                 type: string
 *               plain_text_content:
 *                 type: string
 *               thumbnail_asset_id:
 *                 type: string
 *                 format: uuid
 *               category:
 *                 type: string
 *               variables_used:
 *                 type: array
 *                 items:
 *                   type: string
 *               is_active:
 *                 type: boolean
 *                 default: true
 *               is_default:
 *                 type: boolean
 *                 default: false
 *     responses:
 *       201:
 *         description: "`{ data: template }`"
 *       400:
 *         description: "A required field is missing (`validation_failed`) or the name is taken (`name_taken`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 */
router.post('/templates', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    const {
      name,
      description,
      html_content,
      mobile_html_content,
      plain_text_content,
      thumbnail_asset_id,
      category,
      variables_used,
      is_active = true,
      is_default = false,
    } = req.body;

    // Validate required fields
    if (!name || !html_content) {
      return invalid(res, name ? 'html_content' : 'name', 'Name and html_content are required');
    }

    // Check if template name already exists
    const existingTemplate = await db.query(
      `SELECT id FROM signature_templates WHERE organization_id = $1 AND name = $2`,
      [organizationId, name]
    );

    if (existingTemplate.rows.length > 0) {
      return fail(res, 400, 'name_taken', 'Template with this name already exists');
    }

    // If this is set as default, unset other defaults
    if (is_default) {
      await db.query(
        `UPDATE signature_templates SET is_default = false WHERE organization_id = $1`,
        [organizationId]
      );
    }

    // Insert template
    const result = await db.query(
      `INSERT INTO signature_templates (
        organization_id,
        name,
        description,
        html_content,
        mobile_html_content,
        plain_text_content,
        thumbnail_asset_id,
        category,
        variables_used,
        is_active,
        status,
        is_default,
        created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *`,
      [
        organizationId,
        name,
        description || null,
        html_content,
        mobile_html_content || null,
        plain_text_content || null,
        thumbnail_asset_id || null,
        category || null,
        variables_used ? JSON.stringify(variables_used) : null,
        is_active,
        // The effective-signature view filters on status = 'active' while the
        // UI only knows is_active; the seed default 'draft' made every new
        // template invisible to deployment (2026-09-08: "1 skipped").
        is_active ? 'active' : 'draft',
        is_default,
        userId,
      ]
    );

    return created(res, result.rows[0]);
  } catch {
    logger.error('Failed to create a signature template', orgOf(req));
    return serverError(res, 'Failed to create template');
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates:
 *   get:
 *     summary: List signature templates
 *     description: The organization's templates, default first, then newest. Archived (deleted) templates are left out unless `status` asks for them.
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: category
 *         schema:
 *           type: string
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *       - in: query
 *         name: is_active
 *         schema:
 *           type: boolean
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search by name or description
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *           default: 100
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/templates', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { category, is_active, status, search } = req.query;
    const q = readListQuery(req, res);
    if (!q) return;

    let query = `
      SELECT
        st.*,
        u.email as created_by_email,
        u.first_name || ' ' || u.last_name as created_by_name,
        pa.public_url as thumbnail_url,
        (SELECT COUNT(*) FROM signature_assignments sa WHERE sa.template_id = st.id AND sa.is_active = true) as assignment_count,
        (SELECT COUNT(*) FROM user_signature_status us WHERE us.current_template_id = st.id) as usage_count
      FROM signature_templates st
      LEFT JOIN person_directory u ON u.id = st.created_by
      LEFT JOIN public_assets pa ON pa.id = st.thumbnail_asset_id
      WHERE st.organization_id = $1
    `;
    const params: any[] = [organizationId];
    let paramIndex = 2;

    // Filter by category
    if (category) {
      query += ` AND st.category = $${paramIndex}`;
      params.push(category);
      paramIndex++;
    }

    // Deleted (archived) templates are left out unless asked for by status.
    if (status) {
      query += ` AND st.status = $${paramIndex}`;
      params.push(status);
      paramIndex++;
    } else {
      query += ` AND st.status <> 'archived'`;
    }

    // Filter by active status
    if (is_active !== undefined) {
      query += ` AND st.is_active = $${paramIndex}`;
      params.push(is_active === 'true');
      paramIndex++;
    }

    // Search by name or description
    if (search) {
      query += ` AND (st.name ILIKE $${paramIndex} OR st.description ILIKE $${paramIndex})`;
      params.push(`%${search}%`);
      paramIndex++;
    }

    query += ` ORDER BY st.is_default DESC, st.created_at DESC, st.id LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
    params.push(q.limit + 1, q.offset);

    const result = await db.query(query, params);
    return listReply(res, result.rows, q);
  } catch {
    logger.error('Failed to list signature templates', orgOf(req));
    return serverError(res, 'Failed to list templates');
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates/{template_id}:
 *   get:
 *     summary: Get template details
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: template_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: "`{ data: template }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         description: "Template not found (`not_found`)"
 */
router.get('/templates/:template_id', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { template_id: templateId } = req.params;
    if (refuseBadId(res, templateId, 'template')) return;

    const result = await db.query(
      `SELECT
        st.*,
        u.email as created_by_email,
        u.first_name || ' ' || u.last_name as created_by_name,
        pa.public_url as thumbnail_url,
        (SELECT COUNT(*) FROM signature_assignments sa WHERE sa.template_id = st.id AND sa.is_active = true) as assignment_count,
        (SELECT COUNT(*) FROM user_signature_status us WHERE us.current_template_id = st.id) as usage_count
      FROM signature_templates st
      LEFT JOIN person_directory u ON u.id = st.created_by
      LEFT JOIN public_assets pa ON pa.id = st.thumbnail_asset_id
      WHERE st.id = $1 AND st.organization_id = $2`,
      [templateId, organizationId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'Template not found');
    }

    return ok(res, result.rows[0]);
  } catch {
    logger.error('Failed to read a signature template', orgOf(req));
    return serverError(res, 'Failed to get template');
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates/{template_id}:
 *   put:
 *     summary: Update signature template
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: template_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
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
 *               html_content:
 *                 type: string
 *               mobile_html_content:
 *                 type: string
 *               plain_text_content:
 *                 type: string
 *               thumbnail_asset_id:
 *                 type: string
 *                 format: uuid
 *               category:
 *                 type: string
 *               variables_used:
 *                 type: array
 *                 items:
 *                   type: string
 *               is_active:
 *                 type: boolean
 *               is_default:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: "`{ data: template }`"
 *       400:
 *         description: "Nothing to change (`validation_failed`) or the name is taken (`name_taken`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: "Template not found (`not_found`)"
 */
router.put('/templates/:template_id', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { template_id: templateId } = req.params;
    if (refuseBadId(res, templateId, 'template')) return;

    const {
      name,
      description,
      html_content,
      mobile_html_content,
      plain_text_content,
      thumbnail_asset_id,
      category,
      variables_used,
      is_active,
      is_default,
    } = req.body;

    // Verify template exists and belongs to organization
    const templateCheck = await db.query(
      `SELECT id FROM signature_templates WHERE id = $1 AND organization_id = $2`,
      [templateId, organizationId]
    );

    if (templateCheck.rows.length === 0) {
      return notFound(res, 'Template not found');
    }

    // If name is being changed, check for duplicates
    if (name) {
      const duplicateCheck = await db.query(
        `SELECT id FROM signature_templates WHERE organization_id = $1 AND name = $2 AND id != $3`,
        [organizationId, name, templateId]
      );

      if (duplicateCheck.rows.length > 0) {
        return fail(res, 400, 'name_taken', 'Template with this name already exists');
      }
    }

    // If setting as default, unset other defaults
    if (is_default === true) {
      await db.query(
        `UPDATE signature_templates SET is_default = false WHERE organization_id = $1 AND id != $2`,
        [organizationId, templateId]
      );
    }

    // Build update query dynamically
    const updates: string[] = [];
    const values: any[] = [];
    let valueIndex = 1;

    if (name !== undefined) {
      updates.push(`name = $${valueIndex++}`);
      values.push(name);
    }
    if (description !== undefined) {
      updates.push(`description = $${valueIndex++}`);
      values.push(description);
    }
    if (html_content !== undefined) {
      updates.push(`html_content = $${valueIndex++}`);
      values.push(html_content);
    }
    if (mobile_html_content !== undefined) {
      updates.push(`mobile_html_content = $${valueIndex++}`);
      values.push(mobile_html_content);
    }
    if (plain_text_content !== undefined) {
      updates.push(`plain_text_content = $${valueIndex++}`);
      values.push(plain_text_content);
    }
    if (thumbnail_asset_id !== undefined) {
      updates.push(`thumbnail_asset_id = $${valueIndex++}`);
      values.push(thumbnail_asset_id);
    }
    if (category !== undefined) {
      updates.push(`category = $${valueIndex++}`);
      values.push(category);
    }
    if (variables_used !== undefined) {
      updates.push(`variables_used = $${valueIndex++}`);
      values.push(variables_used ? JSON.stringify(variables_used) : null);
    }
    if (is_active !== undefined) {
      updates.push(`is_active = $${valueIndex++}`);
      values.push(is_active);
      // Keep the view's status flag in step with is_active (see create).
      updates.push(`status = $${valueIndex++}`);
      values.push(is_active ? 'active' : 'draft');
    }
    if (is_default !== undefined) {
      updates.push(`is_default = $${valueIndex++}`);
      values.push(is_default);
    }

    if (updates.length === 0) {
      return invalid(res, 'body', 'No fields to update');
    }

    updates.push(`updated_at = CURRENT_TIMESTAMP`);

    // Add template ID and organization ID to values
    values.push(templateId, organizationId);

    const result = await db.query(
      `UPDATE signature_templates
       SET ${updates.join(', ')}
       WHERE id = $${valueIndex} AND organization_id = $${valueIndex + 1}
       RETURNING *`,
      values
    );

    return ok(res, result.rows[0]);
  } catch {
    logger.error('Failed to update a signature template', orgOf(req));
    return serverError(res, 'Failed to update template');
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates/{template_id}:
 *   delete:
 *     summary: Delete signature template
 *     description: |
 *       Archives a signature template: kept for history, gone from the list.
 *       Refused while the template is someone's signature or an active or scheduled campaign uses it.
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: template_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: "`{ data: { deleted: true, id } }`"
 *       400:
 *         description: "In use (`template_in_use`, `details.usage_count`; or `template_in_campaign`, `details.campaign_count`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: "Template not found (`not_found`)"
 */
router.delete('/templates/:template_id', requirePermission('signatures:delete'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { template_id: templateId } = req.params;
    if (refuseBadId(res, templateId, 'template')) return;

    // Check if template exists
    const templateCheck = await db.query(
      `SELECT id FROM signature_templates WHERE id = $1 AND organization_id = $2`,
      [templateId, organizationId]
    );

    if (templateCheck.rows.length === 0) {
      return notFound(res, 'Template not found');
    }

    // Is it in anyone's mailbox? The sync records what it deployed in
    // user_signature_status. (This read user_signatures, which nothing writes,
    // so the guard never fired and the card always said "0 users".)
    const usageCheck = await db.query(
      `SELECT COUNT(*) as count FROM user_signature_status WHERE current_template_id = $1`,
      [templateId]
    );

    const inUse = parseInt(usageCheck.rows[0].count);
    if (inUse > 0) {
      return fail(
        res, 400, 'template_in_use',
        `This template is the signature of ${inUse} ${inUse === 1 ? 'person' : 'people'} right now. Remove its assignments, run a sync so their signatures are cleared, then delete it.`,
        { usage_count: inUse },
      );
    }

    // Check if template is in active campaigns
    const campaignCheck = await db.query(
      `SELECT COUNT(*) as count FROM signature_campaigns
       WHERE template_id = $1 AND status IN ('active', 'scheduled')`,
      [templateId]
    );

    const inCampaigns = parseInt(campaignCheck.rows[0].count);
    if (inCampaigns > 0) {
      return fail(res, 400, 'template_in_campaign', 'Cannot delete template - it is used in active campaigns', { campaign_count: inCampaigns });
    }

    // Archive it: kept for history (campaigns and tracking refer to it) but
    // gone from the templates list. Only setting is_active = false left it
    // listed as "Inactive", the same as a draft, after the admin deleted it.
    await db.query(
      `UPDATE signature_templates SET status = 'archived', is_active = false, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [templateId]
    );

    return ok(res, { deleted: true, id: templateId });
  } catch {
    logger.error('Failed to delete a signature template', orgOf(req));
    return serverError(res, 'Failed to delete template');
  }
});

// =====================================================
// TEMPLATE ASSIGNMENTS (the first assignment rules; the screens use /signatures/v2/assignments)
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/assignments:
 *   post:
 *     operationId: create_legacy_signature_assignment
 *     summary: Create a legacy signature assignment
 *     description: |
 *       Creates a rule to assign a signature template to users (the first assignment rules; the
 *       screens use /signatures/v2/assignments). Lower priority wins.
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - template_id
 *               - target_type
 *             properties:
 *               template_id:
 *                 type: string
 *                 format: uuid
 *               template_type:
 *                 type: string
 *               target_type:
 *                 type: string
 *                 enum: [organization, user, department, google_group, org_unit, microsoft_group]
 *               target_user_id:
 *                 type: string
 *                 format: uuid
 *               target_department_id:
 *                 type: string
 *                 format: uuid
 *               target_group_email:
 *                 type: string
 *               target_org_unit_path:
 *                 type: string
 *               priority:
 *                 type: integer
 *               is_active:
 *                 type: boolean
 *                 default: true
 *               activation_date:
 *                 type: string
 *                 format: date-time
 *               expiration_date:
 *                 type: string
 *                 format: date-time
 *     responses:
 *       201:
 *         description: "`{ data: assignment }`"
 *       400:
 *         description: "A required field is missing or target_type is not allowed (`validation_failed`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: "Template not found (`not_found`)"
 */
router.post('/assignments', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    const {
      template_id,
      template_type,
      target_type,
      target_user_id,
      target_department_id,
      target_group_email,
      target_org_unit_path,
      priority,
      is_active = true,
      activation_date,
      expiration_date,
    } = req.body;

    // Validate required fields
    if (!template_id || !target_type) {
      return invalid(res, template_id ? 'target_type' : 'template_id', 'template_id and target_type are required');
    }

    // Verify template exists
    const templateCheck = await db.query(
      `SELECT id, template_type FROM signature_templates WHERE id = $1 AND organization_id = $2`,
      [template_id, organizationId]
    );

    if (templateCheck.rows.length === 0) {
      return notFound(res, 'Template not found');
    }

    // Validate target_type
    const validTypes = ['organization', 'user', 'department', 'google_group', 'org_unit', 'microsoft_group'];
    if (!validTypes.includes(target_type)) {
      return invalid(res, 'target_type', `Invalid target_type. Must be one of: ${validTypes.join(', ')}`);
    }

    // Auto-calculate priority if not provided
    let calculatedPriority = priority;
    if (!calculatedPriority) {
      const priorityMap: Record<string, number> = {
        user: 1,
        department: 2,
        google_group: 3,
        microsoft_group: 3,
        org_unit: 4,
        organization: 5,
      };
      calculatedPriority = priorityMap[target_type] || 5;
    }

    // Insert assignment
    const result = await db.query(
      `INSERT INTO template_assignments (
        organization_id,
        template_id,
        template_type,
        target_type,
        target_user_id,
        target_department_id,
        target_group_email,
        target_org_unit_path,
        priority,
        is_active,
        activation_date,
        expiration_date,
        created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *`,
      [
        organizationId,
        template_id,
        template_type || templateCheck.rows[0].template_type,
        target_type,
        target_user_id || null,
        target_department_id || null,
        target_group_email || null,
        target_org_unit_path || null,
        calculatedPriority,
        is_active,
        activation_date || null,
        expiration_date || null,
        userId,
      ]
    );

    return created(res, result.rows[0]);
  } catch {
    logger.error('Failed to create a template assignment', orgOf(req));
    return serverError(res, 'Failed to create assignment');
  }
});

/**
 * @openapi
 * /api/v1/signatures/assignments:
 *   get:
 *     operationId: list_legacy_signature_assignments
 *     summary: List the legacy signature assignments
 *     description: >-
 *       The first assignment rules, by priority then newest. They are kept only here: signatures
 *       are deployed from the rules in /signatures/v2/assignments.
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: template_id
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: target_type
 *         schema:
 *           type: string
 *           enum: [organization, user, department, google_group, org_unit, microsoft_group]
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *           default: 100
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/assignments', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { template_id, target_type } = req.query;
    const q = readListQuery(req, res);
    if (!q) return;

    let query = `
      SELECT
        ta.*,
        st.name as template_name,
        st.category AS template_category,
        CASE
          WHEN ta.target_type = 'user' THEN (SELECT first_name || ' ' || last_name FROM person_directory WHERE id = ta.target_user_id)
          WHEN ta.target_type = 'department' THEN (SELECT name FROM departments WHERE id = ta.target_department_id)
          WHEN ta.target_type = 'google_group' THEN ta.target_group_email
          WHEN ta.target_type = 'microsoft_group' THEN ta.target_group_email
          WHEN ta.target_type = 'org_unit' THEN ta.target_org_unit_path
          WHEN ta.target_type = 'organization' THEN 'Everyone'
          ELSE 'Unknown'
        END as target_display
      FROM template_assignments ta
      JOIN signature_templates st ON st.id = ta.template_id
      WHERE ta.organization_id = $1 AND NOT EXISTS (SELECT 1 FROM people gone WHERE gone.id = ta.target_user_id AND gone.deleted_at IS NOT NULL)
    `;
    const params: any[] = [organizationId];
    let paramIndex = 2;

    if (template_id) {
      query += ` AND ta.template_id = $${paramIndex}`;
      params.push(template_id);
      paramIndex++;
    }

    if (target_type) {
      query += ` AND ta.target_type = $${paramIndex}`;
      params.push(target_type);
      paramIndex++;
    }

    query += ` ORDER BY ta.priority ASC, ta.created_at DESC, ta.id LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
    params.push(q.limit + 1, q.offset);

    const result = await db.query(query, params);
    return listReply(res, result.rows, q);
  } catch {
    logger.error('Failed to list template assignments', orgOf(req));
    return serverError(res, 'Failed to list assignments');
  }
});

/**
 * @openapi
 * /api/v1/signatures/assignments/{assignment_id}:
 *   delete:
 *     operationId: delete_legacy_signature_assignment
 *     summary: Delete a legacy signature assignment
 *     description: >-
 *       Deletes one of the first assignment rules permanently. No deployed signature changes.
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: assignment_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: "`{ data: { deleted: true, id } }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: "Assignment not found (`not_found`)"
 */
router.delete('/assignments/:assignment_id', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { assignment_id: assignmentId } = req.params;
    if (refuseBadId(res, assignmentId, 'assignment')) return;

    const result = await db.query(
      `DELETE FROM template_assignments WHERE id = $1 AND organization_id = $2 RETURNING id`,
      [assignmentId, organizationId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'Assignment not found');
    }

    return ok(res, { deleted: true, id: assignmentId });
  } catch {
    logger.error('Failed to delete a template assignment', orgOf(req));
    return serverError(res, 'Failed to delete assignment');
  }
});

// =====================================================
// USER SIGNATURES
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/users/{user_id}:
 *   get:
 *     operationId: get_user_signature
 *     summary: Get a person's deployed signature
 *     description: What the last signature sync deployed for this person, with the template.
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: user_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: "`{ data: { person_id, current_template_id, template_name, template_html, person_email, person_name, sync_status, last_synced_at, ... } }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         description: "Nothing deployed for this person yet (`not_found`)"
 */
router.get('/users/:user_id', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { user_id: userId } = req.params;
    if (refuseBadId(res, userId, 'person')) return;

    // user_signature_status is the table the sync writes. This route read
    // user_signatures, which nothing writes, so the person panel showed
    // "Pending / Never" after a successful deploy.
    const result = await db.query(
      `SELECT
        us.*,
        st.name as template_name,
        st.html_content as template_html,
        ou.email as person_email,
        ou.first_name || ' ' || ou.last_name as person_name
      FROM user_signature_status us
      LEFT JOIN signature_templates st ON st.id = us.current_template_id
      LEFT JOIN person_directory ou ON ou.id = us.user_id
      WHERE us.user_id = $1 AND us.organization_id = $2`,
      [userId, organizationId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'User signature not found');
    }

    // The stored reason is served as fixed text only.
    const { user_id: personId, ...row } = result.rows[0];
    return ok(res, { person_id: personId, ...row, ...('sync_error' in row ? { sync_error: servedSyncError(row.sync_error) } : {}) });
  } catch {
    logger.error('Failed to read a person\'s signature', orgOf(req));
    return serverError(res, 'Failed to get user signature');
  }
});

export default router;
