import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { db } from '../database/connection.js';
import { requireAuth } from '../middleware/auth.js';
import { signatureTemplateService } from '../services/signature-template.service.js';
import { MERGE_FIELDS } from '../types/signatures.js';
import { logger } from '../utils/logger.js';
import { logSafe } from '../utils/log-safe.js';

const router = Router();

// =====================================================
// TEMPLATE TYPES
// =====================================================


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
 *         description: Merge fields grouped by category
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   additionalProperties:
 *                     type: array
 *                     items:
 *                       type: object
 *                       properties:
 *                         field:
 *                           type: string
 *                         label:
 *                           type: string
 *                         example:
 *                           type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/merge-fields', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const grouped = signatureTemplateService.getAvailableMergeFields();
    return res.json({ success: true, data: grouped });
  } catch (error: any) {
    console.error('Error getting merge fields:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to get merge fields',
    });
  }
});

/**
 * @openapi
 * /api/v1/signatures/merge-fields/list:
 *   get:
 *     summary: Get flat list of merge fields
 *     description: Returns all available merge fields as a flat list
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Flat list of merge fields
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       field:
 *                         type: string
 *                       label:
 *                         type: string
 *                       category:
 *                         type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/merge-fields/list', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    return res.json({ success: true, data: MERGE_FIELDS });
  } catch (error: any) {
    console.error('Error getting merge fields list:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to get merge fields list',
    });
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
 *                 description: HTML content containing merge fields to validate
 *     responses:
 *       200:
 *         description: Validation results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     mergeFields:
 *                       type: array
 *                       items:
 *                         type: string
 *                     invalidFields:
 *                       type: array
 *                       items:
 *                         type: string
 *                     isValid:
 *                       type: boolean
 *       400:
 *         description: Missing html_content
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/templates/validate', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const { html_content } = req.body;

    if (!html_content) {
      return res.status(400).json({
        success: false,
        error: 'html_content is required',
      });
    }

    const mergeFields = signatureTemplateService.extractMergeFields(html_content);
    const invalidFields = signatureTemplateService.validateMergeFields(mergeFields);

    return res.json({
      success: true,
      data: {
        mergeFields,
        invalidFields,
        isValid: invalidFields.length === 0,
      },
    });
  } catch (error: any) {
    console.error('Error validating template:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to validate template',
    });
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates/preview:
 *   post:
 *     summary: Preview rendered template
 *     description: Renders template HTML with user data or sample data for preview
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
 *                 description: HTML template content with merge fields
 *               user_id:
 *                 type: string
 *                 format: uuid
 *                 description: Optional user ID to use real user data for preview
 *     responses:
 *       200:
 *         description: Rendered HTML preview
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: string
 *                   description: HTML content with merge fields replaced
 *       400:
 *         description: Missing html_content
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/templates/preview', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const { html_content, user_id } = req.body;

    if (!html_content) {
      return res.status(400).json({
        success: false,
        error: 'html_content is required',
      });
    }

    const rendered = await signatureTemplateService.previewTemplate(html_content, user_id);

    // Check if user tracking is enabled for the organization (if a user was selected)
    let trackingEnabled = false;
    if (user_id) {
      trackingEnabled = await signatureTemplateService.isUserTrackingEnabled(user_id);
    }

    return res.json({
      success: true,
      data: {
        ...rendered,
        trackingEnabled,
        trackingInfo: trackingEnabled ? {
          message: 'User tracking pixel will be included when signature is deployed',
          note: 'The tracking pixel is invisible and does not affect signature appearance',
        } : null,
      },
    });
  } catch (error: any) {
    logger.error('Error previewing template', { error: logSafe(error) });
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to preview template',
    });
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
 *     description: Creates a new email signature template. Requires admin permission.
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
 *                 description: Template name (must be unique)
 *               description:
 *                 type: string
 *               html_content:
 *                 type: string
 *                 description: HTML content of the signature template
 *               mobile_html_content:
 *                 type: string
 *                 description: Mobile-optimized HTML content
 *               plain_text_content:
 *                 type: string
 *                 description: Plain text fallback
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
 *         description: Template created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 data:
 *                   $ref: '#/components/schemas/SignatureTemplate'
 *       400:
 *         description: Missing required fields or duplicate name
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
      return res.status(400).json({
        success: false,
        error: 'Name and html_content are required',
      });
    }

    // Check if template name already exists
    const existingTemplate = await db.query(
      `SELECT id FROM signature_templates WHERE organization_id = $1 AND name = $2`,
      [organizationId, name]
    );

    if (existingTemplate.rows.length > 0) {
      return res.status(400).json({
        success: false,
        error: 'Template with this name already exists',
      });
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

    return res.status(201).json({
      success: true,
      message: 'Template created successfully',
      data: result.rows[0],
    });
  } catch (error: any) {
    console.error('Error creating template:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to create template',
    });
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates:
 *   get:
 *     summary: List signature templates
 *     description: Returns paginated list of signature templates for the organization
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: category
 *         schema:
 *           type: string
 *         description: Filter by category
 *       - in: query
 *         name: is_active
 *         schema:
 *           type: boolean
 *         description: Filter by active status
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search by name or description
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Page number
 *       - in: query
 *         name: per_page
 *         schema:
 *           type: integer
 *           default: 50
 *         description: Items per page
 *     responses:
 *       200:
 *         description: Paginated list of templates
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/SignatureTemplate'
 *                 pagination:
 *                   $ref: '#/components/schemas/Pagination'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/templates', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const {
      category,
      is_active,
      status,
      search,
      page = '1',
      per_page = '50',
    } = req.query;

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

    // Count total
    const countResult = await db.query(
      `SELECT COUNT(*) FROM (${query}) as count_query`,
      params
    );
    const total = parseInt(countResult.rows[0].count);

    // Add pagination and sorting
    const limit = parseInt(per_page as string);
    const offset = (parseInt(page as string) - 1) * limit;
    query += ` ORDER BY st.is_default DESC, st.created_at DESC LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
    params.push(limit, offset);

    const result = await db.query(query, params);

    return res.json({
      success: true,
      data: result.rows,
      pagination: {
        page: parseInt(page as string),
        per_page: limit,
        total,
        total_pages: Math.ceil(total / limit),
      },
    });
  } catch (error: any) {
    console.error('Error listing templates:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to list templates',
    });
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates/{templateId}:
 *   get:
 *     summary: Get template details
 *     description: Returns detailed information about a specific signature template
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: templateId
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
 *                 success:
 *                   type: boolean
 *                 data:
 *                   $ref: '#/components/schemas/SignatureTemplate'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         description: Template not found
 */
