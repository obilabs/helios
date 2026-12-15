/**
 * Groups (the Groups page). Groups are @obilabs/core `groups`; Helios's own
 * fields are in `helios_group_details` and members' Google roles in
 * `helios_group_member_roles`. Members are added and removed only through
 * lib/group-members.ts.
 *
 * A group from Google Workspace is changed in Google first, and Helios is
 * changed only when Google accepts; its members are recorded as synced. A
 * Microsoft 365 group is listed and changed through /microsoft/groups.
 */
import { requirePermission } from '../middleware/require-permission.js';
import { guardKnownTarget } from '../lib/account-guard.js';
import { Router, Request, Response } from 'express';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { db } from '../database/connection.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { activityTracker } from '../services/activity-tracker.service.js';
import { dynamicGroupService, DynamicGroupField, DynamicGroupOperator, RuleLogic } from '../services/dynamic-group.service.js';
import { isRuleField, isRuleOperator } from '../lib/group-rule-fields.js';
import {
  addGroupMember,
  deleteGroup,
  removeGroupMember,
  requestActor,
  requestContext,
  type GroupMemberRole,
} from '../lib/group-members.js';
import {
  successResponse,
  createdResponse,
  errorResponse,
  notFoundResponse,
  validationErrorResponse
} from '../utils/response.js';
import { ErrorCode } from '../types/error-codes.js';
import { AuditActions } from '../services/security-audit.service.js';
import { AUDIT_REFUSAL, beginAudit, type AuditedChange, type OpenAudit } from '../lib/audited-change.js';

const router = Router();

/** The columns of a group, list and detail. */
const GROUP_COLUMNS = `
  g.id, g.name, g.description, g.email, g.membership_type, g.rule_logic,
  g.refresh_interval_minutes, g.last_evaluated_at, g.is_system,
  g.external_source, g.external_id, g.created_at, g.updated_at, g.created_by,
  COALESCE(d.group_type, 'helios') AS group_type, d.external_url,
  COALESCE(d.is_public, false) AS is_public,
  COALESCE(d.allow_external_members, false) AS allow_external_members,
  COALESCE(d.metadata, '{}'::jsonb) AS metadata, d.synced_at`;

/** A group as the audit log names it: its name, and its address when it has one. */
function groupLabel(group: { name?: string | null; email?: string | null }): string {
  if (group.name && group.email) return `${group.name} (${group.email})`;
  return group.email || group.name || 'unnamed group';
}

const isGoogleGroup = (g: { external_source?: string | null; external_id?: string | null }) =>
  g.external_source === 'google_workspace' && !!g.external_id;

/** A Microsoft 365 group is changed on its own page; answered here, true when refused. */
function refuseMicrosoftGroup(res: Response, group: { external_source?: string | null }): boolean {
  if (group.external_source !== 'microsoft_365') return false;
  errorResponse(res, ErrorCode.CONFLICT, 'This group is managed in Microsoft 365; change it from its Microsoft 365 group page.');
  return true;
}

/** A unique-name refusal from core (groups_organization_name_key). */
function isNameTaken(error: any): boolean {
  return error?.code === '23505' && /groups_organization_name_key/.test(String(error?.constraint || error?.message || ''));
}

/**
 * Record the request for a change to a group or its members, before anything
 * is changed. When it cannot be recorded the refusal is answered here and null
 * is returned: the caller changes nothing.
 */
async function beginGroupAudit(
  req: Request,
  res: Response,
  change: Omit<AuditedChange, 'targetType'>
): Promise<OpenAudit | null> {
  const audit = await beginAudit(req, { targetType: 'group', ...change });
  if (!audit) errorResponse(res, ErrorCode.INTERNAL_ERROR, AUDIT_REFUSAL);
  return audit;
}

async function findGroup(id: string, organizationId: string | undefined): Promise<any | null> {
  const r = await db.query(
    `SELECT ${GROUP_COLUMNS}
       FROM groups g LEFT JOIN helios_group_details d ON d.group_id = g.id
      WHERE g.id = $1 AND g.organization_id = $2`,
    [id, organizationId]
  );
  return r.rows[0] ?? null;
}

