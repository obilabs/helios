import { Request, Response, NextFunction } from 'express';
import { onMtpPath } from '../lib/mtp-surface.js';
import { setAuditActor, hasSessionCookie, BOTH_CREDENTIALS } from '../lib/audit-actor.js';
import { logger } from '../utils/logger.js';
import { hashApiKey, validateApiKeyFormat, outdatedKeyPermissions, grantedKeyPermissions, ipAllowed, API_KEY_ROWS } from '../utils/apiKey.js';
import { db } from '../database/connection.js';
import { fail } from '../lib/api-reply.js';
import { keyConfigProblems } from '../lib/api-key-config.js';

// Extend Express Request type to include API key context
declare global {
  namespace Express {
    interface Request {
      apiKey?: {
        id: string;
        name: string;
        type: 'service' | 'vendor' | 'helios-mtp-pairing';
        organizationId: string;
        permissions: string[];
        vendorConfig?: any;
        serviceConfig?: any;
      };
      actorContext?: {
        type: string;
        name: string;
        email: string;
        id?: string;
        clientReference?: string;
      };
      organizationId?: string;
    }
  }
}

/**
 * The request is on the MTP surface (/api/v1/mtp/*), whose wire contract is
 * frozen. Case-insensitive, as Express routing is: /api/v1/MTP/poll reaches
 * the MTP router, so it is on the surface too. The one definition: the
 * refusal bodies and the pairing-key branch both use it.
 */
export function onMtpSurface(req: Pick<Request, 'path'>): boolean {
  return onMtpPath(req.path);
}

/**
 * A refusal: core's error shape (`{ error: { code, message, details? } }`),
 * except on the MTP surface, whose frozen contract keeps the `legacy` body.
 * The status is the same either way.
 */
function refuseKey(
  req: Request, res: Response, status: number, code: string, message: string,
  legacy: Record<string, unknown>, details?: unknown,
): void {
  if (onMtpSurface(req)) {
    res.status(status).json(legacy);
    return;
  }
  fail(res, status, code, message, details);
}

/**
 * API Key Authentication Middleware
 *
 * Authenticates requests using X-API-Key header.
 * Supports two key types:
 * - Service keys: For automation, no actor required
 * - Vendor keys: For human operators, REQUIRES actor attribution
 *
 * Authentication flow:
 * 1. Extract API key from X-API-Key header
 * 2. Validate key format
 * 3. Hash and lookup in database
 * 4. Check expiration, active status
 * 5. Check allowed addresses (allowed_ips: addresses or CIDR ranges, if configured)
 * 6. For vendor keys: Enforce actor headers
 * 7. Validate against pre-approved actors (if configured)
 * 8. Update last_used_at timestamp
 * 9. Attach key and actor context to request
 */
