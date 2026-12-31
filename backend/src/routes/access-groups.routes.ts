/**
 * Groups (the Groups page). Groups are @obilabs/core `groups`; Helios's own
 * fields are in `helios_group_details` and members' Google roles in
 * `helios_group_member_roles`. Members are added and removed only through
 * lib/group-members.ts.
 *
 * A group from Google Workspace is changed in Google first, and Helios is
 * changed only when Google accepts; its members are recorded as synced. A
 * Microsoft 365 group is listed and changed through /microsoft/groups.
 *
 * Replies are @obilabs/core's shapes (lib/api-reply.ts): a group, a member
 * and a rule are core's items (groups.*, groups.members.*, groups.rules.*);
 * Helios's own fields are on the `/details` routes beside them.
 */
import { requirePermission } from '../middleware/require-permission.js';
import { checkKnownTarget, guardKnownTarget } from '../lib/account-guard.js';
import { permissionRefusalBody, targetRefusal } from '../lib/refusals.js';
import type { ErrorReply } from '@obilabs/core';
import { sessionHolds } from '../utils/roles.js';
import { Router, Request, Response } from 'express';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { db } from '../database/connection.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { googleGroupMember } from '../lib/google-group-member.js';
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
  badRequest,
  conflict,
  created,
  errorBody,
  fail,
  noContent,
  notFound,
  ok,
  pageOf,
  readListQuery,
  listReply,
  serverError,
} from '../lib/api-reply.js';
import {
  GROUP_ITEM_COLUMNS,
  GROUP_MEMBER_COLUMNS,
  groupItem,
  groupMemberItem,
  groupRuleItem,
} from '../lib/core-items.js';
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
  conflict(res, 'This group is managed in Microsoft 365; change it from its Microsoft 365 group page.');
  return true;
}

/** A system group (mail forwarding): its members are Helios's to manage. */
function refuseSystemGroup(res: Response, group: { is_system?: boolean | null }): boolean {
  if (!group.is_system) return false;
  conflict(res, 'This is a system group (mail forwarding). Its members are managed by Helios.');
  return true;
}

/** A change to a group's rules that the caller may not make. */
class RuleChangeRefused extends Error {
  constructor(public readonly status: number, public readonly body: ErrorReply) {
    super(body.error.message);
  }

  /** The refusal, in the shape the target rule and requirePermission send (lib/refusals.ts). */
  send(res: Response): Response {
    return res.status(this.status).json(this.body);
  }
}

/**
 * Who a dynamic group's rules would add and remove if applied now: people
 * the rules match who are not members, and rule-added members they no
 * longer match. Nothing for a group that is not dynamic.
 */
async function pendingRuleChanges(groupId: string): Promise<{ adds: string[]; removes: string[] }> {
  const r = await db.query(
    `WITH g AS (SELECT id, membership_type FROM groups WHERE id = $1),
          want AS (SELECT unnest(CASE WHEN g.membership_type = 'dynamic'
                                      THEN helios_group_rule_people(g.id) ELSE '{}'::uuid[] END) AS id FROM g)
     SELECT ARRAY(SELECT id FROM want
                   WHERE id NOT IN (SELECT person_id FROM group_members WHERE group_id = $1)) AS adds,
            ARRAY(SELECT gm.person_id FROM group_members gm, g
                   WHERE gm.group_id = $1 AND g.membership_type = 'dynamic' AND gm.membership_source = 'dynamic'
                     AND gm.person_id NOT IN (SELECT id FROM want)) AS removes`,
    [groupId]
  );
  return { adds: r.rows[0]?.adds ?? [], removes: r.rows[0]?.removes ?? [] };
}

/**
 * The target rule for a change to who is in a group by its rules: every
 * person the rules would add or remove is checked as if the caller added or
 * removed them by hand, and removing anyone needs groups:delete. Null when
 * the change may go ahead.
 */