// All routes require authentication
router.use(authenticateToken);

/**
 * @openapi
 * /organization/access-groups:
 *   get:
 *     summary: List groups
 *     description: |
 *       The organization's groups with their member counts: groups made in
 *       Helios and groups from Google Workspace. Microsoft 365 groups are
 *       listed by /microsoft/groups.
 *     tags: [Groups]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: List of groups
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      errorResponse(res, ErrorCode.VALIDATION_ERROR, 'Organization ID not found');
      return;
    }

    const result = await db.query(
      `SELECT ${GROUP_COLUMNS},
              (SELECT count(*)::int FROM group_members gm WHERE gm.group_id = g.id) AS member_count
         FROM groups g LEFT JOIN helios_group_details d ON d.group_id = g.id
        WHERE g.organization_id = $1 AND g.external_source IS DISTINCT FROM 'microsoft_365'
        ORDER BY lower(g.name) ASC`,
      [organizationId]
    );

    successResponse(res, result.rows);
  } catch (error: any) {
    logger.error('Failed to list groups', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to list groups');
  }
});

/**
 * @openapi
 * /organization/access-groups/{id}:
 *   get:
 *     summary: Get a group and its members
 *     description: |
 *       Each member has membership_source (assigned, dynamic or synced) and,
 *       for a Google group, a role (owner, manager or member).
 *     tags: [Groups]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Group details with members
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const group = await findGroup(id, req.user?.organizationId);

    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }

    const membersResult = await db.query(
      `SELECT gm.id, gm.person_id AS user_id, gm.membership_source, gm.created_at AS joined_at,
              COALESCE(mr.role, 'member') AS role,
              pd.email, pd.first_name, pd.last_name
         FROM group_members gm
         JOIN person_directory pd ON pd.id = gm.person_id
         LEFT JOIN helios_group_member_roles mr ON mr.group_id = gm.group_id AND mr.person_id = gm.person_id
        WHERE gm.group_id = $1
        ORDER BY pd.first_name, pd.last_name`,
      [id]
    );

    successResponse(res, { group, members: membersResult.rows });
  } catch (error: any) {
    logger.error('Failed to get group', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get group');
  }
});

/**
 * @openapi
 * /organization/access-groups/{id}:
 *   put:
 *     summary: Update a group
 *     description: Change the name, description or address. A Google group is changed in Google first.
 *     tags: [Groups]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Group updated
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       409:
 *         description: The name is taken, or the group is managed in Microsoft 365
 *       502:
 *         description: Google Workspace refused the change; nothing was changed
 */
router.put('/:id', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  let audit: OpenAudit | null = null;
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { name, description, email } = req.body;

    const oldGroup = await findGroup(id, organizationId);
    if (!oldGroup) {
      notFoundResponse(res, 'Group');
      return;
    }
    if (refuseMicrosoftGroup(res, oldGroup)) return;

    audit = await beginGroupAudit(req, res, {
      action: AuditActions.GROUP_UPDATE,
      targetId: id,
      targetIdentifier: groupLabel(oldGroup),
      changesBefore: {
        name: oldGroup.name,
        description: oldGroup.description,
        email: oldGroup.email,
        requested: { name, description, email },
      },
    });
    if (!audit) return;

    // A Google group changes in Google first; the next sync would otherwise
    // put Google's values back. Every provided field is sent, not a diff
    // against the local row, which can be stale; groups.patch is idempotent.
    if (isGoogleGroup(oldGroup)) {
      const updates: { name?: string; description?: string; email?: string } = {};
      if (name) updates.name = name;
      if (description !== undefined) updates.description = description;
      if (email) updates.email = email;
      if (Object.keys(updates).length > 0) {
        const gw = await googleWorkspaceService.updateGroup(organizationId!, oldGroup.external_id, updates);
        if (!gw?.success) {
          await audit.done('failure', { errorMessage: `Google Workspace rejected the change: ${gw?.error || 'unknown error'}` });
          res.status(502).json({ success: false, error: `Google Workspace rejected the change: ${gw?.error || 'unknown error'}` });
          return;
        }
      }
    }

    await db.query(
      `UPDATE groups SET
        name = COALESCE($1, name),
        description = COALESCE($2, description),
        email = COALESCE($3, email)
      WHERE id = $4 AND organization_id = $5`,
      [name || null, description ?? null, email || null, id, organizationId]
    );
    const updated = await findGroup(id, organizationId);

    const changes: any = {};
    if (name && name !== oldGroup.name) changes.name = { from: oldGroup.name, to: name };
    if (description !== undefined && description !== oldGroup.description) {
      changes.description = { from: oldGroup.description, to: description };
    }
    if (email !== undefined && email !== oldGroup.email) {
      changes.email = { from: oldGroup.email, to: email };
    }

    if (Object.keys(changes).length > 0) {
      await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'updated', {
        groupName: updated?.name,
        changes
      });
    }

    await audit.done('success', { changesAfter: changes });
    logger.info('Group updated', { groupId: id, organizationId, changes });
    successResponse(res, { ...updated, message: 'Group updated successfully' });
  } catch (error: any) {
    if (isNameTaken(error)) {
      await audit?.done('failure', { errorMessage: 'A group with that name already exists' });
      errorResponse(res, ErrorCode.CONFLICT, 'A group with that name already exists');
      return;
    }
    logger.error('Failed to update group', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to update group' });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to update group');
  }
});

