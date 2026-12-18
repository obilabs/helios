/**
 * Signature Assignment Routes
 *
 * Routes for managing signature template assignments to users, groups, departments, etc.
 * Uses the signature_assignments table (migration 044).
 *
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`,
 * `{ data, next_cursor }` for the lists (the assignments, every effective
 * signature, the targets of a type and the target types), and
 * `{ error: { code, message, details? } }` with the codes in
 * lib/signature-replies.ts.
 */

import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { signatureAssignmentService } from '../services/signature-assignment.service.js';
import { AssignmentType } from '../types/signatures.js';
import { logger } from '../utils/logger.js';
import { created, listReply, notFound, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { invalid, noOrganization, orgOf, otherOrganization } from '../lib/signature-replies.js';

const router = Router();

/**
 * @openapi
 * tags:
 *   - name: Signature Assignments
 *     description: Signature template assignment management
 */

// =====================================================
// SIGNATURE ASSIGNMENTS CRUD
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/v2/assignments:
 *   get:
 *     summary: List signature assignments
 *     description: Get all signature assignments for the organization.
 *     tags: [Signature Assignments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: template_id
 *         schema:
 *           type: string
 *       - in: query
 *         name: assignment_type
 *         schema:
 *           type: string
 *           enum: [user, group, dynamic_group, department, ou, organization]
 *       - in: query
 *         name: is_active
 *         schema:
 *           type: boolean
 *       - in: query
 *         name: include_details
 *         schema:
 *           type: boolean
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const {
      template_id,
      assignment_type,
      is_active,
      include_details,
    } = req.query;

    const assignments = await signatureAssignmentService.getAssignments(
      organizationId,
      {
        templateId: template_id as string,
        assignmentType: assignment_type as AssignmentType,
        isActive: is_active === undefined ? undefined : is_active === 'true',
        includeDetails: include_details === 'true',
        page: { limit: q.limit + 1, offset: q.offset },
      }
    );

    return listReply(res, assignments, q);
  } catch {
    logger.error('Failed to list signature assignments', orgOf(req));
    return serverError(res, 'Failed to list assignments');
  }
});

/**
 * @openapi
 * /api/v1/signatures/v2/assignments/{id}:
 *   get:
 *     summary: Get assignment by ID
 *     tags: [Signature Assignments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: assignment }`"
 *       403:
 *         description: "Another organization's assignment (`forbidden`)"
 *       404:
 *         description: "Assignment not found (`not_found`)"
 */
router.get('/:id', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    const assignment = await signatureAssignmentService.getAssignment(id);

    if (!assignment) {
      return notFound(res, 'Assignment not found');
    }

    // Verify organization ownership
    if (assignment.organizationId !== req.user?.organizationId) {
      return otherOrganization(res);
    }

    return ok(res, assignment);
  } catch {
    logger.error('Failed to read a signature assignment', orgOf(req));
    return serverError(res, 'Failed to get assignment');
  }
});

/**
 * @openapi
 * /api/v1/signatures/v2/assignments:
 *   post:
 *     summary: Create signature assignment
 *     tags: [Signature Assignments]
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
 *               - assignment_type
 *             properties:
 *               template_id:
 *                 type: string
 *               assignment_type:
 *                 type: string
 *                 enum: [user, group, dynamic_group, department, ou, organization]
 *               target_id:
 *                 type: string
 *               target_value:
 *                 type: string
 *               priority:
 *                 type: integer
 *               is_active:
 *                 type: boolean
 *     responses:
 *       201:
 *         description: "`{ data: assignment }`"
 *       400:
 *         description: "A required field is missing or not allowed (`validation_failed`)"
 */
