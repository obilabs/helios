import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';

const router = Router();

/*
 * A Helios location is a core `locations` row of type 'site' (core keeps
 * addresses on sites only). The Helios kind (headquarters, office, ...), the
 * description, city, state/province, country and coordinates live in
 * helios_location_details. The API answers `type` = the Helios kind.
 */
const LOCATION_FIELDS = `
        l.id,
        l.name,
        l.code,
        COALESCE(d.location_kind, 'office') as type,
        d.description,
        l.parent_id as "parentId",
        l.address_line1 as "addressLine1",
        l.address_line2 as "addressLine2",
        d.city,
        d.state_province as "stateProvince",
        l.postal_code as "postalCode",
        d.country,
        l.timezone,
        d.latitude,
        d.longitude,
        l.is_active as "isActive"`;

/** People (not deleted) at a location. */
const USER_COUNT = `(SELECT COUNT(*) FROM people p WHERE p.location_id = l.id AND p.deleted_at IS NULL)`;

/** Columns of helios_location_details, by request field. */
const DETAIL_FIELDS: Array<[string, string]> = [
  ['type', 'location_kind'],
  ['description', 'description'],
  ['city', 'city'],
  ['stateProvince', 'state_province'],
  ['country', 'country'],
  ['latitude', 'latitude'],
  ['longitude', 'longitude'],
];

/** Postgres refused the parent (core: a site cannot sit under a site; same organization). */
function isParentRefusal(error: any): boolean {
  return error?.code === '23514' && /parent|cannot sit under/.test(String(error?.message ?? ''));
}

/**
 * @openapi
 * /api/v1/organization/locations:
 *   get:
 *     summary: List locations
 *     description: Get all locations for the organization.
 *     tags: [Locations]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: List of locations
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
 *                       id:
 *                         type: string
 *                         format: uuid
 *                       name:
 *                         type: string
 *                       code:
 *                         type: string
 *                       type:
 *                         type: string
 *                         enum: [headquarters, office, remote, region, warehouse, datacenter]
 *                       city:
 *                         type: string
 *                       country:
 *                         type: string
 *                       userCount:
 *                         type: integer
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('locations:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return res.status(401).json({
        success: false,
        error: 'Organization ID not found'
      });
    }

    const result = await db.query(`
      SELECT
${LOCATION_FIELDS},
        l.created_at as "createdAt",
        l.updated_at as "updatedAt",
        parent.name as "parentName",
        ${USER_COUNT} as "userCount"
      FROM locations l
      LEFT JOIN helios_location_details d ON d.location_id = l.id
      LEFT JOIN locations parent ON l.parent_id = parent.id
      WHERE l.organization_id = $1
      ORDER BY d.location_kind = 'region' DESC, l.name
    `, [organizationId]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error: any) {
    logger.error('Failed to fetch locations', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to fetch locations'
    });
  }
});

/**
 * @openapi
 * /api/v1/organization/locations/tree:
 *   get:
 *     summary: Get location tree
 *     description: Get locations as a hierarchical tree structure.
 *     tags: [Locations]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Location tree
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   description: Root locations with children
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/tree', requirePermission('locations:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return res.status(401).json({
        success: false,
        error: 'Organization ID not found'
      });
    }

    const result = await db.query(`
      WITH RECURSIVE location_tree AS (
        -- Base case: root locations (no parent)
        SELECT
          l.id,
          l.name,
          l.code,
          COALESCE(d.location_kind, 'office') as type,
          d.description,
          l.parent_id,
          l.is_active,
          0 as depth,
          ARRAY[l.id] as path
        FROM locations l
        LEFT JOIN helios_location_details d ON d.location_id = l.id
        WHERE l.organization_id = $1 AND l.parent_id IS NULL

        UNION ALL

        -- Recursive case: children
        SELECT
          l.id,
          l.name,
          l.code,
          COALESCE(d.location_kind, 'office') as type,
          d.description,
          l.parent_id,
          l.is_active,
          lt.depth + 1,
          lt.path || l.id
        FROM locations l
        LEFT JOIN helios_location_details d ON d.location_id = l.id
        JOIN location_tree lt ON l.parent_id = lt.id
        WHERE l.organization_id = $1
      )
      SELECT
        lt.*,
        (SELECT COUNT(*) FROM people p WHERE p.location_id = lt.id AND p.deleted_at IS NULL) as "userCount"
      FROM location_tree lt
      ORDER BY path
    `, [organizationId]);

    // Build the tree structure
    const locations = result.rows;
    const locationMap = new Map();
    const roots: any[] = [];

    // First pass: create all nodes
    locations.forEach((loc: any) => {
      locationMap.set(loc.id, {
        id: loc.id,
        name: loc.name,
        code: loc.code,
        type: loc.type,
        description: loc.description,
        parentId: loc.parent_id,
        isActive: loc.is_active,
        userCount: parseInt(loc.userCount) || 0,
        depth: loc.depth,
        children: []
      });
    });

    // Second pass: build hierarchy
    locations.forEach((loc: any) => {
      const node = locationMap.get(loc.id);
      if (loc.parent_id) {
        const parent = locationMap.get(loc.parent_id);
        if (parent) {
          parent.children.push(node);
        }
      } else {
        roots.push(node);
      }
    });

    res.json({
      success: true,
      data: roots
    });
  } catch (error: any) {
    logger.error('Failed to fetch location tree', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to fetch location tree'
    });
  }
});

/**
 * GET /api/v1/locations/:id
 * Get a specific location
 */