async function ruleChangeRefusal(req: Request, groupId: string): Promise<RuleChangeRefused | null> {
  const { adds, removes } = await pendingRuleChanges(groupId);
  if (removes.length > 0 && !sessionHolds(req.user, 'groups:delete')) {
    return new RuleChangeRefused(403, permissionRefusalBody(
      'groups:delete',
      `The rules would remove ${removes.length} member(s); the 'groups:delete' permission is required.`,
    ));
  }
  const actor = req.user?.userId;
  if (!actor) return new RuleChangeRefused(401, errorBody('unauthorized', 'Authentication required.'));
  for (const person of [...adds, ...removes]) {
    const d = await checkKnownTarget(actor, person);
    if (!d.ok) {
      const { status, body } = targetRefusal(d, `The rules would add or remove someone you cannot act on. ${d.error ?? ''}`.trim());
      return new RuleChangeRefused(status, body);
    }
  }
  return null;
}

/**
 * Make a change to a group's rules or membership type, then check what the
 * rules would now do (ruleChangeRefusal); a refused change is rolled back.
 */
async function changeRules<T>(req: Request, groupId: string, change: () => Promise<T>): Promise<T> {
  return db.inTransaction(async () => {
    const result = await change();
    const refused = await ruleChangeRefusal(req, groupId);
    if (refused) throw refused;
    return result;
  });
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
  if (!audit) serverError(res, AUDIT_REFUSAL);
  return audit;
}

/** A group as core's item (groups.get), or null. */
async function readGroupItem(id: string, organizationId: string | undefined) {
  const r = await db.query(
    `SELECT ${GROUP_ITEM_COLUMNS} FROM groups g WHERE g.id = $1 AND g.organization_id = $2`,
    [id, organizationId]
  );
  return r.rows[0] ? groupItem(r.rows[0]) : null;
}

/** A member as core's item (groups.members.*), or null. */
async function readMemberItem(groupId: string, personId: string) {
  const r = await db.query(
    `SELECT ${GROUP_MEMBER_COLUMNS}
       FROM group_members gm JOIN people p ON p.id = gm.person_id
      WHERE gm.group_id = $1 AND gm.person_id = $2`,
    [groupId, personId]
  );
  return r.rows[0] ? groupMemberItem(r.rows[0]) : null;
}

/** A Google Workspace refusal: nothing was changed in Helios. */
function googleRefused(res: Response, message: string): Response {
  return fail(res, 502, 'upstream_refused', message);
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
 * /organization/groups:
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
      badRequest(res, 'Organization ID not found');
      return;
    }

    const q = readListQuery(req, res);
    if (!q) return;

    const result = await db.query(
      `SELECT ${GROUP_ITEM_COLUMNS}
         FROM groups g
        WHERE g.organization_id = $1 AND g.external_source IS DISTINCT FROM 'microsoft_365'
        ORDER BY lower(g.name) ASC, g.id
        LIMIT $2 OFFSET $3`,
      [organizationId, q.limit + 1, q.offset]
    );

    listReply(res, result.rows.map(groupItem), q);
  } catch (error: any) {
    logger.error('Failed to list groups', { error: error.message });
    serverError(res, 'Failed to list groups');
  }
});

/**
 * @openapi
 * /organization/groups/details:
 *   get:
 *     summary: Helios's own fields of each group
 *     description: |
 *       Beside the core list: where each group comes from (group_type), its
 *       link in Google, whether it is public or takes outside members, and when
 *       it was last synced. `{ data: [{ id, group_type, ... }] }`.
 *     tags: [Groups]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: One entry per group
 */
router.get('/details', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await db.query(
      `SELECT g.id, COALESCE(d.group_type, 'helios') AS group_type, d.external_url,
              COALESCE(d.is_public, false) AS is_public,
              COALESCE(d.allow_external_members, false) AS allow_external_members,
              COALESCE(d.metadata, '{}'::jsonb) AS metadata, d.synced_at, g.created_by
         FROM groups g LEFT JOIN helios_group_details d ON d.group_id = g.id
        WHERE g.organization_id = $1 AND g.external_source IS DISTINCT FROM 'microsoft_365'
        ORDER BY lower(g.name) ASC, g.id`,
      [req.user?.organizationId]
    );
    ok(res, result.rows.map((r: any) => ({ ...r, synced_at: r.synced_at ? new Date(r.synced_at).toISOString() : null })));
  } catch (error: any) {
    logger.error('Failed to list group details', { error: error.message });
    serverError(res, 'Failed to list groups');
  }
});