/**
 * @openapi
 * /organization/access-groups/{id}:
 *   delete:
 *     summary: Delete a group
 *     description: |
 *       Removes every member (each removal is audited) and the group. A Google
 *       group is deleted in Google first.
 *     tags: [Groups]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Group deleted
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       502:
 *         description: Google Workspace refused the delete; nothing was changed
 */
router.delete('/:id', requirePermission('groups:delete'), async (req: Request, res: Response): Promise<void> => {
  let audit: OpenAudit | null = null;
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }
    if (refuseMicrosoftGroup(res, group)) return;

    audit = await beginGroupAudit(req, res, {
      action: AuditActions.GROUP_DELETE,
      targetId: id,
      targetIdentifier: groupLabel(group),
      changesBefore: { name: group.name, email: group.email, externalSource: group.external_source },
    });
    if (!audit) return;

    // A Google group is deleted in Google as well; a local-only delete came
    // straight back on the next sync.
    if (isGoogleGroup(group)) {
      const gw = await googleWorkspaceService.deleteGroup(organizationId!, group.external_id);
      if (!gw.success) {
        await audit.done('failure', { errorMessage: `Google Workspace rejected the delete: ${gw.error}` });
        res.status(502).json({ success: false, error: `Google Workspace rejected the delete: ${gw.error}` });
        return;
      }
    }

    // The database writes the group.delete row with the group as it was.
    await deleteGroup({ groupId: id, actorId: requestActor(req), context: requestContext(req) });

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'deleted', {
      groupName: group.name
    });

    logger.info('Group deleted', { groupId: id, groupName: group.name, organizationId });
    successResponse(res, { message: 'Group deleted successfully' });
  } catch (error: any) {
    logger.error('Failed to delete group', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to delete group' });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to delete group');
  }
});

/**
 * @openapi
 * /organization/access-groups:
 *   post:
 *     summary: Create a group
 *     description: A group kept in Helios (not in Google Workspace or Microsoft 365).
 *     tags: [Groups]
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
 *               description:
 *                 type: string
 *               email:
 *                 type: string
 *                 format: email
 *     responses:
 *       201:
 *         description: Group created
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       409:
 *         description: A group with that name already exists
 */
