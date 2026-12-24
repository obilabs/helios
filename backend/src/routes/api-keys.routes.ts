/**
 * API keys (Settings > Integrations). Keys are @obilabs/core `api_keys`;
 * Helios's own settings for a key (service / vendor configuration, rate-limit
 * configuration, relay match patterns) are in `helios_api_key_details`.
 *
 * Replies are @obilabs/core's shapes (lib/api-reply.ts): a key is core's
 * `apiKey` item (api_keys.list / get / update / revoke), a new key core's
 * `apiKeyCreated` (the item with the full key, shown once). Helios's own
 * fields are on GET /details.
 *
 * A key's scopes are Helios permission names from @obilabs/core. Any other
 * name is refused with 400 when a key is created or changed. A stored name
 * that is not one grants nothing: the key is refused at sign-in until it is
 * re-created (middleware/api-key-auth.ts), and the item leaves it out of
 * `scopes` (GET /details lists it as outdated). Relay match patterns
 * (`admin.directory.users:GET`) are not scopes and are kept apart.
 */
import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import {
  generateApiKey,
  invalidKeyPermissions,
  isValidScope,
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
import {
  badRequest,
  conflict,
  created,
  fail,
  listReply,
  notFound,
  ok,
  readListQuery,
  serverError,
} from '../lib/api-reply.js';
import { API_KEY_ITEM_COLUMNS, apiKeyItem } from '../lib/core-items.js';
import { keyConfigProblems } from '../lib/api-key-config.js';
import { refuseRetiredNames, retiredNamesCheck } from '../lib/retired-names.js';

/** Names a stored key or pairing holds that Helios no longer has. */
function outdatedNames(key: { type?: string; permissions?: unknown }): string[] {
  return key.type === MTP_PAIRING_KEY_TYPE
    ? outdatedPairingScopes(key.permissions)
    : outdatedKeyPermissions(key.permissions);
}

/**
 * Sends 400 and returns false when a requested scope is neither a Helios
 * permission name (@obilabs/core) nor a relay match pattern.
 */
function scopesAcceptable(res: Response, scopes: unknown): boolean {
  const invalid = invalidKeyPermissions(scopes);
  if (invalid.length === 0) return true;
  fail(res, 400, 'invalid_scope', `Unknown permission: ${invalid.join(', ')}`, { invalid_permissions: invalid });
  return false;
}

/** A key as core's item, or null when it is not this organization's. */
async function readKeyItem(id: string, organizationId: string | undefined) {
  const r = await db.query(
    `SELECT ${API_KEY_ITEM_COLUMNS} FROM api_keys k WHERE k.id = $1 AND k.organization_id = $2`,
    [id, organizationId]
  );
  return r.rows[0] ? apiKeyItem(r.rows[0], isValidScope) : null;
}

/** Active, expiring soon (14 days), expired or revoked. */
function keyStatus(key: { is_active?: boolean; expires_at?: unknown }): string {
  if (!key.is_active) return 'revoked';
  if (!key.expires_at) return 'active';
  const expires = new Date(key.expires_at as string).getTime();
  if (expires <= Date.now()) return 'expired';
  return Math.floor((expires - Date.now()) / (1000 * 60 * 60 * 24)) <= 14 ? 'expiring_soon' : 'active';
}

const router = Router();

/*
 * Storage (core api_keys + helios_api_key_details):
 *   key_type: 'helios-mtp-pairing' is stored as 'mtp_pairing',
 *   scopes: permission names in scopes, relay patterns in relay_patterns (details),
 *   service/vendor/rate-limit config -> helios_api_key_details.
 */

/** Field names this API had before: refused, naming the new one. */
const refuseOldNames = refuseRetiredNames({
  expiresInDays: 'expires_in_days', expiresAt: 'expires_at', ipWhitelist: 'allowed_ips',
  serviceConfig: 'service_config', vendorConfig: 'vendor_config', rateLimitConfig: 'rate_limit_config',
  type: 'key_type', permissions: 'scopes',
});
/** The same inside each configuration object. */
const refusedOldConfigNames = {
  service_config: retiredNamesCheck({
    serviceName: 'service_name', serviceEmail: 'service_email', serviceOwner: 'service_owner', systemName: 'system_name',
  }),
  vendor_config: retiredNamesCheck({
    vendorName: 'vendor_name', vendorContact: 'vendor_contact', requiresActor: 'requires_actor',
    allowedActors: 'allowed_actors', requiresClientReference: 'requires_client_reference',
  }),
  rate_limit_config: retiredNamesCheck({ requestsPerMinute: 'requests_per_minute', requestsPerHour: 'requests_per_hour' }),
};

/** Sends 400 and returns false when a configuration uses an old name, or a name or value that is not known (lib/api-key-config.ts). */
function configsAcceptable(res: Response, body: Record<string, unknown>): boolean {
  for (const [field, refusedOldName] of Object.entries(refusedOldConfigNames)) {
    if (refusedOldName(res, body?.[field])) return false;
  }
  const problems = keyConfigProblems(body ?? {});
  if (problems.length === 0) return true;
  badRequest(res, problems[0].message, { fields: problems });
  return false;
}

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
function allowedIpsParam(allowedIps: unknown): string[] | null {
  if (allowedIps === undefined || allowedIps === null) return null;
  const list = Array.isArray(allowedIps) ? allowedIps : [allowedIps];
  const entries = list.map((ip) => String(ip).trim()).filter((ip) => ip.length > 0);
  return entries.length > 0 ? entries : null;
}

/** Answers a Postgres refusal of a key write; false when it is not one. */
function answeredKeyWriteRefusal(res: Response, error: any): boolean {
  if (error?.code === '22P02' && /inet|cidr/i.test(String(error?.message ?? ''))) {
    badRequest(res, 'allowed_ips must hold IP addresses or CIDR ranges');
    return true;
  }
  if (error?.code === '42501') {
    // Core: admin:full is only set by an admin on a new key; a revoked key never changes.
    conflict(res, `API key cannot be changed: ${String(error.message ?? 'refused')}`);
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
 * /organization/api-keys:
 *   post:
 *     summary: Create a new API key
 *     description: |
 *       Create a key for a service or a vendor, or an MTP pairing key. The
 *       full key is in the reply once (`data.key`); save it securely.
 *       `scopes` are Helios permission names (any other name is refused
 *       with 400 `invalid_scope`) and, for a service or vendor key, relay match
 *       patterns.
 *     tags: [API Keys]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, key_type, scopes]
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               key_type:
 *                 type: string
 *                 enum: [service, vendor, helios-mtp-pairing]
 *               scopes:
 *                 type: array
 *                 items:
 *                   type: string
 *                 example: ["people:read", "people:write"]
 *               expires_in_days:
 *                 type: integer
 *               allowed_ips:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       201:
 *         description: "`{ data }`: core's key item with the full `key`"
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response): Promise<void> => {
  try {
    if (!configsAcceptable(res, req.body)) return;
    const {
      name,
      description,
      key_type: keyType,
      scopes: requestedScopes,
      expires_in_days: expiresInDays,
      service_config: serviceConfig,
      vendor_config: vendorConfig,
      allowed_ips: allowedIps,
      rate_limit_config: rateLimitConfig,
    } = req.body;

    if (!name || !keyType) {
      badRequest(res, 'name and key_type are required');
      return;
    }

    if (keyType !== 'service' && keyType !== 'vendor' && keyType !== MTP_PAIRING_KEY_TYPE) {
      badRequest(res, 'key_type must be "service", "vendor" or "helios-mtp-pairing"');
      return;
    }

    if (requestedScopes !== undefined && !scopesAcceptable(res, requestedScopes)) return;

    // Recorded before the key exists; refused when it cannot be.
    const audit = await beginAudit(req, {
      action: AuditActions.API_KEY_CREATE,
      targetType: 'api_key',
      targetIdentifier: String(name),
      changesBefore: {
        key_type: keyType,
        scopes: Array.isArray(requestedScopes) ? requestedScopes : undefined,
        expires_in_days: expiresInDays ?? undefined,
      },
    });
    if (!audit) {
      serverError(res, AUDIT_REFUSAL);
      return;
    }
    closeAuditOnFinish(res, audit);

    // MTP pairing keys have their own lifecycle (single-use, 15-minute
    // pairing window, atomic bind on first handshake) — delegate to the
    // pairing service instead of the generic insert below.
    // (OpenSpec: mtp-integration)
    if (keyType === MTP_PAIRING_KEY_TYPE) {
      const organizationIdForPairing = req.user?.organizationId;
      if (!organizationIdForPairing) {
        badRequest(res, 'Organization ID not found');
        return;
      }

      if (Array.isArray(requestedScopes) && splitKeyPermissions(requestedScopes).relayPatterns.length > 0) {
        badRequest(res, 'An MTP pairing holds permission names only; relay patterns do not apply to it');
        return;
      }

      const issued = await mtpPairingService.issuePairing(organizationIdForPairing, {
        name,
        description,
        scopes: Array.isArray(requestedScopes) && requestedScopes.length > 0 ? requestedScopes : undefined,
        createdBy: req.user?.userId,
      });

      await audit.done('success', { targetId: issued.id, changesAfter: { key_id: issued.id, key_prefix: issued.keyPrefix } });
      const item = await readKeyItem(issued.id, organizationIdForPairing);
      // Full key - shown only once!
      created(res, { ...item, key: issued.key });
      return;
    }

    if (!requestedScopes || !Array.isArray(requestedScopes)) {
      badRequest(res, 'scopes must be a list');
      return;
    }

    if (keyType === 'vendor' && !vendorConfig) {
      badRequest(res, 'Vendor configuration is required for vendor keys');
      return;
    }

    const organizationId = req.user?.organizationId;
    const createdBy = req.user?.userId;

    if (!organizationId) {
      badRequest(res, 'Organization ID not found');
      return;
    }

    const { key, hash, prefix } = generateApiKey();

    let expiresAt = null;
    if (expiresInDays && expiresInDays > 0) {
      expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + expiresInDays);
    }

    // Insert into database (the key, then its Helios details)
    const { scopes, relayPatterns } = splitKeyPermissions(requestedScopes);
    const createdKey = await db.inTransaction(async () => {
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
        RETURNING id, key_prefix, expires_at`,
        [
          organizationId,
          name,
          description,
          toStoredKeyType(keyType),
          hash,
          prefix,
          scopes,
          expiresAt,
          createdBy,
          allowedIpsParam(allowedIps),
        ]
      );
      await writeKeyDetails(inserted.rows[0].id, { serviceConfig, vendorConfig, rateLimitConfig, relayPatterns });
      return inserted.rows[0] as { id: string; key_prefix: string; expires_at: unknown };
    });

    logger.info('API key created', {
      keyId: createdKey.id,
      keyName: name,
      keyType,
      organizationId,
      createdBy,
    });

    await audit.done('success', {
      targetId: createdKey.id,
      changesAfter: { key_id: createdKey.id, key_prefix: createdKey.key_prefix, expires_at: createdKey.expires_at },
    });

    // Full key - shown only once!
    const item = await readKeyItem(createdKey.id, organizationId);
    created(res, { ...item, key });
  } catch (error: any) {
    if (answeredKeyWriteRefusal(res, error)) return;
    logger.error('Failed to create API key', { error: error.message, stack: error.stack });
    serverError(res, 'Failed to create API key');
  }
});

/**
 * @openapi
 * /organization/api-keys:
 *   get:
 *     summary: List API keys
 *     description: |
 *       Core's key items, newest first, paged with `limit` and `cursor`.
 *       Status, type, relay patterns and configuration are on /details.
 *     tags: [API Keys]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [active, expired, revoked]
 *       - in: query
 *         name: key_type
 *         schema:
 *           type: string
 *           enum: [service, vendor]
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "{ data: [apiKey], next_cursor }"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('api_keys:read'), refuseOldNames, async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      badRequest(res, 'Organization ID not found');
      return;
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const { status, key_type: keyType } = req.query;
    let query = `SELECT ${API_KEY_ITEM_COLUMNS} FROM api_keys k WHERE k.organization_id = $1`;
    const params: any[] = [organizationId];

    if (status === 'active') {
      query += ' AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > NOW())';
    } else if (status === 'expired') {
      query += ' AND k.expires_at IS NOT NULL AND k.expires_at <= NOW()';
    } else if (status === 'revoked') {
      query += ' AND k.revoked_at IS NOT NULL';
    }

    if (keyType === 'service' || keyType === 'vendor') {
      params.push(keyType);
      query += ` AND k.key_type = $${params.length}`;
    }

    params.push(q.limit + 1, q.offset);
    query += ` ORDER BY k.created_at DESC, k.id LIMIT $${params.length - 1} OFFSET $${params.length}`;

    const result = await db.query(query, params);
    listReply(res, result.rows.map((row: any) => apiKeyItem(row, isValidScope)), q);
  } catch (error: any) {
    logger.error('Failed to list API keys', { error: error.message });
    serverError(res, 'Failed to list API keys');
  }
});

/**
 * @openapi
 * /organization/api-keys/details:
 *   get:
 *     summary: Helios's own fields of each API key
 *     description: |
 *       Beside the core list: the Helios type name, status (active,
 *       expiring_soon, expired, revoked), stored names that are not Helios
 *       permissions and stored configuration fields Helios does not read (the
 *       key is refused until re-created), relay patterns and service / vendor /
 *       rate-limit configuration.
 *     tags: [API Keys]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "{ data: [{ id, key_type, status, outdated_permissions, outdated_configuration, relay_patterns, ... }] }"
 */
router.get('/details', requirePermission('api_keys:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await db.query(
      `SELECT id, type, permissions, relay_patterns, is_active, expires_at,
              vendor_config, service_config, rate_limit_config
         FROM ${API_KEY_ROWS} ak
        WHERE organization_id = $1
        ORDER BY created_at DESC, id`,
      [req.user?.organizationId]
    );
    ok(res, result.rows.map((key: any) => ({
      id: key.id,
      key_type: key.type,
      status: keyStatus(key),
      outdated_permissions: outdatedNames(key),
      outdated_configuration: keyConfigProblems(key).map((problem) => problem.field),
      relay_patterns: key.relay_patterns ?? [],
      vendor_config: key.vendor_config ?? null,
      service_config: key.service_config ?? null,
      rate_limit_config: key.rate_limit_config ?? null,
    })));
  } catch (error: any) {
    logger.error('Failed to list API key details', { error: error.message });
    serverError(res, 'Failed to list API keys');
  }
});

/**
 * @openapi
 * /organization/api-keys/{id}:
 *   get:
 *     summary: Get an API key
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
 *     responses:
 *       200:
 *         description: "{ data: apiKey }"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id', requirePermission('api_keys:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const item = await readKeyItem(req.params.id!, req.user?.organizationId);
    if (!item) {
      notFound(res, 'API key not found');
      return;
    }
    ok(res, item);
  } catch (error: any) {
    logger.error('Failed to get API key', { error: error.message });
    serverError(res, 'Failed to get API key');
  }
});

/**
 * @openapi
 * /organization/api-keys/{id}:
 *   patch:
 *     summary: Update an API key
 *     description: |
 *       Change a key's scopes, expiry, allowed addresses or rate-limit
 *       configuration. A scope that is neither a Helios permission name
 *       nor a relay match pattern is refused with 400 `invalid_scope`.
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
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               scopes:
 *                 type: array
 *                 items:
 *                   type: string
 *               expires_at:
 *                 type: string
 *                 format: date-time
 *               allowed_ips:
 *                 type: array
 *                 items:
 *                   type: string
 *               rate_limit_config:
 *                 type: object
 *     responses:
 *       200:
 *         description: "{ data: apiKey }"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.patch('/:id', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response): Promise<void> => {
  try {
    if (!configsAcceptable(res, req.body)) return;
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const { scopes: requestedScopes, expires_at: expiresAt, allowed_ips: allowedIps, rate_limit_config: rateLimitConfig } = req.body;

    if (requestedScopes !== undefined && !scopesAcceptable(res, requestedScopes)) return;

    if (requestedScopes === undefined && expiresAt === undefined && allowedIps === undefined && rateLimitConfig === undefined) {
      badRequest(res, 'No updates provided');
      return;
    }

    const existing = await db.query(
      `SELECT id, type, service_config, vendor_config, rate_limit_config, relay_patterns
         FROM ${API_KEY_ROWS} ak
        WHERE id = $1 AND organization_id = $2`,
      [id, organizationId]
    );
    if (existing.rows.length === 0) {
      notFound(res, 'API key not found');
      return;
    }
    const current = existing.rows[0];

    await db.inTransaction(async () => {
      const updates: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;
      const split = requestedScopes !== undefined ? splitKeyPermissions(requestedScopes) : null;

      if (split) {
        updates.push(`scopes = $${paramIndex++}`);
        values.push(split.scopes);
      }

      if (expiresAt !== undefined) {
        updates.push(`expires_at = $${paramIndex++}`);
        values.push(expiresAt);
      }

      if (allowedIps !== undefined) {
        updates.push(`allowed_ips = $${paramIndex++}::inet[]::cidr[]`);
        values.push(allowedIpsParam(allowedIps));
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
    });

    const item = await readKeyItem(id!, organizationId);
    if (!item) {
      notFound(res, 'API key not found');
      return;
    }

    logger.info('API key updated', {
      keyId: id,
      updates: Object.keys(req.body),
    });

    ok(res, item);
  } catch (error: any) {
    if (answeredKeyWriteRefusal(res, error)) return;
    logger.error('Failed to update API key', { error: error.message });
    serverError(res, 'Failed to update API key');
  }
});

/**
 * @openapi
 * /organization/api-keys/{id}:
 *   delete:
 *     summary: Revoke an API key
 *     description: |
 *       Revokes the key; it stays listed, revoked. Revoking a key already
 *       revoked changes nothing. An MTP pairing is revoked authoritatively.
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
 *     responses:
 *       200:
 *         description: "{ data: apiKey }, revoked"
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
      notFound(res, 'API key not found');
      return;
    }

    // Recorded before the key is revoked; refused when it cannot be.
    const audit = await beginAudit(req, {
      action: AuditActions.API_KEY_REVOKE,
      targetType: 'api_key',
      targetId: id,
      targetIdentifier: typeCheck.rows[0].name,
      changesBefore: { key_type: typeCheck.rows[0].type },
    });
    if (!audit) {
      serverError(res, AUDIT_REFUSAL);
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
      } else {
        await audit.done('success', { changesAfter: { revoked: true } });
        logger.info('MTP pairing key revoked via api-keys route', {
          keyId: id,
          keyName: revoked.name,
        });
      }
      ok(res, await readKeyItem(id!, organizationId));
      return;
    }

    // Revoking sets revoked_at once; a key already revoked stays as it was.
    const revokedRows = await db.query(
      `UPDATE api_keys
       SET revoked_at = now(), revoked_by = $3, revoked_reason = 'Revoked by an administrator'
       WHERE id = $1 AND organization_id = $2 AND revoked_at IS NULL`,
      [id, organizationId, req.user?.userId ?? null]
    );
    await audit.done('success', { changesAfter: revokedRows.rowCount ? { revoked: true } : { already_revoked: true } });

    logger.info('API key revoked', {
      keyId: id,
      keyName: typeCheck.rows[0].name,
    });

    ok(res, await readKeyItem(id!, organizationId));
  } catch (error: any) {
    logger.error('Failed to revoke API key', { error: error.message });
    serverError(res, 'Failed to revoke API key');
  }
});

/**
 * @openapi
 * /organization/api-keys/{id}/renew:
 *   post:
 *     summary: Renew an API key
 *     description: |
 *       Revokes the key and issues a new one with the same scopes and
 *       settings. A key holding names Helios no longer has is not renewed
 *       (409 `outdated_permissions`, or `outdated_configuration` for its
 *       configuration): create a new key.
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
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               expires_in_days:
 *                 type: integer
 *     responses:
 *       201:
 *         description: "`{ data }`: the new key's item with the full `key`, shown once"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.post('/:id/renew', requirePermission('admin:full'), refuseOldNames, async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const { expires_in_days: expiresInDays } = req.body;

    const existing = await db.query(
      `SELECT * FROM ${API_KEY_ROWS} ak WHERE id = $1 AND organization_id = $2`,
      [id, organizationId]
    );

    if (existing.rows.length === 0) {
      notFound(res, 'API key not found');
      return;
    }

    const oldKey = existing.rows[0];

    // A renewal copies the key's permissions. A key holding names Helios no
    // longer has is not renewed into a new key that would be refused too: it
    // must be created again with the current names.
    const outdated = outdatedNames(oldKey);
    if (outdated.length > 0) {
      fail(res, 409, 'outdated_permissions',
        'This key holds permission names Helios no longer has, so it cannot be renewed. Create a new key with the current names.',
        { outdated_permissions: outdated });
      return;
    }
    // Nor is its configuration copied unless every field of it is read.
    const outdatedConfiguration = keyConfigProblems(oldKey).map((problem) => problem.field);
    if (outdatedConfiguration.length > 0) {
      fail(res, 409, 'outdated_configuration',
        'This key holds configuration fields Helios does not read, so it cannot be renewed. Create a new key.',
        { outdated_configuration: outdatedConfiguration });
      return;
    }

    const { key, hash, prefix } = generateApiKey();

    let expiresAt = null;
    if (expiresInDays && expiresInDays > 0) {
      expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + expiresInDays);
    }

    const renewed = splitKeyPermissions(oldKey.permissions);

    const newKey = await db.inTransaction(async () => {
      await db.query(
        `UPDATE api_keys
            SET revoked_at = now(), revoked_by = $2, revoked_reason = 'Renewed'
          WHERE id = $1 AND revoked_at IS NULL`,
        [id, req.user?.userId ?? null]
      );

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
        RETURNING id, name`,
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

      return inserted.rows[0] as { id: string; name: string };
    });

    logger.info('API key renewed', {
      oldKeyId: id,
      newKeyId: newKey.id,
      keyName: newKey.name,
    });

    // Full key - shown only once!
    const item = await readKeyItem(newKey.id, organizationId);
    created(res, { ...item, key });
  } catch (error: any) {
    if (answeredKeyWriteRefusal(res, error)) return;
    logger.error('Failed to renew API key', { error: error.message });
    serverError(res, 'Failed to renew API key');
  }
});

/**
 * @openapi
 * /organization/api-keys/{id}/usage:
 *   get:
 *     summary: API key usage
 *     description: The key's requests, newest first, paged with `limit` and `cursor`.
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
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "{ data: [usage], next_cursor }"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/:id/usage', requirePermission('api_keys:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const organizationId = req.user?.organizationId;
    const q = readListQuery(req, res);
    if (!q) return;

    const keyCheck = await db.query(
      'SELECT id FROM api_keys WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    if (keyCheck.rows.length === 0) {
      notFound(res, 'API key not found');
      return;
    }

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
      ORDER BY created_at DESC, id
      LIMIT $2 OFFSET $3`,
      [id, q.limit + 1, q.offset]
    );

    listReply(res, result.rows, q);
  } catch (error: any) {
    logger.error('Failed to get API key usage', { error: error.message });
    serverError(res, 'Failed to get API key usage');
  }
});

export default router;