/**
 * @openapi
 * /organization/groups/{id}:
 *   get:
 *     summary: Get a group
 *     description: |
 *       Core's group. Its members are at /{id}/members; Helios's own fields
 *       at /details.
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
 *         description: "{ data: group }"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const group = await findGroup(id, req.user?.organizationId);

    if (!group) {
      notFound(res, 'Group not found');
      return;
    }

    ok(res, await readGroupItem(id, req.user?.organizationId));
  } catch (error: any) {
    logger.error('Failed to get group', { error: error.message });
    serverError(res, 'Failed to get group');
  }
});

/**
 * @openapi
 * /organization/groups/{id}/members:
 *   get:
 *     summary: List a group's members
 *     description: Core's group members, by name, paged with limit and cursor.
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
 *         description: "{ data: [member], next_cursor }"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id/members', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const q = readListQuery(req, res);
    if (!q) return;
    const group = await findGroup(id, req.user?.organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }
    const result = await db.query(
      `SELECT ${GROUP_MEMBER_COLUMNS}
         FROM group_members gm JOIN people p ON p.id = gm.person_id
        WHERE gm.group_id = $1 AND p.deleted_at IS NULL
        ORDER BY lower(COALESCE(person_display_name(p), '')), gm.id
        LIMIT $2 OFFSET $3`,
      [id, q.limit + 1, q.offset]
    );
    listReply(res, result.rows.map(groupMemberItem), q);
  } catch (error: any) {
    logger.error('Failed to list group members', { error: error.message });
    serverError(res, 'Failed to list group members');
  }
});

/**
 * @openapi
 * /organization/groups/{id}/members/details:
 *   get:
 *     summary: Helios's own fields of each member
 *     description: |
 *       Beside the member list: each member's address and, for a Google group,
 *       their role there (owner, manager or member).
 *       `{ data: [{ person_id, email, role }] }`.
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
 *         description: One entry per member
 */
router.get('/:id/members/details', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const group = await findGroup(id, req.user?.organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }
    const result = await db.query(
      `SELECT gm.person_id, pd.email, COALESCE(mr.role, 'member') AS role
         FROM group_members gm
         JOIN person_directory pd ON pd.id = gm.person_id
         LEFT JOIN helios_group_member_roles mr ON mr.group_id = gm.group_id AND mr.person_id = gm.person_id
        WHERE gm.group_id = $1 AND pd.deleted_at IS NULL`,
      [id]
    );
    ok(res, result.rows);
  } catch (error: any) {
    logger.error('Failed to list group member details', { error: error.message });
    serverError(res, 'Failed to list group members');
  }
});

