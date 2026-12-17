import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { fail, notFound, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';

/**
 * Licences across Google Workspace and Microsoft 365, on core's reply shapes
 * (lib/api-reply.ts). The overview (`GET /`) is one object, `{ licenses,
 * summary }`, built from two sources per call; the users of a Google licence
 * are a list (`{ data, next_cursor }`). Errors from Google and from the
 * database are never logged or sent.
 */

const router = Router();

interface LicenseInfo {
  id: string;
  provider: 'google' | 'microsoft';
  skuId: string;
  displayName: string;
  description?: string;
  totalUnits: number;
  consumedUnits: number;
  availableUnits: number;
  features?: string[];
}

/**
 * @openapi
 * /organization/licenses:
 *   get:
 *     summary: List all available licenses
 *     description: |
 *       Returns a unified view of all available licenses across connected providers
 *       (Google Workspace and Microsoft 365). Includes usage information.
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
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                           provider:
 *                             type: string
 *                             enum: [google, microsoft]
 *                           skuId:
 *                             type: string
 *                           displayName:
 *                             type: string
 *                           totalUnits:
 *                             type: integer
 *                           consumedUnits:
 *                             type: integer
 *                           availableUnits:
 *                             type: integer
 *                     summary:
 *                       type: object
 *                       properties:
 *                         totalLicenses:
 *                           type: integer
 *                         googleLicenses:
 *                           type: integer
 *                         microsoftLicenses:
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

    const licenses: LicenseInfo[] = [];

    // Fetch Microsoft licenses if available
    try {
      const msResult = await db.query(`
        SELECT
          id,
          sku_id as "skuId",
          sku_part_number as "skuPartNumber",
          display_name as "displayName",
          total_units as "totalUnits",
          consumed_units as "consumedUnits",
          available_units as "availableUnits",
          service_plans as "servicePlans"
        FROM ms_licenses
        WHERE organization_id = $1
        ORDER BY display_name
      `, [organizationId]);

      for (const row of msResult.rows) {
        licenses.push({
          id: row.id,
          provider: 'microsoft',
          skuId: row.skuId,
          displayName: row.displayName || row.skuPartNumber || row.skuId,
          totalUnits: row.totalUnits || 0,
          consumedUnits: row.consumedUnits || 0,
          availableUnits: row.availableUnits || 0,
          features: row.servicePlans ?
            (Array.isArray(row.servicePlans) ?
              row.servicePlans.map((sp: any) => sp.servicePlanName) :
              []) :
            []
        });
      }
    } catch {
      logger.debug('No Microsoft licenses table or error fetching', { organizationId });
    }

    // Define standard Google Workspace license SKUs with defaults
    // Note: Google doesn't have a direct license API like Microsoft.
    // These are the common Google Workspace editions available for user assignment.
    const googleLicenseSKUs = [
      {
        skuId: 'Google-Apps-For-Business',
        displayName: 'Google Workspace Business Starter',
        description: 'Basic productivity and collaboration tools'
      },
      {
        skuId: 'Google-Apps-Unlimited',
        displayName: 'Google Workspace Business Standard',
        description: 'Enhanced productivity with more storage'
      },
      {
        skuId: 'Google-Apps-For-Business-Plus',
        displayName: 'Google Workspace Business Plus',
        description: 'Advanced security and management features'
      },
      {
        skuId: 'Google-Apps-Enterprise',
        displayName: 'Google Workspace Enterprise Standard',
        description: 'Enterprise-grade security and compliance'
      },
      {
        skuId: 'Google-Apps-Enterprise-Plus',
        displayName: 'Google Workspace Enterprise Plus',
        description: 'Advanced enterprise features with eDiscovery'
      },
      // Canonical numeric SKU ids — see config/google-license-skus.ts.
      // (Previously 1010020020=Enterprise Plus was mislabeled "Essentials" and
      // 1010020025=Business Plus was mislabeled "Frontline Starter".)
      {
        skuId: '1010020025',
        displayName: 'Google Workspace Business Plus',
        description: 'Advanced security and management for businesses'
      },
      {
        skuId: '1010020026',
        displayName: 'Google Workspace Enterprise Standard',
        description: 'Enterprise-grade security and compliance'
      },
      {
        skuId: '1010020020',
        displayName: 'Google Workspace Enterprise Plus',
        description: 'Advanced enterprise features with eDiscovery'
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
            licenses.push({
              id: `gw-${lic.productId}-${lic.skuId}`,
              provider: 'google',
              skuId: lic.skuId,
              displayName: `${lic.productName} ${lic.skuName}`,
              description: `${lic.productName} - ${lic.skuName}`,
              totalUnits: -1, // Google doesn't expose total seats via API
              consumedUnits: lic.assignedCount,
              availableUnits: -1,
              features: []
            });
          }
        } else {
          // Fallback to static SKU list if Licensing API fails (scope not delegated)
          logger.debug('Licensing API not available, using static SKU list', { organizationId });
          for (const sku of googleLicenseSKUs) {
            licenses.push({
              id: `gw-${sku.skuId}`,
              provider: 'google',
              skuId: sku.skuId,
              displayName: sku.displayName,
              description: sku.description,
              totalUnits: -1,
              consumedUnits: -1,
              availableUnits: -1,
              features: []
            });
          }
        }
      }
    } catch {
      logger.debug('No Google Workspace credentials or error checking', { organizationId });
    }

    // Calculate summary
    const googleLicenses = licenses.filter(l => l.provider === 'google');
    const microsoftLicenses = licenses.filter(l => l.provider === 'microsoft');

    ok(res, {
      licenses,
      summary: {
        totalLicenses: licenses.length,
        googleLicenses: googleLicenses.length,
        microsoftLicenses: microsoftLicenses.length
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
 *     description: Get detailed information about a specific license.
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
 *         description: "`{ data: license }`"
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
      const googleLicenseSKUs: Record<string, { displayName: string; description: string }> = {
        'Google-Apps-For-Business': {
          displayName: 'Google Workspace Business Starter',
          description: 'Basic productivity and collaboration tools'
        },
        'Google-Apps-Unlimited': {
          displayName: 'Google Workspace Business Standard',
          description: 'Enhanced productivity with more storage'
        },
        'Google-Apps-For-Business-Plus': {
          displayName: 'Google Workspace Business Plus',
          description: 'Advanced security and management features'
        },
        'Google-Apps-Enterprise': {
          displayName: 'Google Workspace Enterprise Standard',
          description: 'Enterprise-grade security and compliance'
        },
        'Google-Apps-Enterprise-Plus': {
          displayName: 'Google Workspace Enterprise Plus',
          description: 'Advanced enterprise features with eDiscovery'
        }
      };

      const licenseInfo = googleLicenseSKUs[skuId];
      if (licenseInfo) {
        return ok(res, {
          id,
          provider: 'google',
          skuId,
          displayName: licenseInfo.displayName,
          description: licenseInfo.description,
          totalUnits: -1,
          consumedUnits: -1,
          availableUnits: -1
        });
      }
      return notFound(res, 'License not found');
    }

    // Otherwise, it's a Microsoft license
    const result = await db.query(`
      SELECT
        id,
        sku_id as "skuId",
        sku_part_number as "skuPartNumber",
        display_name as "displayName",
        total_units as "totalUnits",
        consumed_units as "consumedUnits",
        available_units as "availableUnits",
        service_plans as "servicePlans",
        raw_data as "rawData"
      FROM ms_licenses
      WHERE id = $1 AND organization_id = $2
    `, [id, organizationId]);

    if (result.rows.length === 0) {
      return notFound(res, 'License not found');
    }

    const row = result.rows[0];
    ok(res, {
      id: row.id,
      provider: 'microsoft',
      skuId: row.skuId,
      displayName: row.displayName || row.skuPartNumber || row.skuId,
      totalUnits: row.totalUnits || 0,
      consumedUnits: row.consumedUnits || 0,
      availableUnits: row.availableUnits || 0,
      servicePlans: row.servicePlans,
      rawData: row.rawData
    });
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
