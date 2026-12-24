import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import {
  badRequest,
  conflict,
  created,
  listReply,
  noContent,
  notFound,
  ok,
  readListQuery,
  serverError,
} from '../lib/api-reply.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { LOCATION_COLUMNS, LOCATION_JOINS, locationItem } from '../lib/core-items.js';

const router = Router();

/*
 * A Helios location is a core `locations` row of type 'site' (core keeps
 * addresses on sites only). Core endpoints locations.list, .get, .create,
 * .update, .delete reply with core's location item, whose `type` is the core
 * type. The Helios kind (headquarters, office, ...), the description, city,
 * state/province, country, coordinates and the number of people live in
 * helios_location_details and are on GET /details (`kind`, ...).
 * Request bodies use the same field names, with two exceptions: `type` is the
 * Helios kind there, and the state or province is still `stateProvince`, until
 * it is decided whether it stays a field or becomes a region in the tree. A
 * `parent_id` of null means none, and on update it clears the parent.
 */

/** The names these request fields had before; refused with the new one. */
const refuseOldNames = refuseRetiredNames({
  parentId: 'parent_id',
  addressLine1: 'address_line1',
  addressLine2: 'address_line2',
  postalCode: 'postal_code',
  isActive: 'is_active',
});

const HELIOS_KINDS = ['headquarters', 'office', 'remote', 'region', 'warehouse', 'datacenter'];

function isParentRefusal(error: any): boolean {
  return error?.code === '23514' && /parent|cannot sit under/.test(String(error?.message ?? ''));
}

function invalid(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  badRequest(res, 'Validation failed', errors.array().map((e) => ({ field: (e as any).path, message: e.msg })));
  return true;
}

async function readLocation(id: string, organizationId: unknown) {
  const result = await db.query(
    `SELECT ${LOCATION_COLUMNS}
       FROM locations l
      ${LOCATION_JOINS}
      WHERE l.id = $1 AND l.organization_id = $2`,
    [id, organizationId],
  );
  return result.rows[0] ? locationItem(result.rows[0]) : null;
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * @openapi
 * /organization/locations:
 *   get:
 *     summary: List locations
 *     description: Core locations.list (regions first, then by name). Paged with `limit` (1-500, default 100) and `cursor`.
 *     tags: [Locations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 500 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200:
 *         description: "`{ data: Location[], next_cursor }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('locations:read'), async (req: Request, res: Response) => {
  const q = readListQuery(req, res);
  if (!q) return;
  try {
    const result = await db.query(
      `SELECT ${LOCATION_COLUMNS}
         FROM locations l
        ${LOCATION_JOINS}
         LEFT JOIN helios_location_details d ON d.location_id = l.id
        WHERE l.organization_id = $1
        ORDER BY d.location_kind = 'region' DESC, l.name, l.id
        LIMIT $2 OFFSET $3`,
      [req.user?.organizationId, q.limit + 1, q.offset],
    );
    return listReply(res, result.rows.map(locationItem), q);
  } catch (error: any) {
    logger.error('Failed to fetch locations', { error: error.message });
    return serverError(res, 'Failed to fetch locations');
  }
});

/**
 * @openapi
 * /organization/locations/details:
 *   get:
 *     summary: Location kinds, addresses and people counts
 *     description: "`{ data: [{ id, kind, description, city, state_province, country, latitude, longitude, person_count }] }` for every location."
 *     tags: [Locations]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Details
 */