/**
 * @openapi
 * /organization/groups/{id}:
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
      notFound(res, 'Group not found');
      return;
    }
    if (refuseMicrosoftGroup(res, oldGroup)) return;
    if (refuseSystemGroup(res, oldGroup)) return;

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
          googleRefused(res, `Google Workspace rejected the change: ${gw?.error || 'unknown error'}`);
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
    ok(res, await readGroupItem(id, organizationId));
  } catch (error: any) {
    if (isNameTaken(error)) {
      await audit?.done('failure', { errorMessage: 'A group with that name already exists' });
      conflict(res, 'A group with that name already exists');
      return;
    }
    logger.error('Failed to update group', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to update group' });
    serverError(res, 'Failed to update group');
  }
});

/**
 * @openapi
 * /organization/groups/{id}:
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
 *       204:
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
      notFound(res, 'Group not found');
      return;
    }
    if (refuseMicrosoftGroup(res, group)) return;
    if (refuseSystemGroup(res, group)) return;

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
        googleRefused(res, `Google Workspace rejected the delete: ${gw.error}`);
        return;
      }
    }

    // The database writes the group.delete row with the group as it was.
    await deleteGroup({ groupId: id, actorId: requestActor(req), context: requestContext(req) });

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'deleted', {
      groupName: group.name
    });

    logger.info('Group deleted', { groupId: id, groupName: group.name, organizationId });
    noContent(res);
  } catch (error: any) {
    logger.error('Failed to delete group', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to delete group' });
    serverError(res, 'Failed to delete group');
  }
});

/**
 * @openapi
 * /organization/groups:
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
      badRequest(res, 'Validation failed', [{ field: 'name', message: 'Group name is required' }]);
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
    const group = await readGroupItem(groupId, organizationId);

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
    created(res, group);
  } catch (error: any) {
    if (isNameTaken(error)) {
      await audit?.done('failure', { errorMessage: 'A group with that name already exists' });
      conflict(res, 'A group with that name already exists');
      return;
    }
    logger.error('Failed to create group', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to create group' });
    serverError(res, 'Failed to create group');
  }
});

/**
 * POST /api/v1/organization/groups/:id/members  { userId, role? }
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
      badRequest(res, 'Validation failed', [{ field: 'userId', message: 'userId is required' }]);
      return;
    }

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }
    if (refuseMicrosoftGroup(res, group)) return;
    if (refuseSystemGroup(res, group)) return;

    const userResult = await db.query(
      'SELECT id, email, first_name, last_name FROM person_directory WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL',
      [userId, organizationId]
    );
    const person = userResult.rows[0];
    if (!person) {
      notFound(res, 'Person not found');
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
        badRequest(res, 'Validation failed', [{ field: 'userId', message: 'This person has no email address for the Google group' }]);
        return;
      }
      const member = await googleGroupMember(organizationId, person, req.user!.userId, 'add');
      const pushed = member.ok === false ? { success: false, error: member.error } : await googleWorkspaceService.addUserToGroup(
        organizationId, member.name, group.external_id, role.toUpperCase() as 'OWNER' | 'MANAGER' | 'MEMBER');
      if (!pushed.success) {
        const why = pushed.error || 'Google Workspace did not accept the change';
        await audit.done('failure', { errorMessage: why });
        googleRefused(res, `Google Workspace refused the change: ${why}. Nothing was changed.`);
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

    // Core's member; 201 when added, 200 when the person was already a member.
    ok(res, await readMemberItem(id, userId), added ? 201 : 200);
  } catch (error: any) {
    logger.error('Failed to add group member', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to add member' });
    serverError(res, 'Failed to add member');
  }
});

/**
 * DELETE /api/v1/organization/groups/:id/members/:userId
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
      notFound(res, 'Group not found');
      return;
    }
    if (refuseMicrosoftGroup(res, group)) return;
    if (refuseSystemGroup(res, group)) return;

    const memberResult = await db.query(
      `SELECT gm.membership_source, pd.email, pd.first_name, pd.last_name
         FROM group_members gm JOIN person_directory pd ON pd.id = gm.person_id
        WHERE gm.group_id = $1 AND gm.person_id = $2`,
      [id, userId]
    );
    const member = memberResult.rows[0];
    if (!member) {
      notFound(res, 'Group member not found');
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
      const named = await googleGroupMember(organizationId, { id: userId, email: member.email }, req.user!.userId, 'remove');
      const pushed = named.ok === false ? { success: false, error: named.error }
        : await googleWorkspaceService.removeUserFromGroup(organizationId, named.name, group.external_id);
      if (!pushed.success) {
        const why = pushed.error || 'Google Workspace did not accept the change';
        await audit.done('failure', { errorMessage: why });
        googleRefused(res, `Google Workspace refused the change: ${why}. Nothing was changed.`);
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

    noContent(res);
  } catch (error: any) {
    logger.error('Failed to remove group member', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to remove member' });
    serverError(res, 'Failed to remove member');
  }
});

// =====================================================
// RULES (dynamic groups)
// =====================================================

/** A group from Google Workspace or Microsoft 365 takes its members from there, not from rules. */
function refuseRulesOnExternalGroup(res: Response, group: { external_source?: string | null }): boolean {
  if (!group.external_source) return false;
  conflict(res, 'This group takes its members from Google Workspace or Microsoft 365, so it cannot have rules.');
  return true;
}

/**
 * GET /api/v1/organization/groups/:id/rules
 */
router.get('/:id/rules', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const group = await findGroup(id, req.user?.organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }

    const q = readListQuery(req, res);
    if (!q) return;
    // Rules come in their order (sort_order); the group's membership type and
    // rule logic are on the group itself.
    const rules = await dynamicGroupService.getRules(id);
    pageOf(res, rules.map(groupRuleItem), q);
  } catch (error: any) {
    logger.error('Failed to get group rules', { error: error.message });
    serverError(res, 'Failed to get group rules');
  }
});

/**
 * Answer a refused rule change and close its audit request. True when the
 * error was a refusal (already answered).
 */
