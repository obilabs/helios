import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import {
  generateApiKey,
  invalidKeyPermissions,
  outdatedKeyPermissions,
  outdatedPairingScopes,
  MTP_PAIRING_KEY_TYPE,
  API_KEY_ROWS,
  splitKeyPermissions,
  toStoredKeyType,
} from '../utils/apiKey.js';
import { db } from '../database/connection.js';
import { AUDIT_REFUSAL, beginAudit, closeAuditOnFinish } from '../lib/audited-change.js';
import { AuditActions } from '../services/security-audit.service.js';
import { mtpPairingService } from '../services/mtp-pairing.service.js';

/**
 * Sends 400 and returns false when a requested permission is not a Helios
 * permission name (@obilabs/core) or a relay match pattern.
 */
/** Names a stored key or pairing holds that Helios no longer has. */
function outdatedNames(key: { type?: string; permissions?: unknown }): string[] {
  return key.type === MTP_PAIRING_KEY_TYPE
    ? outdatedPairingScopes(key.permissions)
    : outdatedKeyPermissions(key.permissions);
}

function permissionsAcceptable(res: Response, permissions: unknown): boolean {
  const invalid = invalidKeyPermissions(permissions);
  if (invalid.length === 0) return true;
  res.status(400).json({
    success: false,
    error: 'Validation error',
    message: `Unknown permission: ${invalid.join(', ')}`,
    invalidPermissions: invalid,
  });
  return false;
}

const router = Router();

/*
 * Storage (core api_keys + helios_api_key_details):
 *   type -> key_type ('helios-mtp-pairing' is stored as 'mtp_pairing'),
 *   permissions -> scopes (permission names) + relay_patterns (details),
 *   ip_whitelist -> allowed_ips (cidr[]), is_active -> revoked_at IS NULL,
 *   service/vendor/rate-limit config -> helios_api_key_details.
 * Reads go through API_KEY_ROWS, which answers the old column names.
 */

/** Writes a key's Helios details (configs and relay patterns). */
async function writeKeyDetails(
  apiKeyId: string,
  details: { serviceConfig?: unknown; vendorConfig?: unknown; rateLimitConfig?: unknown; relayPatterns?: string[] }
): Promise<void> {
  const json = (v: unknown) => (v === undefined || v === null ? null : typeof v === 'string' ? v : JSON.stringify(v));
  await db.query(
    `INSERT INTO helios_api_key_details (api_key_id, service_config, vendor_config, rate_limit_config, relay_patterns)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (api_key_id) DO UPDATE SET
       service_config = EXCLUDED.service_config,
       vendor_config = EXCLUDED.vendor_config,
       rate_limit_config = EXCLUDED.rate_limit_config,
       relay_patterns = EXCLUDED.relay_patterns`,
    [apiKeyId, json(details.serviceConfig), json(details.vendorConfig), json(details.rateLimitConfig), details.relayPatterns ?? []]
  );
}

/** A list of addresses / CIDR ranges for allowed_ips, or null for none. */
function allowedIpsParam(ipWhitelist: unknown): string[] | null {
  if (ipWhitelist === undefined || ipWhitelist === null) return null;
  const list = Array.isArray(ipWhitelist) ? ipWhitelist : [ipWhitelist];
  const entries = list.map((ip) => String(ip).trim()).filter((ip) => ip.length > 0);
  return entries.length > 0 ? entries : null;
}

/** Answers a Postgres refusal of a key write; false when it is not one. */
function answeredKeyWriteRefusal(res: Response, error: any): boolean {
  if (error?.code === '22P02' && /inet|cidr/i.test(String(error?.message ?? ''))) {
    res.status(400).json({
      success: false,
      error: 'Validation error',
      message: 'ipWhitelist must hold IP addresses or CIDR ranges',
    });
    return true;
  }
  if (error?.code === '42501') {
    // Core: admin:full is only set by an admin on a new key; a revoked key never changes.
    res.status(409).json({
      success: false,
      error: 'API key cannot be changed',
      message: String(error.message ?? 'Refused'),
    });
    return true;
  }
  return false;
}

// All routes require authentication
router.use(authenticateToken);