router.get('/templates/:templateId', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { templateId } = req.params;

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
      return res.status(404).json({
        success: false,
        error: 'Template not found',
      });
    }

    return res.json({
      success: true,
      data: result.rows[0],
    });
  } catch (error: any) {
    console.error('Error getting template:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to get template',
    });
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates/{templateId}:
 *   put:
 *     summary: Update signature template
 *     description: Updates an existing signature template. Requires admin permission.
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: templateId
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
 *         description: Template updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 data:
 *                   $ref: '#/components/schemas/SignatureTemplate'
 *       400:
 *         description: No fields to update or duplicate name
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: Template not found
 */
router.put('/templates/:templateId', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { templateId } = req.params;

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
      return res.status(404).json({
        success: false,
        error: 'Template not found',
      });
    }

    // If name is being changed, check for duplicates
    if (name) {
      const duplicateCheck = await db.query(
        `SELECT id FROM signature_templates WHERE organization_id = $1 AND name = $2 AND id != $3`,
        [organizationId, name, templateId]
      );

      if (duplicateCheck.rows.length > 0) {
        return res.status(400).json({
          success: false,
          error: 'Template with this name already exists',
        });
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
      return res.status(400).json({
        success: false,
        error: 'No fields to update',
      });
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

    return res.json({
      success: true,
      message: 'Template updated successfully',
      data: result.rows[0],
    });
  } catch (error: any) {
    console.error('Error updating template:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to update template',
    });
  }
});

/**
 * @openapi
 * /api/v1/signatures/templates/{templateId}:
 *   delete:
 *     summary: Delete signature template
 *     description: |
 *       Soft-deletes a signature template by setting is_active to false.
 *       Cannot delete templates that are currently assigned to users or used in active campaigns.
 *       Requires admin permission.
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: templateId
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
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       400:
 *         description: Template is in use and cannot be deleted
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: Template not found
 */