async function answerRuleRefusal(res: Response, audit: OpenAudit | null, error: unknown): Promise<boolean> {
  if (!(error instanceof RuleChangeRefused)) return false;
  await audit?.done('failure', { errorMessage: error.body.error.message });
  error.send(res);
  return true;
}

/** A group whose rules may not be changed here; answered, true when refused. */
function refuseRuleGroup(res: Response, group: any): boolean {
  return refuseMicrosoftGroup(res, group) || refuseSystemGroup(res, group) || refuseRulesOnExternalGroup(res, group);
}

/**
 * POST /api/v1/organization/groups/:id/rules
 * Add a rule. Refused when, applied, the rules would add or remove someone
 * the caller may not act on (or remove anyone without groups:delete).
 */
router.post('/:id/rules', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  let audit: OpenAudit | null = null;
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { field, operator, value, caseSensitive, includeNested } = req.body;

    if (!field || !operator || value === undefined) {
      badRequest(res, 'Validation failed', [
        { field: 'field', message: 'Field is required' },
        { field: 'operator', message: 'Operator is required' },
        { field: 'value', message: 'Value is required' }
      ]);
      return;
    }

    if (!isRuleField(field) || !isRuleOperator(operator)) {
      badRequest(res, 'Validation failed', [
        { field: 'field', message: 'Unknown rule field or operator' }
      ]);
      return;
    }

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }
    if (refuseRuleGroup(res, group)) return;

    const ruleIn = {
      field: field as DynamicGroupField,
      operator: operator as DynamicGroupOperator,
      value: String(value),
      caseSensitive: caseSensitive === true,
      includeNested: includeNested === true,
    };
    audit = await beginGroupAudit(req, res, {
      action: AuditActions.GROUP_RULE_CREATE,
      targetId: id,
      targetIdentifier: groupLabel(group),
      changesBefore: { requested: ruleIn },
    });
    if (!audit) return;

    const rule = await changeRules(req, id, () => dynamicGroupService.addRule(id, ruleIn, userId));

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'rule_added', {
      groupName: group.name,
      ruleId: rule.id,
      field,
      operator
    });

    await audit.done('success', { changesAfter: { rule } });
    created(res, groupRuleItem(rule));
  } catch (error: any) {
    if (await answerRuleRefusal(res, audit, error)) return;
    logger.error('Failed to add group rule', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to add rule' });
    serverError(res, 'Failed to add rule');
  }
});

/**
 * PUT /api/v1/organization/groups/:id/rules/:ruleId
 * Change a rule; checked like adding one.
 */
router.put('/:id/rules/:ruleId', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  let audit: OpenAudit | null = null;
  try {
    const { id, ruleId } = req.params;
    const { field, operator, value, caseSensitive, includeNested, sortOrder } = req.body;

    if ((field !== undefined && !isRuleField(field)) || (operator !== undefined && !isRuleOperator(operator))) {
      badRequest(res, 'Validation failed', [
        { field: 'field', message: 'Unknown rule field or operator' }
      ]);
      return;
    }

    const group = await findGroup(id, req.user?.organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }
    if (refuseRuleGroup(res, group)) return;

    const before = (await dynamicGroupService.getRules(id)).find((r) => r.id === ruleId);
    if (!before) {
      notFound(res, 'Rule not found');
      return;
    }

    const updates = {
      field,
      operator,
      value: value === undefined ? undefined : String(value),
      caseSensitive: typeof caseSensitive === 'boolean' ? caseSensitive : undefined,
      includeNested: typeof includeNested === 'boolean' ? includeNested : undefined,
      sortOrder
    };
    audit = await beginGroupAudit(req, res, {
      action: AuditActions.GROUP_RULE_UPDATE,
      targetId: id,
      targetIdentifier: groupLabel(group),
      changesBefore: { rule: before, requested: updates },
    });
    if (!audit) return;

    const updatedRule = await changeRules(req, id, () => dynamicGroupService.updateRule(id, ruleId, updates));
    if (!updatedRule) {
      await audit.done('failure', { errorMessage: 'Rule not found' });
      notFound(res, 'Rule not found');
      return;
    }

    await audit.done('success', { changesAfter: { rule: updatedRule } });
    ok(res, groupRuleItem(updatedRule));
  } catch (error: any) {
    if (await answerRuleRefusal(res, audit, error)) return;
    logger.error('Failed to update group rule', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to update rule' });
    serverError(res, 'Failed to update rule');
  }
});