router.post('/', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  let audit: OpenAudit | null = null;
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { name, description, email } = req.body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      validationErrorResponse(res, [{ field: 'name', message: 'Group name is required' }]);
      return;
    }

    audit = await beginGroupAudit(req, res, {
      action: AuditActions.GROUP_CREATE,
      targetIdentifier: groupLabel({ name, email }),
      changesBefore: { requested: { name, description: description || null, email: email || null } },
    });
    if (!audit) return;

    const groupId = await db.inTransaction(async () => {
      const inserted = await db.query(
        `INSERT INTO groups (organization_id, name, description, email, created_by)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [organizationId, name.trim(), description || null, email || null, userId ?? null]
      );
      const id = inserted.rows[0].id as string;
      await db.query(
        `INSERT INTO helios_group_details (group_id, group_type) VALUES ($1, 'helios')`,
        [id]
      );
      return id;
    });
    const group = await findGroup(groupId, organizationId);

    await activityTracker.trackGroupChange(organizationId, groupId, userId!, req.user?.email!, 'created', {
      groupName: name,
      description: description || null,
      email: email || null
    });

    await audit.done('success', {
      targetId: groupId,
      changesAfter: { name, description: description || null, email: email || null },
    });

    logger.info('Group created', { groupId, name, organizationId });
    createdResponse(res, { ...group, message: 'Group created successfully' });
  } catch (error: any) {
    if (isNameTaken(error)) {
      await audit?.done('failure', { errorMessage: 'A group with that name already exists' });
      errorResponse(res, ErrorCode.CONFLICT, 'A group with that name already exists');
      return;
    }
    logger.error('Failed to create group', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to create group' });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to create group');
  }
});

/**
 * POST /api/v1/organization/access-groups/:id/members  { userId, role? }
 * Add a person to a group. A Google group is changed in Google first and the
 * member is recorded as synced; Helios is not changed when Google refuses.
 */
router.post('/:id/members', requirePermission('groups:write'), guardKnownTarget((r) => r.body?.userId), async (req: Request, res: Response): Promise<void> => {
  let audit: OpenAudit | null = null;
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const { userId } = req.body;
    const requestedRole = String(req.body?.role || req.body?.memberType || 'member').toLowerCase();
    const role: GroupMemberRole = (['owner', 'manager', 'member'] as const).includes(requestedRole as GroupMemberRole)
      ? requestedRole as GroupMemberRole : 'member';

    if (!userId || typeof userId !== 'string') {
      validationErrorResponse(res, [{ field: 'userId', message: 'userId is required' }]);
      return;
    }

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }
    if (refuseMicrosoftGroup(res, group)) return;

    const userResult = await db.query(
      'SELECT id, email, first_name, last_name FROM person_directory WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL',
      [userId, organizationId]
    );
    const person = userResult.rows[0];
    if (!person) {
      notFoundResponse(res, 'Person');
      return;
    }

    audit = await beginGroupAudit(req, res, {
      action: AuditActions.GROUP_MEMBER_ADD,
      targetId: id,
      targetIdentifier: `${groupLabel(group)}, member ${person.email || userId}`,
      changesBefore: { memberId: userId, memberEmail: person.email, role },
    });
    if (!audit) return;

    const google = isGoogleGroup(group);
    if (google) {
      if (!person.email) {
        await audit.done('failure', { errorMessage: 'The person has no address to add to the Google group' });
        validationErrorResponse(res, [{ field: 'userId', message: 'This person has no email address for the Google group' }]);
        return;
      }
      const pushed = await googleWorkspaceService.addUserToGroup(organizationId, person.email, group.external_id);
      if (!pushed.success) {
        const why = pushed.error || 'Google Workspace did not accept the change';
        await audit.done('failure', { errorMessage: why });
        res.status(502).json({ success: false, error: `Google Workspace refused the change: ${why}. Nothing was changed.` });
        return;
      }
    }

    // The database writes the group_member.add row.
    const added = await addGroupMember({
      groupId: id,
      personId: userId,
      actorId: requestActor(req),
      source: google ? 'synced' : 'assigned',
      role: google ? role : null,
      context: requestContext(req),
    });

    // A person already in the group: no member row changed, so the request
    // is closed here.
    if (!added) await audit.done('success', { changesAfter: { unchanged: 'already a member' } });

    if (added) {
      await activityTracker.trackGroupChange(organizationId, id, req.user?.userId!, req.user?.email!, 'member_added', {
        memberEmail: person.email,
        memberName: `${person.first_name ?? ''} ${person.last_name ?? ''}`.trim(),
        groupName: group.name
      });
    }

    successResponse(res, { message: added ? 'Member added to group' : 'Already a member of the group', added });
  } catch (error: any) {
    logger.error('Failed to add group member', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to add member' });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to add member');
  }
});

/**
 * DELETE /api/v1/organization/access-groups/:id/members/:userId
 * Remove a person from a group: the membership row is deleted and the audit
 * row holds it. A Google group is changed in Google first.
 */
router.delete('/:id/members/:userId', requirePermission('groups:delete'), guardKnownTarget((r) => r.params.userId), async (req: Request, res: Response): Promise<void> => {
  let audit: OpenAudit | null = null;
  try {
    const { id, userId } = req.params;
    const organizationId = req.user?.organizationId;

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }
    if (refuseMicrosoftGroup(res, group)) return;

    const memberResult = await db.query(
      `SELECT gm.membership_source, pd.email, pd.first_name, pd.last_name
         FROM group_members gm JOIN person_directory pd ON pd.id = gm.person_id
        WHERE gm.group_id = $1 AND gm.person_id = $2`,
      [id, userId]
    );
    const member = memberResult.rows[0];
    if (!member) {
      notFoundResponse(res, 'Group member');
      return;
    }

    audit = await beginGroupAudit(req, res, {
      action: AuditActions.GROUP_MEMBER_REMOVE,
      targetId: id,
      targetIdentifier: `${groupLabel(group)}, member ${member.email || userId}`,
      changesBefore: { memberId: userId, memberEmail: member.email, membershipSource: member.membership_source },
    });
    if (!audit) return;

    // A member Google holds is removed in Google first.
    if (isGoogleGroup(group) && member.membership_source === 'synced' && member.email) {
      const pushed = await googleWorkspaceService.removeUserFromGroup(organizationId, member.email, group.external_id);
      if (!pushed.success) {
        const why = pushed.error || 'Google Workspace did not accept the change';
        await audit.done('failure', { errorMessage: why });
        res.status(502).json({ success: false, error: `Google Workspace refused the change: ${why}. Nothing was changed.` });
        return;
      }
    }

    // The database writes the group_member.remove row with the removed row.
    const removed = await removeGroupMember({ groupId: id, personId: userId, actorId: requestActor(req), context: requestContext(req) });
    if (!removed) await audit.done('success', { changesAfter: { unchanged: 'no longer a member' } });

    await activityTracker.trackGroupChange(organizationId!, id, req.user?.userId!, req.user?.email!, 'member_removed', {
      memberEmail: member.email,
      memberName: `${member.first_name ?? ''} ${member.last_name ?? ''}`.trim(),
      groupName: group.name
    });

    successResponse(res, { message: 'Member removed from group' });
  } catch (error: any) {
    logger.error('Failed to remove group member', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to remove member' });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to remove member');
  }
});

// =====================================================
// RULES (dynamic groups)
// =====================================================

/** A group from Google Workspace or Microsoft 365 takes its members from there, not from rules. */
function refuseRulesOnExternalGroup(res: Response, group: { external_source?: string | null }): boolean {
  if (!group.external_source) return false;
  errorResponse(res, ErrorCode.CONFLICT, 'This group takes its members from Google Workspace or Microsoft 365, so it cannot have rules.');
  return true;
}

/**
 * GET /api/v1/organization/access-groups/:id/rules
 */
router.get('/:id/rules', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const group = await findGroup(id, req.user?.organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }

    const rules = await dynamicGroupService.getRules(id);
    successResponse(res, {
      rules,
      groupConfig: {
        membershipType: group.membership_type,
        ruleLogic: group.rule_logic,
        refreshIntervalMinutes: group.refresh_interval_minutes,
      }
    });
  } catch (error: any) {
    logger.error('Failed to get group rules', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get group rules');
  }
});

/**
 * POST /api/v1/organization/access-groups/:id/rules
 */
router.post('/:id/rules', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { field, operator, value, caseSensitive, includeNested } = req.body;

    if (!field || !operator || value === undefined) {
      validationErrorResponse(res, [
        { field: 'field', message: 'Field is required' },
        { field: 'operator', message: 'Operator is required' },
        { field: 'value', message: 'Value is required' }
      ]);
      return;
    }

    if (!isRuleField(field) || !isRuleOperator(operator)) {
      validationErrorResponse(res, [
        { field: 'field', message: 'Unknown rule field or operator' }
      ]);
      return;
    }

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }
    if (refuseRulesOnExternalGroup(res, group)) return;

    const rule = await dynamicGroupService.addRule(
      id,
      {
        field: field as DynamicGroupField,
        operator: operator as DynamicGroupOperator,
        value: String(value),
        caseSensitive: caseSensitive === true,
        includeNested: includeNested === true,
      },
      userId
    );

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'rule_added', {
      groupName: group.name,
      ruleId: rule.id,
      field,
      operator
    });

    createdResponse(res, { ...rule, message: 'Rule added successfully' });
  } catch (error: any) {
    logger.error('Failed to add group rule', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to add rule');
  }
});

/**
 * PUT /api/v1/organization/access-groups/:id/rules/:ruleId
 */
router.put('/:id/rules/:ruleId', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id, ruleId } = req.params;
    const { field, operator, value, caseSensitive, includeNested, sortOrder } = req.body;

    if ((field !== undefined && !isRuleField(field)) || (operator !== undefined && !isRuleOperator(operator))) {
      validationErrorResponse(res, [
        { field: 'field', message: 'Unknown rule field or operator' }
      ]);
      return;
    }

    const group = await findGroup(id, req.user?.organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }

    const updatedRule = await dynamicGroupService.updateRule(id, ruleId, {
      field,
      operator,
      value: value === undefined ? undefined : String(value),
      caseSensitive: typeof caseSensitive === 'boolean' ? caseSensitive : undefined,
      includeNested: typeof includeNested === 'boolean' ? includeNested : undefined,
      sortOrder
    });
    if (!updatedRule) {
      notFoundResponse(res, 'Rule');
      return;
    }

    successResponse(res, { ...updatedRule, message: 'Rule updated successfully' });
  } catch (error: any) {
    logger.error('Failed to update group rule', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to update rule');
  }
});

/**
 * DELETE /api/v1/organization/access-groups/:id/rules/:ruleId
 */
router.delete('/:id/rules/:ruleId', requirePermission('groups:delete'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id, ruleId } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }

    const deleted = await dynamicGroupService.deleteRule(id, ruleId);
    if (!deleted) {
      notFoundResponse(res, 'Rule');
      return;
    }

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'rule_deleted', {
      groupName: group.name,
      ruleId
    });

    successResponse(res, { message: 'Rule deleted successfully' });
  } catch (error: any) {
    logger.error('Failed to delete group rule', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to delete rule');
  }
});

/**
 * POST /api/v1/organization/access-groups/:id/evaluate
 * Who the rules match now (a preview: nothing changes).
 */
router.post('/:id/evaluate', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { returnUsers, limit } = req.body;

    const group = await findGroup(id, req.user?.organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }

    const result = await dynamicGroupService.evaluateRules(id, {
      returnUsers: returnUsers ?? true,
      limit: limit ?? 50
    });

    successResponse(res, result);
  } catch (error: any) {
    logger.error('Failed to evaluate group rules', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to evaluate rules');
  }
});

/**
 * POST /api/v1/organization/access-groups/:id/apply-rules
 * Apply the rules: add the people they match, remove the rule-added members
 * they no longer match. Each change is audited.
 */
router.post('/:id/apply-rules', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }

    if (group.membership_type !== 'dynamic') {
      errorResponse(res, ErrorCode.VALIDATION_ERROR, 'This is not a dynamic group. Change membership type to dynamic first.');
      return;
    }

    const result = await dynamicGroupService.applyRules(id, requestActor(req), requestContext(req));

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'rules_applied', {
      groupName: group.name,
      added: result.added,
      removed: result.removed,
      unchanged: result.unchanged
    });

    successResponse(res, {
      ...result,
      message: `Rules applied: ${result.added} added, ${result.removed} removed, ${result.unchanged} unchanged`
    });
  } catch (error: any) {
    logger.error('Failed to apply group rules', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to apply rules');
  }
});

/**
 * PUT /api/v1/organization/access-groups/:id/membership-type
 * { membershipType: 'assigned' | 'dynamic', ruleLogic?: 'and' | 'or', refreshIntervalMinutes? }
 */
router.put('/:id/membership-type', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { membershipType, ruleLogic, refreshIntervalMinutes } = req.body;

    if (!membershipType || !['assigned', 'dynamic'].includes(membershipType)) {
      validationErrorResponse(res, [{ field: 'membershipType', message: 'Must be "assigned" or "dynamic"' }]);
      return;
    }
    if (ruleLogic !== undefined && !['and', 'or'].includes(ruleLogic)) {
      validationErrorResponse(res, [{ field: 'ruleLogic', message: 'Must be "and" or "or"' }]);
      return;
    }
    if (refreshIntervalMinutes !== undefined && refreshIntervalMinutes !== null
        && !(Number.isInteger(refreshIntervalMinutes) && refreshIntervalMinutes >= 0)) {
      validationErrorResponse(res, [{ field: 'refreshIntervalMinutes', message: 'Must be a whole number of minutes (0 = only by hand)' }]);
      return;
    }

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }
    if (membershipType === 'dynamic' && refuseRulesOnExternalGroup(res, group)) return;

    await dynamicGroupService.setMembershipType(id, membershipType, {
      ruleLogic: ruleLogic as RuleLogic | undefined,
      refreshIntervalMinutes,
    });

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'membership_type_changed', {
      groupName: group.name,
      from: group.membership_type,
      to: membershipType
    });

    successResponse(res, { message: `Group membership type changed to ${membershipType}` });
  } catch (error: any) {
    logger.error('Failed to update membership type', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to update membership type');
  }
});

// =====================================================
// GOOGLE WORKSPACE
// =====================================================

/**
 * POST /api/v1/organization/access-groups/:id/sync/google
 * Read the group's members from Google Workspace now. Google's members become
 * the group's synced members; members added in Helios by hand or by a rule stay.
 */
router.post('/:id/sync/google', requirePermission('sync:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId) {
      errorResponse(res, ErrorCode.VALIDATION_ERROR, 'Organization ID not found');
      return;
    }

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }
    if (!isGoogleGroup(group)) {
      errorResponse(res, ErrorCode.VALIDATION_ERROR, 'This group is not a Google Workspace group');
      return;
    }

    const result = await googleWorkspaceService.pullGroupMembers(organizationId, id, group.external_id);
    if (!result.success) {
      res.status(502).json({ success: false, error: result.error });
      return;
    }

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'synced_from_google', {
      groupName: group.name,
      added: result.added,
      removed: result.removed,
    });

    successResponse(res, {
      ...result,
      message: `Sync completed: ${result.added} added, ${result.removed} removed`
        + (result.notInHelios > 0 ? `, ${result.notInHelios} member(s) not in Helios` : ''),
    });
  } catch (error: any) {
    logger.error('Failed to sync group from Google Workspace', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to sync group');
  }
});

/**
 * GET /api/v1/organization/access-groups/:id/sync/status
 */
router.get('/:id/sync/status', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFoundResponse(res, 'Group');
      return;
    }

    const memberCountResult = await db.query(
      'SELECT count(*)::int AS count FROM group_members WHERE group_id = $1',
      [id]
    );

    let googleMemberCount = null;
    if (isGoogleGroup(group)) {
      const gwResult = await googleWorkspaceService.getGroupMemberEmails(organizationId!, group.external_id);
      if (gwResult.success && gwResult.members) {
        googleMemberCount = gwResult.members.length;
      }
    }

    successResponse(res, {
      groupId: group.id,
      name: group.name,
      externalSource: group.external_source,
      externalId: group.external_id,
      lastSynced: group.synced_at,
      heliosMemberCount: memberCountResult.rows[0].count,
      googleMemberCount,
      syncAvailable: isGoogleGroup(group)
    });
  } catch (error: any) {
    logger.error('Failed to get sync status', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get sync status');
  }
});

export default router;