export const authenticateApiKey = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const apiKeyHeader = req.headers['x-api-key'] as string;

  // If no API key provided, skip API key auth (the session routes check the cookie)
  if (!apiKeyHeader) {
    return next();
  }

  // One credential per request: a key sent with a session cookie is refused
  // before either is used, so the request has one actor in the audit log.
  if (hasSessionCookie(req)) {
    refuseKey(req, res, 400, 'two_credentials', BOTH_CREDENTIALS.message, BOTH_CREDENTIALS);
    return;
  }

  try {
    // Validate format
    if (!validateApiKeyFormat(apiKeyHeader)) {
      refuseKey(req, res, 401, 'api_key_invalid', 'API key must be in format: helios_{env}_{random}', {
        success: false,
        error: 'Invalid API key format',
        message: 'API key must be in format: helios_{env}_{random}',
      });
      return;
    }

    // Hash the key
    const keyHash = hashApiKey(apiKeyHeader);

    // Lookup key in database
    const result = await db.query(
      `SELECT
        id,
        organization_id,
        name,
        type,
        permissions,
        scopes,
        relay_patterns,
        expires_at,
        is_active,
        vendor_config,
        service_config,
        rate_limit_config,
        ip_whitelist
      FROM ${API_KEY_ROWS} ak
      WHERE key_hash = $1`,
      [keyHash]
    );

    if (result.rows.length === 0) {
      // Never log any part of a presented key.
      logger.warn('API key authentication failed: key not found', {
        keyLength: apiKeyHeader.length
      });
      refuseKey(req, res, 401, 'api_key_invalid', 'The provided API key is invalid.', {
        success: false,
        error: 'Invalid API key',
        message: 'The provided API key is invalid',
      });
      return;
    }

    const key = result.rows[0];

    // MTP pairing keys (type 'helios-mtp-pairing') are NOT general API keys.
    // They are only meaningful on the /api/v1/mtp/* surface, where the
    // dedicated MTP middleware (middleware/mtp-auth.ts) enforces the pairing
    // gates (single-use bind, 15-min window, authoritative revocation).
    // Refuse them everywhere else; on /mtp paths, defer to the MTP middleware
    // so a revoked pairing gets the authoritative revoked signal rather than
    // this middleware's generic 401. (OpenSpec: mtp-integration)
    if (key.type === 'helios-mtp-pairing') {
      if (!onMtpSurface(req)) {
        logger.warn('MTP pairing key used outside the MTP surface', {
          keyId: key.id,
          keyName: key.name,
          path: req.path,
        });
        fail(res, 403, 'wrong_key_type', 'MTP pairing keys are only valid on /api/v1/mtp/* endpoints.');
        return;
      }
      // Let the MTP surface's own auth middleware handle this key.
      return next();
    }

    // Check if key is active
    if (!key.is_active) {
      logger.warn('API key authentication failed: key is revoked', {
        keyId: key.id,
        keyName: key.name
      });
      refuseKey(req, res, 401, 'api_key_revoked', 'This API key has been revoked.', { // vocabulary-allow: an error code
        success: false,
        error: 'API key revoked',
        message: 'This API key has been revoked',
      });
      return;
    }

    // Check expiration
    if (key.expires_at && new Date(key.expires_at) < new Date()) {
      logger.warn('API key authentication failed: key expired', {
        keyId: key.id,
        keyName: key.name,
        expiresAt: key.expires_at
      });
      refuseKey(req, res, 401, 'api_key_expired', 'This API key has expired.', {
        success: false,
        error: 'API key expired',
        message: 'This API key has expired',
        expiresAt: key.expires_at,
      }, { expires_at: new Date(key.expires_at).toISOString() });
      return;
    }

    // A key holding a permission name Helios no longer has was made before
    // the names changed. Refuse it with a clear reason instead of letting it
    // fail quietly on each route: it must be revoked and issued again.
    const outdated = outdatedKeyPermissions(key.permissions);
    if (outdated.length > 0) {
      logger.warn('API key refused: holds outdated permission names', {
        keyId: key.id,
        outdatedCount: outdated.length,
      });
      const message =
        'This API key holds permission names Helios no longer has. Revoke it and issue a new key with the current names.';
      refuseKey(req, res, 403, 'outdated_permissions', message, {
        success: false,
        error: 'API key must be re-issued',
        kind: 'outdated_permissions',
        message,
        outdatedPermissions: outdated,
      }, { outdated_permissions: outdated });
      return;
    }

    // The same for its configuration: every stored field must be one Helios
    // reads, with a value it can use (lib/api-key-config.ts).
    const outdatedConfiguration = keyConfigProblems(key).map((problem) => problem.field);
    if (outdatedConfiguration.length > 0) {
      logger.warn('API key refused: holds configuration fields that are not read', {
        keyId: key.id,
        outdatedCount: outdatedConfiguration.length,
      });
      const message = 'This API key holds configuration fields Helios does not read. Revoke it and issue a new key.';
      refuseKey(req, res, 403, 'outdated_configuration', message, {
        success: false,
        error: 'API key must be re-issued',
        kind: 'outdated_configuration',
        message,
      }, { outdated_configuration: outdatedConfiguration });
      return;
    }

    // Check allowed addresses (if configured): a request from outside every
    // listed address or CIDR range is refused.
    if (key.ip_whitelist && Array.isArray(key.ip_whitelist) && key.ip_whitelist.length > 0) {
      const clientIp = req.ip || req.socket?.remoteAddress || '';
      if (!ipAllowed(clientIp, key.ip_whitelist)) {
        logger.warn('API key authentication failed: IP not whitelisted', {
          keyId: key.id,
          keyName: key.name,
          clientIp,
          whitelist: key.ip_whitelist
        });
        refuseKey(req, res, 403, 'address_not_allowed', 'Your IP address is not authorized to use this API key.', {
          success: false,
          error: 'IP not whitelisted',
          message: 'Your IP address is not authorized to use this API key',
        });
        return;
      }
    }

    // Vendor key: Enforce actor attribution
    if (key.type === 'vendor') {
      const actorName = req.headers['x-actor-name'] as string;
      const actorEmail = req.headers['x-actor-email'] as string;

      // Check if actor headers are required (default: true for vendor keys)
      const requiresActor = key.vendor_config?.requires_actor !== false;

      if (requiresActor && (!actorName || !actorEmail)) {
        logger.warn('API key authentication failed: actor headers missing', {
          keyId: key.id,
          keyName: key.name,
          hasActorName: !!actorName,
          hasActorEmail: !!actorEmail
        });
        refuseKey(req, res, 400, 'actor_required', 'Vendor API keys require X-Actor-Name and X-Actor-Email headers.', {
          success: false,
          error: 'Actor information required',
          message: 'Vendor API keys require X-Actor-Name and X-Actor-Email headers',
          requiredHeaders: ['X-Actor-Name', 'X-Actor-Email'],
          optionalHeaders: ['X-Actor-ID', 'X-Client-Reference'],
        }, {
          required_headers: ['X-Actor-Name', 'X-Actor-Email'],
          optional_headers: ['X-Actor-ID', 'X-Client-Reference'],
        });
        return;
      }

      // Validate against pre-approved actors (if configured)
      if (key.vendor_config?.allowed_actors) {
        const allowedActors: string[] = key.vendor_config.allowed_actors;
        if (!allowedActors.includes(actorEmail)) {
          logger.warn('API key authentication failed: actor not pre-approved', {
            keyId: key.id,
            keyName: key.name,
            actorEmail,
            allowedActors
          });
          refuseKey(req, res, 403, 'actor_not_allowed', 'This user is not authorized to use this API key.', {
            success: false,
            error: 'Actor not pre-approved',
            message: 'This user is not authorized to use this API key',
          });
          return;
        }
      }

      // Attach actor context to request
      req.actorContext = {
        type: (req.headers['x-actor-type'] as string) || 'human',
        name: actorName,
        email: actorEmail,
        id: req.headers['x-actor-id'] as string,
        clientReference: req.headers['x-client-reference'] as string,
      };
    }

    // Update last_used_at timestamp (async, don't wait)
    db.query(
      'UPDATE api_keys SET last_used_at = NOW() WHERE id = $1',
      [key.id]
    ).catch((error) => {
      logger.error('Failed to update API key last_used_at', {
        keyId: key.id,
        error: error.message
      });
    });

    // Attach API key context to request
    req.apiKey = {
      id: key.id,
      name: key.name,
      type: key.type,
      organizationId: key.organization_id,
      // Only Helios permission names and relay patterns: a stored name that is
      // not a permission grants nothing (the key was refused above anyway).
      permissions: grantedKeyPermissions(key.scopes, key.relay_patterns),
      vendorConfig: key.vendor_config,
      serviceConfig: key.service_config,
    };

    // Also set organizationId for compatibility with existing code
    req.organizationId = key.organization_id;

    // The key authorised this request. A vendor key is a provider, with the
    // person the vendor reported (X-Actor-*, read above for vendor keys only);
    // any other key is itself.
    setAuditActor(req, key.type === 'vendor'
      ? {
          actorType: 'provider',
          actorId: key.id,
          actorEmail: req.actorContext?.email || undefined,
          context: {
            key_type: 'vendor',
            reported_name: req.actorContext?.name || undefined,
            ticket_reference: req.actorContext?.clientReference || undefined,
          },
        }
      : { actorType: 'api_key', actorId: key.id, context: { key_type: key.type || 'service' } });

    logger.info('API key authentication successful', {
      keyId: key.id,
      keyName: key.name,
      type: key.type,
      organizationId: key.organization_id,
      hasActor: !!req.actorContext
    });

    next();
  } catch (error: any) {
    logger.error('API key authentication error', { error: error.message, stack: error.stack });
    refuseKey(req, res, 500, 'internal_error', 'An error occurred during API key authentication.', {
      success: false,
      error: 'Authentication error',
      message: 'An error occurred during API key authentication',
    });
  }
};