router.delete('/templates/:templateId', requirePermission('signatures:delete'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { templateId } = req.params;

    // Check if template exists
    const templateCheck = await db.query(
      `SELECT id FROM signature_templates WHERE id = $1 AND organization_id = $2`,
      [templateId, organizationId]
    );

    if (templateCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Template not found',
      });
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
      return res.status(400).json({
        success: false,
        error: `This template is the signature of ${inUse} ${inUse === 1 ? 'person' : 'people'} right now. Remove its assignments, run a sync so their signatures are cleared, then delete it.`,
        usage_count: usageCheck.rows[0].count,
      });
    }

    // Check if template is in active campaigns
    const campaignCheck = await db.query(
      `SELECT COUNT(*) as count FROM signature_campaigns
       WHERE template_id = $1 AND status IN ('active', 'scheduled')`,
      [templateId]
    );

    if (parseInt(campaignCheck.rows[0].count) > 0) {
      return res.status(400).json({
        success: false,
        error: 'Cannot delete template - it is used in active campaigns',
        campaign_count: campaignCheck.rows[0].count,
      });
    }

    // Archive it: kept for history (campaigns and tracking refer to it) but
    // gone from the templates list. Only setting is_active = false left it
    // listed as "Inactive", the same as a draft, after the admin deleted it.
    await db.query(
      `UPDATE signature_templates SET status = 'archived', is_active = false, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [templateId]
    );

    return res.json({
      success: true,
      message: 'Template deleted successfully',
    });
  } catch (error: any) {
    console.error('Error deleting template:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to delete template',
    });
  }
});

// =====================================================
// SIGNATURE ASSIGNMENTS
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/assignments:
 *   post:
 *     summary: Create signature assignment
 *     description: |
 *       Creates a rule to assign a signature template to users.
 *       Templates can be assigned to individual users, departments, groups, OUs, or the entire organization.
 *       Priority determines which assignment wins when multiple apply (lower = higher priority).
 *       Requires admin permission.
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
 *                 description: Required when target_type is 'user'
 *               target_department_id:
 *                 type: string
 *                 format: uuid
 *                 description: Required when target_type is 'department'
 *               target_group_email:
 *                 type: string
 *                 description: Required when target_type is 'google_group' or 'microsoft_group'
 *               target_org_unit_path:
 *                 type: string
 *                 description: Required when target_type is 'org_unit'
 *               priority:
 *                 type: integer
 *                 description: Assignment priority (lower wins). Auto-calculated if not provided.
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
 *         description: Assignment created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 data:
 *                   $ref: '#/components/schemas/SignatureAssignment'
 *       400:
 *         description: Invalid target_type or missing required fields
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: Template not found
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
      return res.status(400).json({
        success: false,
        error: 'template_id and target_type are required',
      });
    }

    // Verify template exists
    const templateCheck = await db.query(
      `SELECT id, template_type FROM signature_templates WHERE id = $1 AND organization_id = $2`,
      [template_id, organizationId]
    );

    if (templateCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Template not found',
      });
    }

    // Validate target_type
    const validTypes = ['organization', 'user', 'department', 'google_group', 'org_unit', 'microsoft_group'];
    if (!validTypes.includes(target_type)) {
      return res.status(400).json({
        success: false,
        error: `Invalid target_type. Must be one of: ${validTypes.join(', ')}`,
      });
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

    return res.status(201).json({
      success: true,
      message: 'Assignment created successfully',
      data: result.rows[0],
    });
  } catch (error: any) {
    console.error('Error creating assignment:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to create assignment',
    });
  }
});

/**
 * @openapi
 * /api/v1/signatures/assignments:
 *   get:
 *     summary: List signature assignments
 *     description: Returns list of signature template assignment rules
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: template_id
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Filter by template ID
 *       - in: query
 *         name: target_type
 *         schema:
 *           type: string
 *           enum: [organization, user, department, google_group, org_unit, microsoft_group]
 *         description: Filter by target type
 *     responses:
 *       200:
 *         description: List of assignments
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/SignatureAssignment'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/assignments', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { template_id, target_type } = req.query;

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
      WHERE ta.organization_id = $1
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

    query += ` ORDER BY ta.priority ASC, ta.created_at DESC`;

    const result = await db.query(query, params);

    return res.json({
      success: true,
      data: result.rows,
    });
  } catch (error: any) {
    console.error('Error listing assignments:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to list assignments',
    });
  }
});

/**
 * @openapi
 * /api/v1/signatures/assignments/{assignmentId}:
 *   delete:
 *     summary: Delete signature assignment
 *     description: Permanently deletes a signature assignment rule. Requires admin permission.
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: assignmentId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Assignment ID
 *     responses:
 *       200:
 *         description: Assignment deleted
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
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: Assignment not found
 */
router.delete('/assignments/:assignmentId', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { assignmentId } = req.params;

    const result = await db.query(
      `DELETE FROM template_assignments WHERE id = $1 AND organization_id = $2 RETURNING id`,
      [assignmentId, organizationId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Assignment not found',
      });
    }

    return res.json({
      success: true,
      message: 'Assignment deleted successfully',
    });
  } catch (error: any) {
    console.error('Error deleting assignment:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to delete assignment',
    });
  }
});

// =====================================================
// TEMPLATE CAMPAIGNS
// =====================================================






// =====================================================
// USER SIGNATURES
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/users/{userId}:
 *   get:
 *     summary: Get user signature settings
 *     description: Returns the current signature settings and applied template for a specific user
 *     tags: [Signatures]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: User ID
 *     responses:
 *       200:
 *         description: User signature settings
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     user_id:
 *                       type: string
 *                       format: uuid
 *                     current_template_id:
 *                       type: string
 *                       format: uuid
 *                     template_name:
 *                       type: string
 *                     template_html:
 *                       type: string
 *                     user_email:
 *                       type: string
 *                     user_name:
 *                       type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         description: User signature not found
 */
router.get('/users/:userId', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { userId } = req.params;

    // user_signature_status is the table the sync writes. This route read
    // user_signatures, which nothing writes, so the person panel showed
    // "Pending / Never" after a successful deploy.
    const result = await db.query(
      `SELECT
        us.*,
        st.name as template_name,
        st.html_content as template_html,
        ou.email as user_email,
        ou.first_name || ' ' || ou.last_name as user_name
      FROM user_signature_status us
      LEFT JOIN signature_templates st ON st.id = us.current_template_id
      LEFT JOIN person_directory ou ON ou.id = us.user_id
      WHERE us.user_id = $1 AND us.organization_id = $2`,
      [userId, organizationId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User signature not found',
      });
    }

    return res.json({
      success: true,
      data: result.rows[0],
    });
  } catch (error: any) {
    console.error('Error getting user signature:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to get user signature',
    });
  }
});

export default router;
