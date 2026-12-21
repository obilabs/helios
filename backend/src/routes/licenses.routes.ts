import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { fail, notFound, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { PLATFORM_LICENSE_COLUMNS, PlatformLicense } from '../lib/platform-licenses.js';

/**
 * Licences across Google Workspace and Microsoft 365 (`platform_licenses`,
 * lib/platform-licenses.ts), on core's reply shapes (lib/api-reply.ts). The
 * overview (`GET /`) is one object, `{ licenses, summary }`; the users of a
 * Google licence are a list (`{ data, next_cursor }`). Errors from Google and
 * from the database are never logged or sent. Nothing here writes a licence:
 * the table is filled by sync only.
 */

const router = Router();

/** One licence in the overview: a `platform_licenses` row, plus its feature names. */
type LicenseInfo = PlatformLicense & { features: string[] };

const featureNames = (servicePlans: unknown): string[] =>
  Array.isArray(servicePlans) ? servicePlans.map((sp: any) => sp?.servicePlanName).filter((n): n is string => typeof n === 'string') : [];

/** A Google licence read live (until the Google sync stores them). Google does not report seat totals. */
const liveGoogleLicense = (id: string, external_id: string, name: string, seatsAssigned: number | null): LicenseInfo => ({
  id,
  source: 'google_workspace',
  external_id,
  name,
  sku_code: null,
  seat_unit: 'seat',
  seat_count: null,
  seats_assigned: seatsAssigned,
  seats_available: null,
  last_synced_at: null,
  features: [],
});

/**
 * @openapi
 * /organization/licenses:
 *   get:
 *     summary: List all available licenses
 *     description: |
 *       The licences Google Workspace and Microsoft 365 report for the tenant.
 *       Microsoft 365 licences are Helios's copy, written by the sync
 *       (`last_synced_at`); Google Workspace licences are still read from Google
 *       on each request. `seat_count` and `seats_available` are null when the
 *       vendor does not report them.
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

    // Define standard Google Workspace license SKUs with defaults
    // Note: Google doesn't have a direct license API like Microsoft.
    // These are the common Google Workspace editions available for user assignment.
    const googleLicenseSKUs = [
      {
        skuId: 'Google-Apps-For-Business',
        displayName: 'Google Workspace Business Starter',
      },
      {
        skuId: 'Google-Apps-Unlimited',
        displayName: 'Google Workspace Business Standard',
      },
      {
        skuId: 'Google-Apps-For-Business-Plus',
        displayName: 'Google Workspace Business Plus',
      },
      {
        skuId: 'Google-Apps-Enterprise',
        displayName: 'Google Workspace Enterprise Standard',
      },
      {
        skuId: 'Google-Apps-Enterprise-Plus',
        displayName: 'Google Workspace Enterprise Plus',
      },
      // Canonical numeric SKU ids — see config/google-license-skus.ts.
      // (Previously 1010020020=Enterprise Plus was mislabeled "Essentials" and
      // 1010020025=Business Plus was mislabeled "Frontline Starter".)
      {
        skuId: '1010020025',
        displayName: 'Google Workspace Business Plus',
      },
      {
        skuId: '1010020026',
        displayName: 'Google Workspace Enterprise Standard',
      },
      {
        skuId: '1010020020',
        displayName: 'Google Workspace Enterprise Plus',
      }
    ];

    // Check if Google Workspace is enabled and get real license data
    try {
      const gwResult = await db.query(`
        SELECT id FROM gw_credentials
        WHERE organization_id = $1
      `, [organizationId]);

      if (gwResult.rows.length > 0) {
        // Try to get real license inventory from Google Licensing API
        const inventoryResult = await googleWorkspaceService.getLicenseInventory(organizationId);

        if (inventoryResult.success && inventoryResult.licenses && inventoryResult.licenses.length > 0) {
          // Use real data from Licensing API
          for (const lic of inventoryResult.licenses) {
            licenses.push(liveGoogleLicense(
              `gw-${lic.productId}-${lic.skuId}`,
              `${lic.productId}/${lic.skuId}`,
              `${lic.productName} ${lic.skuName}`,
              lic.assignedCount,
            ));
          }
        } else {
          // Fallback to static SKU list if Licensing API fails (scope not delegated)
          logger.debug('Licensing API not available, using static SKU list', { organizationId });
          for (const sku of googleLicenseSKUs) {
            licenses.push(liveGoogleLicense(`gw-${sku.skuId}`, `Google-Apps/${sku.skuId}`, sku.displayName, null));
          }
        }
      }
    } catch {
      logger.debug('No Google Workspace credentials or error checking', { organizationId });
    }

    const count = (source: string) => licenses.filter((l) => l.source === source).length;
    ok(res, {
      licenses,
      summary: {
        total: licenses.length,
        google_workspace: count('google_workspace'),
        microsoft_365: count('microsoft_365'),
      }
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
 *     description: One licence, with its service plans and the vendor's record of it.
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
 *         description: "`{ data: license }`: the PlatformLicense fields plus `features`, `service_plans` and `raw_data`"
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

    // Check if it's a Google license (starts with gw-)
    if (id.startsWith('gw-')) {
      const skuId = id.replace('gw-', '');
      const googleLicenseSKUs: Record<string, string> = {
        'Google-Apps-For-Business': 'Google Workspace Business Starter',
        'Google-Apps-Unlimited': 'Google Workspace Business Standard',
        'Google-Apps-For-Business-Plus': 'Google Workspace Business Plus',
        'Google-Apps-Enterprise': 'Google Workspace Enterprise Standard',
        'Google-Apps-Enterprise-Plus': 'Google Workspace Enterprise Plus',
      };

      const name = googleLicenseSKUs[skuId];
      if (name) {
        return ok(res, { ...liveGoogleLicense(id, `Google-Apps/${skuId}`, name, null), service_plans: [], raw_data: null });
      }
      return notFound(res, 'License not found');
    }

    const result = await db.query(
      `SELECT ${PLATFORM_LICENSE_COLUMNS}, service_plans, raw_data
         FROM platform_licenses
        WHERE id = $1 AND organization_id = $2`,
      [id, organizationId],
    );

    if (result.rows.length === 0) {
      return notFound(res, 'License not found');
    }

    const row = result.rows[0];
    ok(res, { ...row, features: featureNames(row.service_plans) });
  } catch {
    logger.error('Failed to fetch license', { organizationId: req.user?.organizationId });
    serverError(res, 'Failed to fetch license');
  }
});

/**
 * @openapi
 * /organization/licenses/{productId}/{skuId}/users:
 *   get:
 *     summary: Get users assigned to a license
 *     description: Lists all users who have a specific license assigned.
 *     tags: [Licenses]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: productId
 *         required: true
 *         schema:
 *           type: string
 *         description: Product ID (e.g., Google-Apps)
 *       - in: path
 *         name: skuId
 *         required: true
 *         schema:
 *           type: string
 *         description: SKU ID (e.g., Google-Apps-For-Business)
 *     responses:
 *       200:
 *         description: "`{ data: [...users], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/:productId/:skuId/users', requirePermission('platform_licenses:read'), async (req: Request, res: Response) => {
  try {
    const { productId, skuId } = req.params;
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