router.get('/details', requirePermission('locations:read'), async (req: Request, res: Response) => {
  try {
    const result = await db.query(
      `SELECT l.id, COALESCE(d.location_kind, 'office') AS kind, d.description, d.city, d.state_province,
              d.country, d.latitude, d.longitude,
              (SELECT COUNT(*) FROM people p WHERE p.location_id = l.id AND p.deleted_at IS NULL)::int AS person_count
         FROM locations l
         LEFT JOIN helios_location_details d ON d.location_id = l.id
        WHERE l.organization_id = $1
        ORDER BY d.location_kind = 'region' DESC, l.name, l.id`,
      [req.user?.organizationId],
    );
    return ok(res, result.rows.map((r: any) => ({
      id: r.id,
      kind: r.kind,
      description: r.description ?? null,
      city: r.city ?? null,
      state_province: r.state_province ?? null,
      country: r.country ?? null,
      latitude: numberOrNull(r.latitude),
      longitude: numberOrNull(r.longitude),
      person_count: Number(r.person_count) || 0,
    })));
  } catch (error: any) {
    logger.error('Failed to fetch location details', { error: error.message });
    return serverError(res, 'Failed to fetch location details');
  }
});

/**
 * @openapi
 * /organization/locations/tree:
 *   get:
 *     summary: Locations as a tree
 *     description: "`{ data: Node[] }`, each node with its `children`."
 *     tags: [Locations]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: The tree
 */