router.post('/', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const {
      template_id,
      assignment_type,
      target_id,
      target_value,
      priority,
      is_active,
    } = req.body;

    // Validate required fields
    if (!template_id || !assignment_type) {
      return invalid(res, template_id ? 'assignment_type' : 'template_id', 'template_id and assignment_type are required');
    }

    // Validate assignment_type
    const validTypes: AssignmentType[] = ['user', 'group', 'dynamic_group', 'department', 'ou', 'organization'];
    if (!validTypes.includes(assignment_type)) {
      return invalid(res, 'assignment_type', `Invalid assignment_type. Must be one of: ${validTypes.join(', ')}`);
    }

    const assignment = await signatureAssignmentService.createAssignment(
      organizationId,
      {
        templateId: template_id,
        assignmentType: assignment_type,
        targetId: target_id,
        targetValue: target_value,
        priority,
        isActive: is_active,
      },
      userId
    );

    return created(res, assignment);
  } catch {
    logger.error('Failed to create a signature assignment', orgOf(req));
    return serverError(res, 'Failed to create assignment');
  }
});

/**
 * @openapi
 * /api/v1/signatures/v2/assignments/{id}:
 *   put:
 *     summary: Update assignment
 *     tags: [Signature Assignments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               priority:
 *                 type: integer
 *               is_active:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: "`{ data: assignment }`"
 *       404:
 *         description: "Assignment not found (`not_found`)"
 */
router.put('/:id', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { priority, is_active } = req.body;

    // Verify ownership before update
    const existing = await signatureAssignmentService.getAssignment(id);
    if (!existing) {
      return notFound(res, 'Assignment not found');
    }

    if (existing.organizationId !== req.user?.organizationId) {
      return otherOrganization(res);
    }

    const assignment = await signatureAssignmentService.updateAssignment(id, {
      priority,
      isActive: is_active,
    });

    return ok(res, assignment);
  } catch {
    logger.error('Failed to update a signature assignment', orgOf(req));
    return serverError(res, 'Failed to update assignment');
  }
});

/**
 * @openapi
 * /api/v1/signatures/v2/assignments/{id}:
 *   delete:
 *     summary: Delete assignment
 *     tags: [Signature Assignments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: { deleted: true, id } }`"
 *       404:
 *         description: "Assignment not found (`not_found`)"
 */
router.delete('/:id', requirePermission('signatures:delete'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    // Verify ownership before delete
    const existing = await signatureAssignmentService.getAssignment(id);
    if (!existing) {
      return notFound(res, 'Assignment not found');
    }

    if (existing.organizationId !== req.user?.organizationId) {
      return otherOrganization(res);
    }

    const deleted = await signatureAssignmentService.deleteAssignment(id);

    if (!deleted) {
      logger.error('A signature assignment was not deleted', orgOf(req));
      return serverError(res, 'Failed to delete assignment');
    }

    return ok(res, { deleted: true, id });
  } catch {
    logger.error('Failed to delete a signature assignment', orgOf(req));
    return serverError(res, 'Failed to delete assignment');
  }
});