/**
 * DELETE /api/v1/organization/groups/:id/rules/:ruleId
 * Delete a rule; checked like adding one.
 */
router.delete('/:id/rules/:ruleId', requirePermission('groups:delete'), async (req: Request, res: Response): Promise<void> => {
  let audit: OpenAudit | null = null;
  try {
    const { id, ruleId } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }
    if (refuseMicrosoftGroup(res, group) || refuseSystemGroup(res, group)) return;

    const before = (await dynamicGroupService.getRules(id)).find((r) => r.id === ruleId);
    if (!before) {
      notFound(res, 'Rule not found');
      return;
    }

    audit = await beginGroupAudit(req, res, {
      action: AuditActions.GROUP_RULE_DELETE,
      targetId: id,
      targetIdentifier: groupLabel(group),
      changesBefore: { rule: before },
    });
    if (!audit) return;

    const deleted = await changeRules(req, id, () => dynamicGroupService.deleteRule(id, ruleId));
    if (!deleted) {
      await audit.done('failure', { errorMessage: 'Rule not found' });
      notFound(res, 'Rule not found');
      return;
    }

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'rule_deleted', {
      groupName: group.name,
      ruleId
    });

    await audit.done('success');
    noContent(res);
  } catch (error: any) {
    if (await answerRuleRefusal(res, audit, error)) return;
    logger.error('Failed to delete group rule', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to delete rule' });
    serverError(res, 'Failed to delete rule');
  }
});

/**
 * POST /api/v1/organization/groups/:id/evaluate
 * Who the rules match now (a preview: nothing changes).
 */
router.post('/:id/evaluate', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { returnUsers, limit } = req.body;

    const group = await findGroup(id, req.user?.organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }

    const result = await dynamicGroupService.evaluateRules(id, {
      returnUsers: returnUsers ?? true,
      limit: limit ?? 50
    });

    ok(res, result);
  } catch (error: any) {
    logger.error('Failed to evaluate group rules', { error: error.message });
    serverError(res, 'Failed to evaluate rules');
  }
});

/**
 * POST /api/v1/organization/groups/:id/apply-rules
 * Make a dynamic group's members the people its rules match. Refused when
 * that would add or remove someone the caller may not act on, or remove
 * anyone without groups:delete. Each member added or removed is audited by
 * the database.
 */
router.post('/:id/apply-rules', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }
    if (refuseMicrosoftGroup(res, group) || refuseSystemGroup(res, group)) return;

    if (group.membership_type !== 'dynamic') {
      badRequest(res, 'This is not a dynamic group. Change membership type to dynamic first.');
      return;
    }

    // Checked and applied in one transaction, so what is applied is what was
    // checked.
    let result;
    try {
      result = await db.inTransaction(async () => {
        const refused = await ruleChangeRefusal(req, id);
        if (refused) throw refused;
        return dynamicGroupService.applyRules(id, requestActor(req), requestContext(req));
      });
    } catch (error) {
      if (error instanceof RuleChangeRefused) {
        error.send(res);
        return;
      }
      throw error;
    }

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'rules_applied', {
      groupName: group.name,
      added: result.added,
      removed: result.removed,
      unchanged: result.unchanged
    });

    ok(res, result);
  } catch (error: any) {
    logger.error('Failed to apply group rules', { error: error.message });
    serverError(res, 'Failed to apply rules');
  }
});

/**
 * PUT /api/v1/organization/groups/:id/membership-type
 * { membershipType: 'assigned' | 'dynamic', ruleLogic?: 'and' | 'or', refreshIntervalMinutes? }
 * Checked like a rule change. The refresh interval is stored; Helios does
 * not yet re-apply rules on a schedule (apply them with apply-rules).
 */