router.get('/tree', requirePermission('locations:read'), async (req: Request, res: Response) => {
  try {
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
        (SELECT COUNT(*) FROM people p WHERE p.location_id = lt.id AND p.deleted_at IS NULL) as person_count
      FROM location_tree lt
      ORDER BY path
    `, [req.user?.organizationId]);

    // Build the tree structure
    const locations = result.rows;
    const locationMap = new Map();
    const roots: any[] = [];

    locations.forEach((loc: any) => {
      locationMap.set(loc.id, {
        id: loc.id,
        name: loc.name,
        code: loc.code,
        type: loc.type,
        description: loc.description,
        parent_id: loc.parent_id,
        is_active: loc.is_active,
        person_count: parseInt(loc.person_count) || 0,
        depth: loc.depth,
        children: []
      });
    });

    locations.forEach((loc: any) => {
      const node = locationMap.get(loc.id);
      if (loc.parent_id) {
        const parent = locationMap.get(loc.parent_id);
        if (parent) parent.children.push(node);
      } else {
        roots.push(node);
      }
    });

    return ok(res, roots);
  } catch (error: any) {
    logger.error('Failed to fetch location tree', { error: error.message });
    return serverError(res, 'Failed to fetch location tree');
  }
});

/**
 * @openapi
 * /organization/locations/{id}:
 *   get:
 *     summary: Get a location
 *     description: Core locations.get.
 *     tags: [Locations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: Location }`"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id', requirePermission('locations:read'), async (req: Request, res: Response) => {
  try {
    const item = await readLocation(req.params.id, req.user?.organizationId);
    if (!item) return notFound(res, 'Location not found');
    return ok(res, item);
  } catch (error: any) {
    logger.error('Failed to fetch location', { error: error.message });
    return serverError(res, 'Failed to fetch location');
  }
});

/**
 * @openapi
 * /organization/locations:
 *   post:
 *     summary: Create a location
 *     description: Core locations.create. Body `{ name, code?, type? (Helios kind), description?, parent_id?, address_line1?, address_line2?, city?, stateProvince?, postal_code?, country?, timezone?, latitude?, longitude? }`. # snake-case-allow stateProvince: waits for the naming decision on regions
 *     tags: [Locations]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       201:
 *         description: "`{ data: Location }`"
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       409:
 *         description: A location with this name exists at this level
 */
router.post('/', requirePermission('locations:write'), refuseOldNames, [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('code').optional().trim(),
    body('type').optional().isIn(HELIOS_KINDS),
    body('description').optional().trim(),
    body('parent_id').optional({ values: 'null' }).isUUID(),
    body('address_line1').optional().trim(),
    body('address_line2').optional().trim(),
    body('city').optional().trim(),
    body('stateProvince').optional().trim(), // snake-case-allow stateProvince: waits for the naming decision on regions
    body('postal_code').optional().trim(),
    body('country').optional().trim(),
    body('timezone').optional().trim(),
    body('latitude').optional().isDecimal(),
    body('longitude').optional().isDecimal(),
  ], async (req: Request, res: Response) => {
    if (invalid(req, res)) return;

    try {
      const organizationId = req.user?.organizationId;
      const userId = req.user?.userId;
      const {
        name, code, type, description, parent_id: parentId, address_line1: addressLine1, address_line2: addressLine2,
        city, postal_code: postalCode, country, timezone, latitude, longitude,
        stateProvince, // snake-case-allow stateProvince: waits for the naming decision on regions
      } = req.body;

      // A name is unique among its siblings.
      const existing = await db.query(
        `SELECT id FROM locations
         WHERE organization_id = $1
         AND LOWER(name) = LOWER($2)
         AND (parent_id IS NOT DISTINCT FROM $3)`,
        [organizationId, name, parentId || null]
      );
      if (existing.rows.length > 0) return conflict(res, 'Location with this name already exists at this level');

      const item = await db.inTransaction(async () => {
        const inserted = await db.query(`
          INSERT INTO locations (
            organization_id, name, code, type, parent_id,
            address_line1, address_line2, postal_code, timezone, created_by
          )
          VALUES ($1, $2, $3, 'site', $4, $5, $6, $7, $8, $9)
          RETURNING id
        `, [
          organizationId, name, code || null, parentId || null, addressLine1 || null,
          addressLine2 || null, postalCode || null, timezone || null, userId,
        ]);
        const location_id = inserted.rows[0].id;
        await db.query(`
          INSERT INTO helios_location_details (
            location_id, location_kind, description, city, state_province, country, latitude, longitude
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [
          location_id, type || 'office', description || null, city || null, stateProvince || null,
          country || null, latitude || null, longitude || null,
        ]);
        return readLocation(location_id, organizationId);
      });

      logger.info('Location created', { location_id: item?.id, name, createdBy: userId });
      return created(res, item);
    } catch (error: any) {
      if (isParentRefusal(error)) {
        return badRequest(res, 'That parent cannot hold this location (a site cannot sit under another site)');
      }
      logger.error('Failed to create location', { error: error.message });
      return serverError(res, 'Failed to create location');
    }
  }
);

/**
 * @openapi
 * /organization/locations/{id}:
 *   put:
 *     summary: Update a location
 *     description: Core locations.update. Body as on create, plus `is_active`.
 *     tags: [Locations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: Location }`"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.put('/:id', requirePermission('locations:write'), refuseOldNames, [
    body('name').optional().trim().notEmpty(),
    body('code').optional().trim(),
    body('type').optional().isIn(HELIOS_KINDS),
    body('description').optional().trim(),
    body('parent_id').optional({ values: 'null' }).isUUID(),
    body('address_line1').optional().trim(),
    body('address_line2').optional().trim(),
    body('city').optional().trim(),
    body('stateProvince').optional().trim(), // snake-case-allow stateProvince: waits for the naming decision on regions
    body('postal_code').optional().trim(),
    body('country').optional().trim(),
    body('timezone').optional().trim(),
    body('latitude').optional().isDecimal(),
    body('longitude').optional().isDecimal(),
    body('is_active').optional().isBoolean(),
  ], async (req: Request, res: Response) => {
    if (invalid(req, res)) return;

    try {
      const { id } = req.params;
      const organizationId = req.user?.organizationId;
      const {
        name, code, type, description, parent_id: parentId, address_line1: addressLine1, address_line2: addressLine2,
        city, postal_code: postalCode, country, timezone, latitude, longitude, is_active: isActive,
        stateProvince, // snake-case-allow stateProvince: waits for the naming decision on regions
      } = req.body;

      const existing = await db.query(
        'SELECT id FROM locations WHERE id = $1 AND organization_id = $2',
        [id, organizationId]
      );
      if (existing.rows.length === 0) return notFound(res, 'Location not found');

      if (parentId === id) return badRequest(res, 'Location cannot be its own parent');

      const item = await db.inTransaction(async () => {
        await db.query(`
          UPDATE locations SET
            name = COALESCE($1, name),
            code = COALESCE($2, code),
            parent_id = CASE WHEN $11::boolean THEN $3::uuid ELSE parent_id END,
            address_line1 = COALESCE($4, address_line1),
            address_line2 = COALESCE($5, address_line2),
            postal_code = COALESCE($6, postal_code),
            timezone = COALESCE($7, timezone),
            is_active = COALESCE($8, is_active),
            updated_at = NOW()
          WHERE id = $9 AND organization_id = $10
        `, [
          name, code, parentId, addressLine1, addressLine2, postalCode, timezone, isActive, id, organizationId,
          parentId !== undefined,
        ]);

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
        `, [
          id, type ?? null, description ?? null, city ?? null, stateProvince ?? null,
          country ?? null, latitude ?? null, longitude ?? null,
        ]);

        return readLocation(id, organizationId);
      });

      logger.info('Location updated', { location_id: id, updatedBy: req.user?.userId });
      return ok(res, item);
    } catch (error: any) {
      if (isParentRefusal(error)) {
        return badRequest(res, 'That parent cannot hold this location (a site cannot sit under another site)');
      }
      logger.error('Failed to update location', { error: error.message });
      return serverError(res, 'Failed to update location');
    }
  }
);

/**
 * @openapi
 * /organization/locations/{id}:
 *   delete:
 *     summary: Delete a location
 *     description: Core locations.delete. Refused while people or child locations are in it.
 *     tags: [Locations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       204:
 *         description: Deleted
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.delete('/:id', requirePermission('locations:delete'), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const locResult = await db.query(
      'SELECT id, name FROM locations WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );
    if (locResult.rows.length === 0) return notFound(res, 'Location not found');

    // People keep their location when deleted, so they count too.
    const userCount = await db.query('SELECT COUNT(*) as count FROM people WHERE location_id = $1', [id]);
    if (parseInt(userCount.rows[0].count) > 0) {
      return badRequest(res, 'Cannot delete location with assigned users. Please reassign users first.');
    }

    const childCount = await db.query('SELECT COUNT(*) as count FROM locations WHERE parent_id = $1', [id]);
    if (parseInt(childCount.rows[0].count) > 0) {
      return badRequest(res, 'Cannot delete location with child locations. Please delete or reassign child locations first.');
    }

    await db.query('DELETE FROM locations WHERE id = $1 AND organization_id = $2', [id, organizationId]);

    logger.info('Location deleted', {
      location_id: id,
      locationName: locResult.rows[0].name,
      deletedBy: req.user?.userId
    });
    return noContent(res);
  } catch (error: any) {
    if (error?.code === '23503') {
      // Core refuses deleting a location something still references.
      return conflict(res, 'Cannot delete this location while other records still reference it. Reassign them first.');
    }
    logger.error('Failed to delete location', { error: error.message });
    return serverError(res, 'Failed to delete location');
  }
});

/**
 * @openapi
 * /organization/locations/{id}/users:
 *   get:
 *     summary: People at a location
 *     tags: [Locations]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: [...] }`"
 */
router.get('/:id/users', requirePermission(['locations:read', 'people:read']), async (req: Request, res: Response) => {
  try {
    const result = await db.query(`
      SELECT
        u.id,
        u.email,
        u.first_name,
        u.last_name,
        u.job_title_name,
        u.department,
        u.status
      FROM person_directory u
      WHERE u.location_id = $1 AND u.organization_id = $2
      ORDER BY u.last_name, u.first_name
    `, [req.params.id, req.user?.organizationId]);
    return ok(res, result.rows);
  } catch (error: any) {
    logger.error('Failed to fetch location users', { error: error.message });
    return serverError(res, 'Failed to fetch location users');
  }
});

export default router;