// =====================================================
// EFFECTIVE SIGNATURE RESOLUTION
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/v2/assignments/user/{userId}/effective:
 *   get:
 *     summary: Get effective signature for user
 *     description: Get the resolved signature assignment for a specific user.
 *     tags: [Signature Assignments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: effectiveSignature }`, or `{ data: null }` when no assignment reaches the person"
 */
router.get('/user/:userId/effective', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { userId } = req.params;

    if (!organizationId) {
      return noOrganization(res);
    }

    const effective = await signatureAssignmentService.getEffectiveSignature(userId);

    // No assignment reaches this person: `{ data: null }`.
    if (!effective) {
      return ok(res, null);
    }

    // Verify user is in the same organization
    if (effective.organizationId !== organizationId) {
      return otherOrganization(res);
    }

    return ok(res, effective);
  } catch {
    logger.error('Failed to read an effective signature', orgOf(req));
    return serverError(res, 'Failed to get effective signature');
  }
});

/**
 * @openapi
 * /api/v1/signatures/v2/assignments/effective/all:
 *   get:
 *     summary: Get all effective signatures
 *     description: Get effective signatures for all users in the organization.
 *     tags: [Signature Assignments]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 */
router.get('/effective/all', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const effectiveSignatures = await signatureAssignmentService.getAllEffectiveSignatures(
      organizationId,
      { limit: q.limit + 1, offset: q.offset }
    );

    return listReply(res, effectiveSignatures, q);
  } catch {
    logger.error('Failed to list effective signatures', orgOf(req));
    return serverError(res, 'Failed to get effective signatures');
  }
});

// =====================================================
// ASSIGNMENT PREVIEW
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/v2/assignments/preview:
 *   post:
 *     summary: Preview assignment impact
 *     description: Preview which users would be affected by an assignment.
 *     tags: [Signature Assignments]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - assignment_type
 *             properties:
 *               assignment_type:
 *                 type: string
 *               target_id:
 *                 type: string
 *               target_value:
 *                 type: string
 *     responses:
 *       200:
 *         description: "`{ data: { users, count } }`"
 */
router.post('/preview', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const { assignment_type, target_id, target_value } = req.body;

    if (!assignment_type) {
      return invalid(res, 'assignment_type', 'assignment_type is required');
    }

    const affectedUsers = await signatureAssignmentService.previewAffectedUsers(
      organizationId,
      assignment_type as AssignmentType,
      target_id,
      target_value
    );

    return ok(res, { users: affectedUsers, count: affectedUsers.length });
  } catch {
    logger.error('Failed to preview a signature assignment', orgOf(req));
    return serverError(res, 'Failed to preview assignment');
  }
});

// =====================================================
// AVAILABLE TARGETS
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/v2/assignments/targets/{type}:
 *   get:
 *     summary: Get targets by type
 *     description: Get available assignment targets for a specific type.
 *     tags: [Signature Assignments]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: type
 *         required: true
 *         schema:
 *           type: string
 *           enum: [user, group, dynamic_group, department, ou, organization]
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Unknown type (`validation_failed`), or bad `limit` or `cursor` (`invalid_request`)"
 */
router.get('/targets/:type', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { type } = req.params;

    if (!organizationId) {
      return noOrganization(res);
    }

    const validTypes: AssignmentType[] = ['user', 'group', 'dynamic_group', 'department', 'ou', 'organization'];
    if (!validTypes.includes(type as AssignmentType)) {
      return invalid(res, 'type', `Invalid target type. Must be one of: ${validTypes.join(', ')}`);
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const targets = await signatureAssignmentService.getAvailableTargets(
      organizationId,
      type as AssignmentType
    );

    return pageOf(res, targets, q);
  } catch {
    logger.error('Failed to list signature assignment targets', orgOf(req));
    return serverError(res, 'Failed to get targets');
  }
});

/**
 * @openapi
 * /api/v1/signatures/v2/assignments/targets:
 *   get:
 *     summary: Get all target types
 *     description: Get all available target types with counts.
 *     tags: [Signature Assignments]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 */
router.get('/targets', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }
    const q = readListQuery(req, res);
    if (!q) return;

    // Get counts for each type
    const types: { type: AssignmentType; label: string; description: string }[] = [
      { type: 'user', label: 'Individual Users', description: 'Assign to specific users (highest priority)' },
      { type: 'dynamic_group', label: 'Dynamic Groups', description: 'Assign based on rule-based group membership' },
      { type: 'group', label: 'Static Groups', description: 'Assign to static access groups' },
      { type: 'department', label: 'Departments', description: 'Assign to all users in a department' },
      { type: 'ou', label: 'Organizational Units', description: 'Assign based on Google Workspace OU' },
      { type: 'organization', label: 'Organization Default', description: 'Apply to all users (lowest priority)' },
    ];

    const result = await Promise.all(
      types.map(async (t) => {
        const targets = await signatureAssignmentService.getAvailableTargets(organizationId, t.type);
        return {
          ...t,
          availableTargets: targets.length,
        };
      })
    );

    return pageOf(res, result, q);
  } catch {
    logger.error('Failed to list signature assignment target types', orgOf(req));
    return serverError(res, 'Failed to get target types');
  }
});

export default router;