router.put('/:id/membership-type', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  let audit: OpenAudit | null = null;
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { membershipType, ruleLogic, refreshIntervalMinutes } = req.body;

    if (!membershipType || !['assigned', 'dynamic'].includes(membershipType)) {
      badRequest(res, 'Validation failed', [{ field: 'membershipType', message: 'Must be "assigned" or "dynamic"' }]);
      return;
    }
    if (ruleLogic !== undefined && !['and', 'or'].includes(ruleLogic)) {
      badRequest(res, 'Validation failed', [{ field: 'ruleLogic', message: 'Must be "and" or "or"' }]);
      return;
    }
    if (refreshIntervalMinutes !== undefined && refreshIntervalMinutes !== null
        && !(Number.isInteger(refreshIntervalMinutes) && refreshIntervalMinutes >= 0)) {
      badRequest(res, 'Validation failed', [{ field: 'refreshIntervalMinutes', message: 'Must be a whole number of minutes (0 = only by hand)' }]);
      return;
    }

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }
    if (refuseMicrosoftGroup(res, group) || refuseSystemGroup(res, group)) return;
    if (membershipType === 'dynamic' && refuseRulesOnExternalGroup(res, group)) return;

    const requested = { membershipType, ruleLogic: ruleLogic ?? null, refreshIntervalMinutes: refreshIntervalMinutes ?? null };
    audit = await beginGroupAudit(req, res, {
      action: AuditActions.GROUP_MEMBERSHIP_TYPE,
      targetId: id,
      targetIdentifier: groupLabel(group),
      changesBefore: {
        membershipType: group.membership_type,
        ruleLogic: group.rule_logic,
        refreshIntervalMinutes: group.refresh_interval_minutes,
        requested,
      },
    });
    if (!audit) return;

    await changeRules(req, id, () => dynamicGroupService.setMembershipType(id, membershipType, {
      ruleLogic: ruleLogic as RuleLogic | undefined,
      refreshIntervalMinutes,
    }));

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'membership_type_changed', {
      groupName: group.name,
      from: group.membership_type,
      to: membershipType
    });

    await audit.done('success', { changesAfter: requested });
    ok(res, await readGroupItem(id, organizationId));
  } catch (error: any) {
    if (await answerRuleRefusal(res, audit, error)) return;
    logger.error('Failed to update membership type', { error: error.message });
    await audit?.done('failure', { errorMessage: 'Failed to update membership type' });
    serverError(res, 'Failed to update membership type');
  }
});

// =====================================================
// GOOGLE WORKSPACE
// =====================================================

/**
 * POST /api/v1/organization/groups/:id/sync/google
 * Read the group's members from Google Workspace now. Google's members become
 * the group's synced members; members added in Helios by hand or by a rule stay.
 */
router.post('/:id/sync/google', requirePermission('sync:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId) {
      badRequest(res, 'Organization ID not found');
      return;
    }

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }
    if (!isGoogleGroup(group)) {
      badRequest(res, 'This group is not a Google Workspace group');
      return;
    }

    const result = await googleWorkspaceService.pullGroupMembers(organizationId, id, group.external_id);
    if (!result.success) {
      googleRefused(res, String(result.error ?? 'Google Workspace refused the request'));
      return;
    }

    await activityTracker.trackGroupChange(organizationId, id, userId!, req.user?.email!, 'synced_from_google', {
      groupName: group.name,
      added: result.added,
      removed: result.removed,
    });

    const { success: _success, ...counts } = result as typeof result & { success?: unknown };
    ok(res, {
      ...counts,
      message: `Sync completed: ${result.added} added, ${result.removed} removed`
        + (result.notInHelios > 0 ? `, ${result.notInHelios} member(s) not in Helios` : ''),
    });
  } catch (error: any) {
    logger.error('Failed to sync group from Google Workspace', { error: error.message });
    serverError(res, 'Failed to sync group');
  }
});

/**
 * GET /api/v1/organization/groups/:id/sync/status
 */
router.get('/:id/sync/status', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const group = await findGroup(id, organizationId);
    if (!group) {
      notFound(res, 'Group not found');
      return;
    }

    const memberCountResult = await db.query(
      'SELECT count(*)::int AS count FROM group_members gm JOIN people p ON p.id = gm.person_id WHERE gm.group_id = $1 AND p.deleted_at IS NULL',
      [id]
    );

    let googleMemberCount = null;
    if (isGoogleGroup(group)) {
      const gwResult = await googleWorkspaceService.getGroupMemberEmails(organizationId!, group.external_id);
      if (gwResult.success && gwResult.members) {
        googleMemberCount = gwResult.members.length;
      }
    }

    ok(res, {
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
    serverError(res, 'Failed to get sync status');
  }
});

export default router;