router.get('/:id', requirePermission('locations:read'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const result = await db.query(`
      SELECT
${LOCATION_FIELDS},
        l.created_at as "createdAt",
        l.updated_at as "updatedAt",
        parent.name as "parentName",
        ${USER_COUNT} as "userCount"
      FROM locations l
      LEFT JOIN helios_location_details d ON d.location_id = l.id
      LEFT JOIN locations parent ON l.parent_id = parent.id
      WHERE l.id = $1 AND l.organization_id = $2
    `, [id, organizationId]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Location not found'
      });
    }

    res.json({
      success: true,
      data: result.rows[0]
    });
  } catch (error: any) {
    logger.error('Failed to fetch location', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to fetch location'
    });
  }
});

/**
 * @openapi
 * /api/v1/organization/locations:
 *   post:
 *     summary: Create location
 *     description: Create a new location.
 *     tags: [Locations]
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
 *               code:
 *                 type: string
 *               type:
 *                 type: string
 *                 enum: [headquarters, office, remote, region, warehouse, datacenter]
 *               description:
 *                 type: string
 *               parentId:
 *                 type: string
 *                 format: uuid
 *               addressLine1:
 *                 type: string
 *               city:
 *                 type: string
 *               country:
 *                 type: string
 *               timezone:
 *                 type: string
 *     responses:
 *       201:
 *         description: Location created
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       409:
 *         description: Location name already exists
 */