/**
 * SECURITY: API key management is an administrative capability.
 *
 * Previously this router required only authentication, so ANY authenticated
 * user could mint a key with an arbitrary `permissions` array taken straight
 * from the request body. Combined with the transparent proxies — which used to
 * hardcode `isAdmin: true` for any valid API key — that was a direct
 * privilege-escalation path from "logged-in user" to arbitrary domain-wide
 * delegation calls against the customer's Google Workspace and Microsoft tenant.
 *
 * Issuing, renewing, modifying and revoking credentials is admin-only. Do not
 * relax this to plain `authenticateToken` without a capability model that
 * constrains which permissions a non-admin may grant.
 */

/**
 * @openapi
 * /api/v1/organization/api-keys:
 *   post:
 *     summary: Create a new API key
 *     description: |
 *       Create a new API key for service-to-service integration or vendor access.
 *       The full key is only returned once - save it securely.
 *     tags: [API Keys]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, type, permissions]
 *             properties:
 *               name:
 *                 type: string
 *                 example: "My Service Key"
 *               description:
 *                 type: string
 *                 example: "Key for syncing users"
 *               type:
 *                 type: string
 *                 enum: [service, vendor]
 *                 example: service
 *               permissions:
 *                 type: array
 *                 items:
 *                   type: string
 *                 example: ["people:read", "people:write"]
 *               expiresInDays:
 *                 type: integer
 *                 example: 90
 *               ipWhitelist:
 *                 type: array
 *                 items:
 *                   type: string
 *                 example: ["192.168.1.1", "10.0.0.0/24"]
 *     responses:
 *       201:
 *         description: API key created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     key:
 *                       type: string
 *                       description: Full API key (only shown once)
 *                     id:
 *                       type: string
 *                       format: uuid
 *                     name:
 *                       type: string
 *                     type:
 *                       type: string
 *                     keyPrefix:
 *                       type: string
 *                       description: Key prefix for identification
 *                     createdAt:
 *                       type: string
 *                       format: date-time
 *                     expiresAt:
 *                       type: string
 *                       format: date-time
 *                 message:
 *                   type: string
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      name,
      description,
      type,
      permissions,
      expiresInDays,
      serviceConfig,
      vendorConfig,
      ipWhitelist,
      rateLimitConfig,
    } = req.body;

    // Validate required fields
    if (!name || !type) {
      res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Name and type are required',
      });
      return;
    }

    // Validate type
    if (type !== 'service' && type !== 'vendor' && type !== MTP_PAIRING_KEY_TYPE) {
      res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Type must be "service", "vendor" or "helios-mtp-pairing"',
      });
      return;
    }

    if (permissions !== undefined && !permissionsAcceptable(res, permissions)) return;

    // Recorded before the key exists; refused when it cannot be.
    const audit = await beginAudit(req, {
      action: AuditActions.API_KEY_CREATE,
      targetType: 'api_key',
      targetIdentifier: String(name),
      changesBefore: {
        type,
        permissions: Array.isArray(permissions) ? permissions : undefined,
        expires_in_days: expiresInDays ?? undefined,
      },
    });
    if (!audit) {
      res.status(500).json({ success: false, error: AUDIT_REFUSAL });
      return;
    }
    closeAuditOnFinish(res, audit);

    // MTP pairing keys have their own lifecycle (single-use, 15-minute
    // pairing window, atomic bind on first handshake) — delegate to the
    // pairing service instead of the generic insert below.
    // (OpenSpec: mtp-integration)
    if (type === MTP_PAIRING_KEY_TYPE) {
      const organizationIdForPairing = req.user?.organizationId;
      if (!organizationIdForPairing) {
        res.status(400).json({
          success: false,
          error: 'Authentication error',
          message: 'Organization ID not found',
        });
        return;
      }

      if (Array.isArray(permissions) && splitKeyPermissions(permissions).relayPatterns.length > 0) {
        res.status(400).json({
          success: false,
          error: 'Validation error',
          message: 'An MTP pairing holds permission names only; relay patterns do not apply to it',
        });
        return;
      }

      const issued = await mtpPairingService.issuePairing(organizationIdForPairing, {
        name,
        description,
        scopes: Array.isArray(permissions) && permissions.length > 0 ? permissions : undefined,
        createdBy: req.user?.userId,
      });

      await audit.done('success', { targetId: issued.id, changesAfter: { key_id: issued.id, key_prefix: issued.keyPrefix } });
      res.status(201).json({
        success: true,
        data: {
          // Full key - shown only once!
          key: issued.key,
          id: issued.id,
          name: issued.name,
          type: MTP_PAIRING_KEY_TYPE,
          keyPrefix: issued.keyPrefix,
          scopes: issued.scopes,
          pairingWindowExpiresAt: issued.pairingWindowExpiresAt,
        },
        message:
          'MTP pairing key created. Hand it to your MSP now — it must complete the handshake within 15 minutes and binds permanently on first use.',
      });
      return;
    }

    // Validate permissions array
    if (!permissions || !Array.isArray(permissions)) {
      res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Permissions must be an array',
      });
      return;
    }

    // For vendor keys, ensure vendorConfig is provided
    if (type === 'vendor' && !vendorConfig) {
      res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Vendor configuration is required for vendor keys',
      });
      return;
    }

    // Get organization ID from authenticated user
    const organizationId = req.user?.organizationId;
    const createdBy = req.user?.userId;

    if (!organizationId) {
      res.status(400).json({
        success: false,
        error: 'Authentication error',
        message: 'Organization ID not found',
      });
      return;
    }

    // Generate API key
    const { key, hash, prefix } = generateApiKey();

    // Calculate expiration date
    let expiresAt = null;
    if (expiresInDays && expiresInDays > 0) {
      expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + expiresInDays);
    }

    // Insert into database (the key, then its Helios details)
    const { scopes, relayPatterns } = splitKeyPermissions(permissions);
    const result = await db.inTransaction(async () => {
      const inserted = await db.query(
        `INSERT INTO api_keys (
          organization_id,
          name,
          description,
          key_type,
          key_hash,
          key_prefix,
          scopes,
          expires_at,
          created_by,
          allowed_ips
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::inet[]::cidr[])
        RETURNING id, name, key_prefix, created_at, expires_at`,
        [
          organizationId,
          name,
          description,
          toStoredKeyType(type),
          hash,
          prefix,
          scopes,
          expiresAt,
          createdBy,
          allowedIpsParam(ipWhitelist),
        ]
      );
      await writeKeyDetails(inserted.rows[0].id, { serviceConfig, vendorConfig, rateLimitConfig, relayPatterns });
      return { rows: [{ ...inserted.rows[0], type }] };
    });

    const createdKey = result.rows[0];

    logger.info('API key created', {
      keyId: createdKey.id,
      keyName: name,
      type,
      organizationId,
      createdBy,
    });

    await audit.done('success', {
      targetId: createdKey.id,
      changesAfter: { key_id: createdKey.id, key_prefix: createdKey.key_prefix, expires_at: createdKey.expires_at },
    });

    // Return the key (ONLY ONCE!)
    res.status(201).json({
      success: true,
      data: {
        // Full key - shown only once!
        key,
        // Metadata
        id: createdKey.id,
        name: createdKey.name,
        type: createdKey.type,
        keyPrefix: createdKey.key_prefix,
        createdAt: createdKey.created_at,
        expiresAt: createdKey.expires_at,
      },
      message: 'API key created successfully. Save it securely - it will not be shown again.',
    });
  } catch (error: any) {
    if (answeredKeyWriteRefusal(res, error)) return;
    logger.error('Failed to create API key', { error: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      error: 'Failed to create API key',
      message: error.message,
    });
  }
});

/**
 * @openapi
 * /api/v1/organization/api-keys:
 *   get:
 *     summary: List API keys
 *     description: Get all API keys for the organization with optional filters.
 *     tags: [API Keys]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [active, expired, revoked]
 *         description: Filter by key status
 *       - in: query
 *         name: type
 *         schema:
 *           type: string
 *           enum: [service, vendor]
 *         description: Filter by key type
 *     responses:
 *       200:
 *         description: List of API keys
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
 *                     $ref: '#/components/schemas/ApiKey'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('api_keys:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      res.status(400).json({
        success: false,
        error: 'Authentication error',
        message: 'Organization ID not found',
      });
      return;
    }

    // Optional filters
    const { status, type } = req.query;

    let query = `
      SELECT
        id,
        name,
        description,
        type,
        key_prefix,
        permissions,
        created_at,
        expires_at,
        is_active,
        last_used_at,
        vendor_config,
        service_config
      FROM ${API_KEY_ROWS} ak
      WHERE organization_id = $1
    `;

    const params: any[] = [organizationId];

    // Filter by status
    if (status === 'active') {
      query += ' AND is_active = true AND (expires_at IS NULL OR expires_at > NOW())';
    } else if (status === 'expired') {
      query += ' AND expires_at IS NOT NULL AND expires_at <= NOW()';
    } else if (status === 'revoked') {
      query += ' AND is_active = false';
    }

    // Filter by type
    if (type === 'service' || type === 'vendor') {
      params.push(type);
      query += ` AND type = $${params.length}`;
    }

    query += ' ORDER BY created_at DESC';

    const result = await db.query(query, params);

    // Calculate status for each key
    const keys = result.rows.map((key: any) => {
      let status = 'active';
      if (!key.is_active) {
        status = 'revoked';
      } else if (key.expires_at && new Date(key.expires_at) <= new Date()) {
        status = 'expired';
      } else if (key.expires_at) {
        const daysUntilExpiry = Math.floor(
          (new Date(key.expires_at).getTime() - new Date().getTime()) / (1000 * 60 * 60 * 24)
        );
        if (daysUntilExpiry <= 14) {
          status = 'expiring_soon';
        }
      }

      return {
        id: key.id,
        name: key.name,
        description: key.description,
        type: key.type,
        keyPrefix: key.key_prefix,
        permissions: key.permissions,
        // Names Helios no longer has: the key is refused until re-issued.
        outdatedPermissions: outdatedNames(key),
        status,
        createdAt: key.created_at,
        expiresAt: key.expires_at,
        lastUsedAt: key.last_used_at,
        vendorConfig: key.vendor_config,
        serviceConfig: key.service_config,
      };
    });

    res.json({
      success: true,
      data: keys,
    });
  } catch (error: any) {
    logger.error('Failed to list API keys', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to list API keys',
      message: error.message,
    });
  }
});

/**
 * @openapi
 * /api/v1/organization/api-keys/{id}:
 *   get:
 *     summary: Get API key details
 *     description: Get detailed information about a specific API key.
 *     tags: [API Keys]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: API key ID
 *     responses:
 *       200:
 *         description: API key details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   $ref: '#/components/schemas/ApiKey'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id', requirePermission('api_keys:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    const result = await db.query(
      `SELECT
        id,
        organization_id,
        name,
        description,
        type,
        key_prefix,
        permissions,
        created_at,
        created_by,
        expires_at,
        is_active,
        last_used_at,
        vendor_config,
        service_config,
        ip_whitelist,
        rate_limit_config
      FROM ${API_KEY_ROWS} ak
      WHERE id = $1 AND organization_id = $2`,
      [id, organizationId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({
        success: false,
        error: 'API key not found',
      });
      return;
    }

    const key = result.rows[0];

    // Calculate status
    let status = 'active';
    if (!key.is_active) {
      status = 'revoked';
    } else if (key.expires_at && new Date(key.expires_at) <= new Date()) {
      status = 'expired';
    }

    res.json({
      success: true,
      data: {
        id: key.id,
        name: key.name,
        description: key.description,
        type: key.type,
        keyPrefix: key.key_prefix,
        permissions: key.permissions,
        // Names Helios no longer has: the key is refused until re-issued.
        outdatedPermissions: outdatedNames(key),
        status,
        createdAt: key.created_at,
        createdBy: key.created_by,
        expiresAt: key.expires_at,
        lastUsedAt: key.last_used_at,
        vendorConfig: key.vendor_config,
        serviceConfig: key.service_config,
        ipWhitelist: key.ip_whitelist,
        rateLimitConfig: key.rate_limit_config,
      },
    });
  } catch (error: any) {
    logger.error('Failed to get API key', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to get API key',
      message: error.message,
    });
  }
});

/**
 * @openapi
 * /api/v1/organization/api-keys/{id}:
 *   patch:
 *     summary: Update API key
 *     description: Update API key settings such as permissions, expiration, or IP whitelist.
 *     tags: [API Keys]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: API key ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               permissions:
 *                 type: array
 *                 items:
 *                   type: string
 *               expiresAt:
 *                 type: string
 *                 format: date-time
 *               ipWhitelist:
 *                 type: array
 *                 items:
 *                   type: string
 *               rateLimitConfig:
 *                 type: object
 *     responses:
 *       200:
 *         description: API key updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                 message:
 *                   type: string
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.patch('/:id', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const { permissions, expiresAt, ipWhitelist, rateLimitConfig } = req.body;

    if (permissions !== undefined && !permissionsAcceptable(res, permissions)) return;

    if (permissions === undefined && expiresAt === undefined && ipWhitelist === undefined && rateLimitConfig === undefined) {
      res.status(400).json({
        success: false,
        error: 'No updates provided',
      });
      return;
    }

    const existing = await db.query(
      `SELECT id, type, service_config, vendor_config, rate_limit_config, relay_patterns
         FROM ${API_KEY_ROWS} ak
        WHERE id = $1 AND organization_id = $2`,
      [id, organizationId]
    );
    if (existing.rows.length === 0) {
      res.status(404).json({
        success: false,
        error: 'API key not found',
      });
      return;
    }
    const current = existing.rows[0];

    const result = await db.inTransaction(async () => {
      // Build update query dynamically
      const updates: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;
      const split = permissions !== undefined ? splitKeyPermissions(permissions) : null;

      if (split) {
        updates.push(`scopes = $${paramIndex++}`);
        values.push(split.scopes);
      }

      if (expiresAt !== undefined) {
        updates.push(`expires_at = $${paramIndex++}`);
        values.push(expiresAt);
      }

      if (ipWhitelist !== undefined) {
        updates.push(`allowed_ips = $${paramIndex++}::inet[]::cidr[]`);
        values.push(allowedIpsParam(ipWhitelist));
      }

      if (updates.length > 0) {
        values.push(id, organizationId);
        await db.query(
          `UPDATE api_keys
           SET ${updates.join(', ')}
           WHERE id = $${paramIndex++} AND organization_id = $${paramIndex++}`,
          values
        );
      }

      if (split || rateLimitConfig !== undefined) {
        await writeKeyDetails(id!, {
          serviceConfig: current.service_config,
          vendorConfig: current.vendor_config,
          rateLimitConfig: rateLimitConfig !== undefined ? rateLimitConfig : current.rate_limit_config,
          relayPatterns: split ? split.relayPatterns : current.relay_patterns ?? [],
        });
      }

      return db.query(
        `SELECT id, name, type, key_prefix FROM ${API_KEY_ROWS} ak WHERE id = $1 AND organization_id = $2`,
        [id, organizationId]
      );
    });

    if (result.rows.length === 0) {
      res.status(404).json({
        success: false,
        error: 'API key not found',
      });
      return;
    }

    logger.info('API key updated', {
      keyId: id,
      updates: Object.keys(req.body),
    });

    res.json({
      success: true,
      data: result.rows[0],
      message: 'API key updated successfully',
    });
  } catch (error: any) {
    if (answeredKeyWriteRefusal(res, error)) return;
    logger.error('Failed to update API key', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to update API key',
      message: error.message,
    });
  }
});

/**
 * @openapi
 * /api/v1/organization/api-keys/{id}:
 *   delete:
 *     summary: Revoke API key
 *     description: Revoke an API key. This is a soft delete - the key cannot be reactivated.
 *     tags: [API Keys]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: API key ID
 *     responses:
 *       200:
 *         description: API key revoked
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
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.delete('/:id', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;

    // MTP pairing keys get authoritative revocation: revoked_at is set and an
    // explicit "MSP access revoked" security event is recorded so the MTP
    // learns of a real revocation rather than inferring it from a poll 401.
    // (OpenSpec: mtp-integration, design D6)
    const typeCheck = await db.query(
      `SELECT type, name FROM ${API_KEY_ROWS} ak WHERE id = $1 AND organization_id = $2`,
      [id, organizationId]
    );

    if (typeCheck.rows.length === 0) {
      res.status(404).json({
        success: false,
        error: 'API key not found',
      });
      return;
    }

    // Recorded before the key is revoked; refused when it cannot be.
    const audit = await beginAudit(req, {
      action: AuditActions.API_KEY_REVOKE,
      targetType: 'api_key',
      targetId: id,
      targetIdentifier: typeCheck.rows[0].name,
      changesBefore: { type: typeCheck.rows[0].type },
    });
    if (!audit) {
      res.status(500).json({ success: false, error: AUDIT_REFUSAL });
      return;
    }
    closeAuditOnFinish(res, audit);

    if (typeCheck.rows[0].type === MTP_PAIRING_KEY_TYPE) {
      const revoked = await mtpPairingService.revokePairing(id!, organizationId!, {
        revokedBy: req.user?.userId,
      });

      if (!revoked) {
        // Already revoked earlier — treat as success (idempotent revoke).
        await audit.done('success', { changesAfter: { already_revoked: true } });
        res.json({
          success: true,
          message: 'MTP pairing was already revoked',
        });
        return;
      }

      await audit.done('success', { changesAfter: { revoked: true } });
      logger.info('MTP pairing key revoked via api-keys route', {
        keyId: id,
        keyName: revoked.name,
      });

      res.json({
        success: true,
        message: 'MTP pairing revoked. The MSP portal will receive an authoritative revocation signal on its next call.',
      });
      return;
    }

    // Revoking sets revoked_at once; a key already revoked stays as it was.
    const revokedRows = await db.query(
      `UPDATE api_keys
       SET revoked_at = now(), revoked_by = $3, revoked_reason = 'Revoked by an administrator'
       WHERE id = $1 AND organization_id = $2 AND revoked_at IS NULL`,
      [id, organizationId, req.user?.userId ?? null]
    );
    const result = { rows: [{ id, name: typeCheck.rows[0].name }] };
    await audit.done('success', { changesAfter: revokedRows.rowCount ? { revoked: true } : { already_revoked: true } });

    logger.info('API key revoked', {
      keyId: id,
      keyName: result.rows[0].name,
    });

    res.json({
      success: true,
      message: 'API key revoked successfully',
    });
  } catch (error: any) {
    logger.error('Failed to revoke API key', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to revoke API key',
      message: error.message,
    });
  }
});

/**
 * @openapi
 * /api/v1/organization/api-keys/{id}/renew:
 *   post:
 *     summary: Renew API key
 *     description: |
 *       Renew an expired API key. This revokes the old key and creates a new one
 *       with the same configuration. The new key is only shown once.
 *     tags: [API Keys]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: API key ID to renew
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               expiresInDays:
 *                 type: integer
 *                 example: 90
 *     responses:
 *       201:
 *         description: New API key created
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
 *                     key:
 *                       type: string
 *                       description: New API key (only shown once)
 *                     id:
 *                       type: string
 *                       format: uuid
 *                 message:
 *                   type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.post('/:id/renew', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const { expiresInDays } = req.body;

    // Get existing key
    const existing = await db.query(
      `SELECT * FROM ${API_KEY_ROWS} ak WHERE id = $1 AND organization_id = $2`,
      [id, organizationId]
    );

    if (existing.rows.length === 0) {
      res.status(404).json({
        success: false,
        error: 'API key not found',
      });
      return;
    }

    const oldKey = existing.rows[0];

    // A renewal copies the key's permissions. A key holding names Helios no
    // longer has is not renewed into a new key that would be refused too: it
    // must be issued again with the current names.
    const outdated = outdatedNames(oldKey);
    if (outdated.length > 0) {
      res.status(409).json({
        success: false,
        error: 'API key must be re-issued',
        kind: 'outdated_permissions',
        message:
          'This key holds permission names Helios no longer has, so it cannot be renewed. Create a new key with the current names.',
        outdatedPermissions: outdated,
      });
      return;
    }

    // Generate new key
    const { key, hash, prefix } = generateApiKey();

    // Calculate new expiration
    let expiresAt = null;
    if (expiresInDays && expiresInDays > 0) {
      expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + expiresInDays);
    }

    const renewed = splitKeyPermissions(oldKey.permissions);

    // Start transaction
    const result = await db.inTransaction(async () => {
      // Revoke old key
      await db.query(
        `UPDATE api_keys
            SET revoked_at = now(), revoked_by = $2, revoked_reason = 'Renewed'
          WHERE id = $1 AND revoked_at IS NULL`,
        [id, req.user?.userId ?? null]
      );

      // Create new key with same config
      const inserted = await db.query(
        `INSERT INTO api_keys (
          organization_id,
          name,
          description,
          key_type,
          key_hash,
          key_prefix,
          scopes,
          expires_at,
          created_by,
          allowed_ips,
          rate_limit_per_minute
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::inet[]::cidr[], $11)
        RETURNING id, name, key_prefix, created_at, expires_at`,
        [
          organizationId,
          oldKey.name,
          oldKey.description,
          toStoredKeyType(oldKey.type),
          hash,
          prefix,
          renewed.scopes,
          expiresAt,
          req.user?.userId,
          allowedIpsParam(oldKey.ip_whitelist),
          oldKey.rate_limit_per_minute ?? null,
        ]
      );
      await writeKeyDetails(inserted.rows[0].id, {
        serviceConfig: oldKey.service_config,
        vendorConfig: oldKey.vendor_config,
        rateLimitConfig: oldKey.rate_limit_config,
        relayPatterns: renewed.relayPatterns,
      });

      return { rows: [{ ...inserted.rows[0], type: oldKey.type }] };
    });

    const newKey = result.rows[0];

    logger.info('API key renewed', {
      oldKeyId: id,
      newKeyId: newKey.id,
      keyName: newKey.name,
    });

    // Return new key (ONLY ONCE!)
    res.status(201).json({
      success: true,
      data: {
        key, // Full key - shown only once!
        id: newKey.id,
        name: newKey.name,
        type: newKey.type,
        keyPrefix: newKey.key_prefix,
        createdAt: newKey.created_at,
        expiresAt: newKey.expires_at,
      },
      message: 'API key renewed successfully. Save it securely - it will not be shown again.',
    });
  } catch (error: any) {
    if (answeredKeyWriteRefusal(res, error)) return;
    logger.error('Failed to renew API key', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to renew API key',
      message: error.message,
    });
  }
});

/**
 * @openapi
 * /api/v1/organization/api-keys/{id}/usage:
 *   get:
 *     summary: Get API key usage history
 *     description: Get usage logs for a specific API key.
 *     tags: [API Keys]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: API key ID
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 100
 *         description: Maximum number of logs to return
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           default: 0
 *         description: Number of logs to skip
 *     responses:
 *       200:
 *         description: Usage logs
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
 *                       timestamp:
 *                         type: string
 *                         format: date-time
 *                       action:
 *                         type: string
 *                       httpMethod:
 *                         type: string
 *                       httpPath:
 *                         type: string
 *                       httpStatus:
 *                         type: integer
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id/usage', requirePermission('api_keys:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const { limit = 100, offset = 0 } = req.query;

    // Verify key belongs to organization
    const keyCheck = await db.query(
      'SELECT id FROM api_keys WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    if (keyCheck.rows.length === 0) {
      res.status(404).json({
        success: false,
        error: 'API key not found',
      });
      return;
    }

    // Get usage logs
    const result = await db.query(
      `SELECT
        id,
        created_at AS timestamp,
        NULL::text AS action,
        NULL::text AS resource_type,
        NULL::text AS resource_id,
        NULL::text AS result,
        NULL::text AS actor_type,
        NULL::text AS actor_name,
        NULL::text AS actor_email,
        NULL::text AS client_reference,
        ip_address,
        user_agent,
        response_time_ms AS request_duration,
        method AS http_method,
        endpoint AS http_path,
        status_code AS http_status,
        NULL::text AS error_message
      FROM api_key_usage_logs
      WHERE api_key_id = $1
      ORDER BY created_at DESC
      LIMIT $2 OFFSET $3`,
      [id, limit, offset]
    );

    res.json({
      success: true,
      data: result.rows,
    });
  } catch (error: any) {
    logger.error('Failed to get API key usage', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to get API key usage',
      message: error.message,
    });
  }
});

export default router;
