import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { fail, notFound, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { PLATFORM_LICENSE_COLUMNS, PlatformLicense } from '../lib/platform-licenses.js';
import { googleLicensesSync } from '../lib/google-license-summary.js';
import { fromGraphLicenseRecord, type ServicePlan } from '../lib/microsoft-graph-user.js';

/**
 * Licences across Google Workspace and Microsoft 365 (`platform_licenses`,
 * lib/platform-licenses.ts), on core's reply shapes (lib/api-reply.ts). The
 * overview (`GET /`) is one object, `{ licenses, summary }`; the users of a
 * Google licence are a list (`{ data, next_cursor }`), and the only thing here
 * read live from Google. Errors from Google and from the database are never
 * logged or sent. Nothing here writes a licence: the table is filled by sync only.
 */

const router = Router();

/** One licence in the overview: a `platform_licenses` row, plus its feature names. */
type LicenseInfo = PlatformLicense & { features: string[] };

const featureNames = (servicePlans: ServicePlan[] | null | undefined): string[] =>
  Array.isArray(servicePlans) ? servicePlans.map((plan) => plan?.service_plan_name).filter((n): n is string => typeof n === 'string') : [];

/**
 * @openapi
 * /organization/licenses:
 *   get:
 *     summary: List all available licenses
 *     description: |
 *       The licences Google Workspace and Microsoft 365 report for the tenant.
 *       They are Helios's copy, written by each platform's sync
 *       (`last_synced_at`); this request calls neither vendor. `seat_count` and
 *       `seats_available` are null when the vendor does not report them. A
 *       Google seat total comes from Google's usage report, which is for a past
 *       day (`seat_count_reported_on`).
 *     tags: [Licenses]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: List of available licenses
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     licenses:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/PlatformLicense'
 *                     summary:
 *                       type: object
 *                       properties:
 *                         total:
 *                           type: integer
 *                         google_workspace:
 *                           type: integer
 *                         microsoft_365:
 *                           type: integer
 *                     google_workspace_sync:
 *                       type: object
 *                       nullable: true
 *                       description: How the last licence sync from Google went; null when Google Workspace is not connected
 *                       properties:
 *                         status:
 *                           type: string
 *                           enum: [never, completed, partial, failed]
 *                         last_synced_at:
 *                           type: string
 *                           format: date-time
 *                           nullable: true
 *                         error:
 *                           type: string
 *                           nullable: true
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/', requirePermission('platform_licenses:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return fail(res, 401, 'unauthorized', 'Organization ID not found');
    }

    // What the syncs stored. A database failure is a failed request, never an empty list.
    const stored = await db.query(
      `SELECT ${PLATFORM_LICENSE_COLUMNS}, service_plans
         FROM platform_licenses
        WHERE organization_id = $1
        ORDER BY name, id`,
      [organizationId],
    );
    const licenses: LicenseInfo[] = stored.rows.map(({ service_plans, ...row }: any) => ({ ...row, features: featureNames(service_plans) }));

    const google_workspace_sync = await googleLicensesSync(organizationId);

    const count = (source: string) => licenses.filter((l) => l.source === source).length;
    ok(res, {
      licenses,
      summary: {
        total: licenses.length,
        google_workspace: count('google_workspace'),
        microsoft_365: count('microsoft_365'),
      },
      google_workspace_sync,
    });
  } catch {
    logger.error('Failed to fetch licenses', { organizationId: req.user?.organizationId });
    serverError(res, 'Failed to fetch licenses');
  }
});

/**
 * @openapi
 * /organization/licenses/{id}:
 *   get:
 *     summary: Get license details
 *     description: One licence, with its service plans and what else Microsoft 365 reports about it.
 *     tags: [Licenses]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: License ID
 *     responses:
 *       200:
 *         description: "`{ data: license }`: the PlatformLicense fields plus `features`, `service_plans` (`service_plan_id`, `service_plan_name`, `provisioning_status`, `applies_to`), and `applies_to`, `capability_status`, `seats_suspended` and `seats_in_warning` (null for a Google licence)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/:id', requirePermission('platform_licenses:read'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const result = await db.query(
      `SELECT ${PLATFORM_LICENSE_COLUMNS}, service_plans, raw_data
         FROM platform_licenses
        WHERE id::text = $1 AND organization_id = $2`,
      [id, organizationId],
    );

    if (result.rows.length === 0) {
      return notFound(res, 'License not found');
    }

    // raw_data is the vendor's own object: what else it says is replied under Helios's names.
    const { raw_data: record, ...row } = result.rows[0];
    ok(res, { ...row, features: featureNames(row.service_plans), ...fromGraphLicenseRecord(record) });
  } catch {
    logger.error('Failed to fetch license', { organizationId: req.user?.organizationId });
    serverError(res, 'Failed to fetch license');
  }
});

/**
 * @openapi
 * /organization/licenses/{product_id}/{sku_id}/users:
 *   get:
 *     summary: Get users assigned to a license
 *     description: |
 *       Everyone who holds one Google Workspace licence, read live from Google:
 *       Helios stores the count of assignments, not who holds each.
 *     tags: [Licenses]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: product_id
 *         required: true
 *         schema:
 *           type: string
 *         description: Product ID, the part of a Google licence's `external_id` before the slash
 *       - in: path
 *         name: sku_id
 *         required: true
 *         schema:
 *           type: string
 *         description: SKU ID, the part of a Google licence's `external_id` after the slash
 *     responses:
 *       200:
 *         description: "`{ data: [{ email }], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/:product_id/:sku_id/users', requirePermission('platform_licenses:read'), async (req: Request, res: Response) => {
  try {
    const { product_id: productId, sku_id: skuId } = req.params;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return fail(res, 401, 'unauthorized', 'Organization ID not found');
    }

    const q = readListQuery(req, res);
    if (!q) return;

    // Get users from Google Licensing API (every assignment; paged here)
    const result = await googleWorkspaceService.getLicenseUsers(organizationId, productId, skuId);

    if (!result.success) {
      return serverError(res, 'Failed to fetch license users');
    }

    pageOf(res, result.users || [], q);
  } catch {
    logger.error('Failed to fetch license users', { organizationId: req.user?.organizationId });
    serverError(res, 'Failed to fetch license users');
  }
});

export default router;