router.post('/', requirePermission('locations:write'), [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('code').optional().trim(),
    body('type').optional().isIn(['headquarters', 'office', 'remote', 'region', 'warehouse', 'datacenter']),
    body('description').optional().trim(),
    body('parentId').optional().isUUID(),
    body('addressLine1').optional().trim(),
    body('addressLine2').optional().trim(),
    body('city').optional().trim(),
    body('stateProvince').optional().trim(),
    body('postalCode').optional().trim(),
    body('country').optional().trim(),
    body('timezone').optional().trim(),
    body('latitude').optional().isDecimal(),
    body('longitude').optional().isDecimal(),
  ], async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: 'Validation failed',
        details: errors.array()
      });
    }

    try {
      const organizationId = req.user?.organizationId;
      const userId = req.user?.userId;
      const {
        name,
        code,
        type,
        description,
        parentId,
        addressLine1,
        addressLine2,
        city,
        stateProvince,
        postalCode,
        country,
        timezone,
        latitude,
        longitude
      } = req.body;

      // Check if location name already exists at the same level
      const existing = await db.query(
        `SELECT id FROM locations
         WHERE organization_id = $1
         AND LOWER(name) = LOWER($2)
         AND (parent_id IS NOT DISTINCT FROM $3)`,
        [organizationId, name, parentId || null]
      );

      if (existing.rows.length > 0) {
        return res.status(409).json({
          success: false,
          error: 'Location with this name already exists at this level'
        });
      }

      const created = await db.inTransaction(async () => {
        const inserted = await db.query(`
          INSERT INTO locations (
            organization_id, name, code, type, parent_id,
            address_line1, address_line2, postal_code, timezone, created_by
          )
          VALUES ($1, $2, $3, 'site', $4, $5, $6, $7, $8, $9)
          RETURNING id
        `, [
          organizationId,
          name,
          code || null,
          parentId || null,
          addressLine1 || null,
          addressLine2 || null,
          postalCode || null,
          timezone || null,
          userId
        ]);
        const locationId = inserted.rows[0].id;
        await db.query(`
          INSERT INTO helios_location_details (
            location_id, location_kind, description, city, state_province, country, latitude, longitude
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [
          locationId,
          type || 'office',
          description || null,
          city || null,
          stateProvince || null,
          country || null,
          latitude || null,
          longitude || null
        ]);
        return db.query(`
          SELECT
${LOCATION_FIELDS},
            l.created_at as "createdAt"
          FROM locations l
          LEFT JOIN helios_location_details d ON d.location_id = l.id
          WHERE l.id = $1
        `, [locationId]);
      });
      const result = created;

      logger.info('Location created', {
        locationId: result.rows[0].id,
        name,
        createdBy: userId
      });

      res.status(201).json({
        success: true,
        message: 'Location created successfully',
        data: result.rows[0]
      });
    } catch (error: any) {
      if (isParentRefusal(error)) {
        return res.status(400).json({
          success: false,
          error: 'That parent cannot hold this location (a site cannot sit under another site)'
        });
      }
      logger.error('Failed to create location', { error: error.message });
      res.status(500).json({
        success: false,
        error: 'Failed to create location'
      });
    }
  }
);

/**
 * PUT /api/v1/locations/:id
 * Update a location
 */
router.put('/:id', requirePermission('locations:write'), [
    body('name').optional().trim().notEmpty(),
    body('code').optional().trim(),
    body('type').optional().isIn(['headquarters', 'office', 'remote', 'region', 'warehouse', 'datacenter']),
    body('description').optional().trim(),
    body('parentId').optional().isUUID(),
    body('addressLine1').optional().trim(),
    body('addressLine2').optional().trim(),
    body('city').optional().trim(),
    body('stateProvince').optional().trim(),
    body('postalCode').optional().trim(),
    body('country').optional().trim(),
    body('timezone').optional().trim(),
    body('latitude').optional().isDecimal(),
    body('longitude').optional().isDecimal(),
    body('isActive').optional().isBoolean(),
  ], async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: 'Validation failed',
        details: errors.array()
      });
    }

    try {
      const { id } = req.params;
      const organizationId = req.user?.organizationId;
      const {
        name,
        code,
        type,
        description,
        parentId,
        addressLine1,
        addressLine2,
        city,
        stateProvince,
        postalCode,
        country,
        timezone,
        latitude,
        longitude,
        isActive
      } = req.body;

      // Check if location exists
      const existing = await db.query(
        'SELECT id FROM locations WHERE id = $1 AND organization_id = $2',
        [id, organizationId]
      );

      if (existing.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Location not found'
        });
      }

      // Prevent circular reference
      if (parentId === id) {
        return res.status(400).json({
          success: false,
          error: 'Location cannot be its own parent'
        });
      }

      const result = await db.inTransaction(async () => {
        await db.query(`
          UPDATE locations SET
            name = COALESCE($1, name),
            code = COALESCE($2, code),
            parent_id = COALESCE($3, parent_id),
            address_line1 = COALESCE($4, address_line1),
            address_line2 = COALESCE($5, address_line2),
            postal_code = COALESCE($6, postal_code),
            timezone = COALESCE($7, timezone),
            is_active = COALESCE($8, is_active),
            updated_at = NOW()
          WHERE id = $9 AND organization_id = $10
        `, [
          name,
          code,
          parentId,
          addressLine1,
          addressLine2,
          postalCode,
          timezone,
          isActive,
          id,
          organizationId
        ]);

        const detailValues = DETAIL_FIELDS.map(([field]) => req.body[field] ?? null);
        await db.query(`
          INSERT INTO helios_location_details (
            location_id, location_kind, description, city, state_province, country, latitude, longitude
          )
          VALUES ($1, COALESCE($2, 'office'), $3, $4, $5, $6, $7, $8)
          ON CONFLICT (location_id) DO UPDATE SET
            location_kind = COALESCE($2, helios_location_details.location_kind),
            description = COALESCE($3, helios_location_details.description),
            city = COALESCE($4, helios_location_details.city),
            state_province = COALESCE($5, helios_location_details.state_province),
            country = COALESCE($6, helios_location_details.country),
            latitude = COALESCE($7, helios_location_details.latitude),
            longitude = COALESCE($8, helios_location_details.longitude)
        `, [id, ...detailValues]);

        return db.query(`
          SELECT
${LOCATION_FIELDS},
            l.updated_at as "updatedAt"
          FROM locations l
          LEFT JOIN helios_location_details d ON d.location_id = l.id
          WHERE l.id = $1
        `, [id]);
      });

      logger.info('Location updated', {
        locationId: id,
        updatedBy: req.user?.userId
      });

      res.json({
        success: true,
        message: 'Location updated successfully',
        data: result.rows[0]
      });
    } catch (error: any) {
      if (isParentRefusal(error)) {
        return res.status(400).json({
          success: false,
          error: 'That parent cannot hold this location (a site cannot sit under another site)'
        });
      }
      logger.error('Failed to update location', { error: error.message });
      res.status(500).json({
        success: false,
        error: 'Failed to update location'
      });
    }
  }
);

/**
 * DELETE /api/v1/locations/:id
 * Delete a location (only if no users assigned)
 */
router.delete('/:id', requirePermission('locations:delete'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    // Check if location exists
    const locResult = await db.query(
      'SELECT id, name FROM locations WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    if (locResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Location not found'
      });
    }

    // Check if any people are assigned (deleted people included: they keep it)
    const userCount = await db.query(
      'SELECT COUNT(*) as count FROM people WHERE location_id = $1',
      [id]
    );

    if (parseInt(userCount.rows[0].count) > 0) {
      return res.status(400).json({
        success: false,
        error: 'Cannot delete location with assigned users. Please reassign users first.'
      });
    }

    // Check if any child locations exist
    const childCount = await db.query(
      'SELECT COUNT(*) as count FROM locations WHERE parent_id = $1',
      [id]
    );

    if (parseInt(childCount.rows[0].count) > 0) {
      return res.status(400).json({
        success: false,
        error: 'Cannot delete location with child locations. Please delete or reassign child locations first.'
      });
    }

    await db.query(
      'DELETE FROM locations WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    logger.info('Location deleted', {
      locationId: id,
      locationName: locResult.rows[0].name,
      deletedBy: req.user?.userId
    });

    res.json({
      success: true,
      message: 'Location deleted successfully'
    });
  } catch (error: any) {
    if (error?.code === '23503') {
      // Core refuses deleting a location something still references (child locations).
      return res.status(409).json({
        success: false,
        error: 'Cannot delete this location while other records still reference it. Reassign them first.'
      });
    }
    logger.error('Failed to delete location', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to delete location'
    });
  }
});

/**
 * GET /api/v1/locations/:id/users
 * Get users assigned to a location
 */
router.get('/:id/users', requirePermission(['locations:read', 'people:read']), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const result = await db.query(`
      SELECT
        u.id,
        u.email,
        u.first_name as "firstName",
        u.last_name as "lastName",
        u.job_title as "jobTitle",
        u.department,
        u.status
      FROM person_directory u
      WHERE u.location_id = $1 AND u.organization_id = $2
      ORDER BY u.last_name, u.first_name
    `, [id, organizationId]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error: any) {
    logger.error('Failed to fetch location users', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to fetch location users'
    });
  }
});

export default router;
