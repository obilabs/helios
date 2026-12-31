import { requirePermission } from '../middleware/require-permission.js';
import { guardTarget } from '../lib/account-guard.js';
import { Router, Request, Response } from 'express';

import { requireAuth } from '../middleware/auth.js';
import { db } from '../database/connection.js';
import { updatePerson, PersonWriteError } from '../lib/person-store.js';
import { heliosIdOnly } from '../lib/person-id-param.js';
import { badRequest, fail, isUuid, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { retiredReportsToName, retiredReportsToMessage } from '../lib/reports-to.js';

const router = Router();

/**
 * @openapi
 * /api/v1/organization/org-chart:
 *   get:
 *     summary: Get organization chart
 *     description: |
 *       Get the organization hierarchy as a tree structure with statistics.
 *       Includes orphaned users (those with invalid manager references).
 *     tags: [Organization Chart]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Organization chart data
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     root:
 *                       type: object
 *                       description: Root of the org tree
 *                     orphans:
 *                       type: array
 *                       description: Users with invalid manager references
 *                     stats:
 *                       type: object
 *                       properties:
 *                         person_count:
 *                           type: integer
 *                         max_depth:
 *                           type: integer
 *                           description: Number of levels in the chart (1 for one person)
 *                         avg_span:
 *                           type: number
 *                     is_empty:
 *                       type: boolean
 *                     message:
 *                       type: string
 *                       nullable: true
 *       400:
 *         description: The session has no organization (`no_organization`)
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
/*
 * Who appears on the org chart is defined ONCE, by the org_chart_members view
 * (migration 094): active, not deleted, person_type staff. Contacts (guests among them) are
 * outside the organization and must never be drawn as part of its structure.
 * Read from the view; do not re-state the rule against person_directory. The
 * leftover is_active filters below are redundant with the view and harmless.
 */
/** A person row of the chart queries; `reports_to_id` links a person to their manager. */
interface OrgChartRow {
  user_id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  job_title_name: string | null;
  department: string | null;
  photo_data: string | null;
  reports_to_id: string | null;
  level?: number;
}

/** A node of the chart reply. */
interface OrgChartNode {
  person_id: string;
  name: string;
  email: string;
  job_title_name: string | null;
  department: string | null;
  photo_url: string | null;
  reports_to_id: string | null;
  level: number;
  direct_reports: OrgChartNode[];
  total_reports: number;
}

/** How many levels a chart has, from the deepest 0-based level. */
export function levelCount(totalUsers: unknown, deepestLevel: unknown): number {
  const users = parseInt(String(totalUsers ?? '0')) || 0;
  if (users === 0 || deepestLevel === null || deepestLevel === undefined) return 0;
  return (parseInt(String(deepestLevel)) || 0) + 1;
}

router.get('/org-chart', requireAuth, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return fail(res, 400, 'no_organization', 'Organization not found');
    }

    // First, check if we have any users and if the function exists
    const userCountResult = await db.query(
      'SELECT COUNT(*) as count FROM org_chart_members WHERE organization_id = $1 AND is_active = true',
      [organizationId]
    );
    const userCount = parseInt(userCountResult.rows[0]?.count || '0');

    // If no users or just 1 user (admin), return empty state
    if (userCount <= 1) {
      const singleUserQuery = `
        SELECT id, email, first_name, last_name, job_title_name, department, photo_url AS photo_data
        FROM org_chart_members
        WHERE organization_id = $1 AND is_active = true
        LIMIT 1
      `;
      const singleUserResult = await db.query(singleUserQuery, [organizationId]);
      const user = singleUserResult.rows[0];

      if (!user) {
        return ok(res, {
          root: null,
          orphans: [],
          stats: { person_count: 0, max_depth: 0, avg_span: 0 },
          is_empty: true,
          message: 'No users found. Sync with Google Workspace or add users to see the org chart.'
        });
      }

      // Return single user as root
      return ok(res, {
          root: {
            person_id: user.id,
            name: `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.email,
            email: user.email,
            job_title_name: user.job_title_name || '',
            department: user.department || '',
            photo_url: user.photo_data,
            reports_to_id: null,
            level: 0,
            direct_reports: [],
            total_reports: 0
          },
          orphans: [],
          stats: { person_count: 1, max_depth: 1, avg_span: 0 },
          is_empty: false,
          message: userCount === 1 ? 'Only one user exists. Add more users or sync with Google Workspace to build your org chart.' : null
      });
    }

    // Check if the get_org_hierarchy function exists
    const functionExistsQuery = `
      SELECT EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON p.pronamespace = n.oid
        WHERE n.nspname = 'public' AND p.proname = 'get_org_hierarchy'
      ) as exists
    `;
    const functionResult = await db.query(functionExistsQuery);
    const functionExists = functionResult.rows[0]?.exists;

    let hierarchyResult;

    if (functionExists) {
      // Get the hierarchy using the PostgreSQL function
      const hierarchyQuery = `
        SELECT user_id, email, first_name, last_name, job_title_name, department,
               photo_url AS photo_data, reports_to_id, level, path
        FROM get_org_hierarchy(NULL)
        WHERE user_id IN (
          SELECT id FROM person_directory
          WHERE organization_id = $1
        )
        ORDER BY level, last_name, first_name
      `;
      hierarchyResult = await db.query(hierarchyQuery, [organizationId]);
    } else {
      // Fallback: use simple query without the function
      const fallbackQuery = `
        WITH RECURSIVE org_tree AS (
          SELECT
            id AS user_id,
            email,
            first_name,
            last_name,
            job_title_name,
            department,
            photo_url AS photo_data,
            reports_to_id,
            0 AS level,
            ARRAY[id] AS path
          FROM org_chart_members
          WHERE organization_id = $1
            AND is_active = true
            AND reports_to_id IS NULL

          UNION ALL

          SELECT
            ou.id AS user_id,
            ou.email,
            ou.first_name,
            ou.last_name,
            ou.job_title_name,
            ou.department,
            ou.photo_url AS photo_data,
            ou.reports_to_id,
            ot.level + 1 AS level,
            ot.path || ou.id AS path
          FROM org_chart_members ou
          INNER JOIN org_tree ot ON ou.reports_to_id = ot.user_id
          WHERE ou.organization_id = $1
            AND ou.is_active = true
            AND NOT (ou.id = ANY(ot.path))
        )
        SELECT * FROM org_tree
        ORDER BY level, last_name, first_name
      `;
      hierarchyResult = await db.query(fallbackQuery, [organizationId]);
    }

    // Get orphaned users (those with invalid manager references)
    const orphansQuery = `
      SELECT
        ou.id as user_id,
        ou.email,
        ou.first_name,
        ou.last_name,
        ou.job_title_name,
        ou.department,
        ou.photo_url AS photo_data,
        ou.reports_to_id
      FROM org_chart_members ou
      WHERE ou.organization_id = $1
        AND ou.is_active = true
        AND ou.reports_to_id IS NOT NULL
        AND ou.reports_to_id NOT IN (
          SELECT id FROM org_chart_members
          WHERE organization_id = $1 AND is_active = true
        )
    `;

    const orphansResult = await db.query(orphansQuery, [organizationId]);

    // Get organization statistics
    const statsQuery = `
      WITH hierarchy_stats AS (
        SELECT
          COUNT(DISTINCT user_id) as total_users,
          MAX(level) as max_depth
        FROM get_org_hierarchy(NULL)
        WHERE user_id IN (
          SELECT id FROM person_directory
          WHERE organization_id = $1
        )
      ),
      direct_reports_stats AS (
        SELECT
          AVG(report_count) as avg_span
        FROM (
          SELECT
            reports_to_id,
            COUNT(*) as report_count
          FROM org_chart_members
          WHERE organization_id = $1
            AND is_active = true
            AND reports_to_id IS NOT NULL
          GROUP BY reports_to_id
        ) as reports
      )
      SELECT
        h.total_users,
        h.max_depth,
        COALESCE(d.avg_span, 0) as avg_span
      FROM hierarchy_stats h
      CROSS JOIN direct_reports_stats d
    `;

    const statsResult = await db.query(statsQuery, [organizationId]);
    const stats = statsResult.rows[0] || { total_users: 0, max_depth: 0, avg_span: 0 };

    // Build the tree structure
    const buildTree = (nodes: OrgChartRow[], parentId: string | null = null): OrgChartNode[] => {
      const children = nodes.filter(node => node.reports_to_id === parentId);
      return children.map(child => ({
        person_id: child.user_id,
        name: `${child.first_name || ''} ${child.last_name || ''}`.trim() || child.email,
        email: child.email,
        job_title_name: child.job_title_name,
        department: child.department,
        photo_url: child.photo_data,
        reports_to_id: child.reports_to_id,
        level: child.level || 0,
        direct_reports: buildTree(nodes, child.user_id),
        total_reports: 0 // Will be calculated on frontend if needed
      }));
    };

    // Find root nodes (users with no manager)
    const rootNodes = (hierarchyResult.rows as OrgChartRow[]).filter((node) => !node.reports_to_id);
    const tree: OrgChartNode[] = rootNodes.map((root) => ({
      person_id: root.user_id,
      name: `${root.first_name || ''} ${root.last_name || ''}`.trim() || root.email,
      email: root.email,
      job_title_name: root.job_title_name,
      department: root.department,
      photo_url: root.photo_data,
      reports_to_id: root.reports_to_id,
      level: 0,
      direct_reports: buildTree(hierarchyResult.rows, root.user_id),
      total_reports: 0
    }));

    // Build orphans list
    const orphans: OrgChartNode[] = (orphansResult.rows as OrgChartRow[]).map((orphan) => ({
      person_id: orphan.user_id,
      name: `${orphan.first_name || ''} ${orphan.last_name || ''}`.trim() || orphan.email,
      email: orphan.email,
      job_title_name: orphan.job_title_name,
      department: orphan.department,
      photo_url: orphan.photo_data,
      reports_to_id: orphan.reports_to_id,
      level: -1,
      direct_reports: [] as OrgChartNode[],
      total_reports: 0
    }));

    return ok(res, {
        root: tree.length === 1 ? tree[0] : {
          person_id: 'root',
          name: 'Organization',
          email: '',
          job_title_name: '',
          department: '',
          photo_url: null,
          reports_to_id: null,
          level: -1,
          direct_reports: tree,
          total_reports: stats.total_users
        },
        orphans,
        stats: {
          person_count: parseInt(stats.total_users) || 0,
          // get_org_hierarchy numbers levels from 0, so a chart three people
          // deep has max_depth 2. The page shows this figure as "N levels".
          max_depth: levelCount(stats.total_users, stats.max_depth),
          avg_span: parseFloat(stats.avg_span) || 0
        }
    });
  } catch (error) {
    console.error('Error fetching org chart:', error);
    return serverError(res, 'Failed to fetch organization chart');
  }
});

/**
 * @openapi
 * /api/v1/organization/users/{person_id}/manager:
 *   put:
 *     summary: Update user's manager
 *     description: |
 *       Change a user's reporting manager. Admin or manager role required.
 *       Validates against circular references.
 *     tags: [Organization Chart]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: person_id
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
 *               reports_to_id:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: The person this person now reports to (null to remove the manager)
 *     responses:
 *       200:
 *         description: "Manager updated: `{ data: { id, email, first_name, last_name, reports_to_id } }`"
 *       400:
 *         description: "The person in the path is not named by their Helios id (`invalid_id`), unknown or inactive person (`invalid_person`), a loop (`reports_to_loop`), the person as their own manager (`own_manager`), a retired field name (`invalid_request`), or no organization (`no_organization`)"
 *       404:
 *         description: User not found (`not_found`)
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 */
function reportsToIsSelf(req: Request): boolean {
  return Boolean(req.body?.reports_to_id) && req.body.reports_to_id === req.params.person_id;
}

router.put('/users/:person_id/manager', requirePermission('people:write'), guardTarget('person_id'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;
    // An absent reports_to_id removes the manager, so the retired name is
    // refused rather than ignored (ignoring it would clear the manager).
    const retired = retiredReportsToName(req.body);
    if (retired) return badRequest(res, retiredReportsToMessage(retired));
    const reportsTo: string | null = req.body?.reports_to_id || null;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return fail(res, 400, 'no_organization', 'Organization not found');
    }

    // people:write and the target rule (the route's guards): a reporting line
    // is org-wide structure.

    // Validate that both users belong to the same organization
    const validationQuery = `
      SELECT id FROM org_chart_members
      WHERE organization_id = $1
        AND id = ANY($2::uuid[])
        AND is_active = true
    `;

    const usersToValidate = [userId];
    if (reportsTo) {
      usersToValidate.push(reportsTo);
    }

    const validationResult = await db.query(validationQuery, [
      organizationId,
      usersToValidate
    ]);

    if (validationResult.rows.length !== usersToValidate.length) {
      return fail(res, 400, 'invalid_person', 'Invalid user or manager ID');
    }

    // Update the manager relationship (the person store refuses a loop)
    const updated = await updatePerson(userId, { reports_to_id: reportsTo });
    const updateResult = updated
      ? await db.query(
          `SELECT id, email, first_name, last_name, reports_to_id
             FROM person_directory
            WHERE id = $1 AND organization_id = $2`,
          [userId, organizationId]
        )
      : { rows: [] as any[] };

    if (updateResult.rows.length === 0) {
      return notFound(res, 'User not found');
    }

    return ok(res, updateResult.rows[0]);
  } catch (error: any) {
    console.error('Error updating manager:', error);

    if (error instanceof PersonWriteError && error.code === 'reports_to_loop') {
      return reportsToIsSelf(req)
        ? fail(res, 400, 'own_manager', 'A user cannot be their own manager')
        : fail(res, 400, 'reports_to_loop', 'Cannot set manager: this would create a circular reporting structure');
    }

    // Check for circular reference error from the database
    if (error.message?.includes('Circular manager reference')) {
      return fail(res, 400, 'reports_to_loop', 'Cannot set manager: this would create a circular reporting structure');
    }

    if (error.message?.includes('cannot be their own manager')) {
      return fail(res, 400, 'own_manager', 'A user cannot be their own manager');
    }

    return serverError(res, 'Failed to update manager relationship');
  }
});

/**
 * @openapi
 * /api/v1/organization/users/{person_id}/direct-reports:
 *   get:
 *     summary: Get direct reports
 *     description: The active people who report directly to the specified user; a core list (`limit` 1 to 500, default 100, and `cursor`).
 *     tags: [Organization Chart]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: person_id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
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
 *         description: The `next_cursor` of the previous page
 *     responses:
 *       200:
 *         description: One page of direct reports
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 next_cursor:
 *                   type: string
 *                   nullable: true
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       person_id:
 *                         type: string
 *                       name:
 *                         type: string
 *                       email:
 *                         type: string
 *                       job_title_name:
 *                         type: string
 *                       direct_reports_count:
 *                         type: integer
 *       400:
 *         description: "`limit` or `cursor` not valid (`invalid_request`), the user id is not a UUID (`invalid_id`), or no organization (`no_organization`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/users/:person_id/direct-reports', requireAuth, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return fail(res, 400, 'no_organization', 'Organization not found');
    }

    if (!isUuid(userId)) {
      return fail(res, 400, 'invalid_id', 'Invalid user ID');
    }

    const q = readListQuery(req, res);
    if (!q) return;

    const query = `
      SELECT
        id as user_id,
        email,
        first_name,
        last_name,
        job_title_name,
        department,
        photo_url AS photo_data,
        get_direct_reports_count(id) as direct_reports_count
      FROM org_chart_members
      WHERE organization_id = $1
        AND reports_to_id = $2
        AND is_active = true
      ORDER BY last_name, first_name, id
      LIMIT $3 OFFSET $4
    `;

    const result = await db.query(query, [organizationId, userId, q.limit + 1, q.offset]);

    const directReports = result.rows.map((user: any) => ({
      person_id: user.user_id,
      name: `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.email,
      email: user.email,
      job_title_name: user.job_title_name,
      department: user.department,
      photo_url: user.photo_data,
      direct_reports_count: parseInt(user.direct_reports_count) || 0
    }));

    return listReply(res, directReports, q);
  } catch (error) {
    console.error('Error fetching direct reports:', error);
    return serverError(res, 'Failed to fetch direct reports');
  }
});

export default router;