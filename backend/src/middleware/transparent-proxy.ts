/**
 * Transparent Proxy Middleware
 *
 * Proxies Google Workspace API calls through Helios for:
 * - Full audit trail
 * - Actor attribution (user/service/vendor)
 * - Intelligent sync to Helios database
 *
 * Usage:
 *   User calls: POST /api/google/admin/directory/v1/users
 *   Helios proxies to: https://admin.googleapis.com/admin/directory/v1/users
 *   Result: Google's response + audit log + DB sync
 */

import { checkProxyTargets, proxyActor } from '../lib/account-guard.js';
import { Router, Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from './auth.js';
import { decodeServiceAccountKey } from '../services/gw-credentials.js';
import { telemetryService } from '../services/telemetry.service.js';
import { googleScopesForPath } from '../config/google-scopes.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
// Record/replay seam for the two outbound Google calls below. In production
// (and any test that does not opt in) this is a straight passthrough to axios —
// no behavior change. Tests activate replay via useGoogleReplay(); setting
// HELIOS_GOOGLE_RECORD=1 captures sanitized fixtures. See testing/google-replay.ts.
import { googleHttp } from '../testing/google-replay.js';
import {
  enforceRelayAuthorization,
  isRelayEnforcing,
  type RelayAuditRecord,
} from '../services/relay/enforce.js';
import { errorKind } from '../utils/log-safe.js';
import { requireProxyAdmin } from './proxy-admin-gate.js';
import { directResourceKey, isDeletedListing, proxyPathTarget, proxyRefusedShape } from './proxy-paths.js';
import { redactSensitiveData } from '../lib/audit-redaction.js';
import { hasPermission } from '../utils/apiKey.js';
import { deletePerson, setPlatformState, updatePerson, type PersonFields } from '../lib/person-store.js';
import { forgetRequestAccess } from '../lib/session-gate.js';
import { addGroupMember, deleteGroup, isSystemProviderGroup, proxiedGroupKey, googleMemberRole, peopleByEmail, removeGroupMember, requestContext, upsertExternalGroup, type GroupChangeContext } from '../lib/group-members.js';
import { linkDirectoryAccount } from '../lib/directory-link.js';

// Extend Express Request type for API keys
// Note: The base user type is declared in auth.ts with isAdmin/isEmployee flags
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
    }
  }
}

export const transparentProxyRouter = Router();

// ===== INTERFACES =====

interface ProxyRequest {
  method: string;
  path: string;
  body: any;
  query: any;
  headers: any;
}

interface Actor {
  type: 'user' | 'service' | 'vendor';
  id: string;
  name: string;
  email: string;
  vendorName?: string;
  serviceName?: string;
  serviceOwner?: string;
  // Additional attribution fields
  apiKeyId?: string;
  technicianName?: string;
  technicianEmail?: string;
  ticketReference?: string;
}

interface GoogleCredentials {
  client_email: string;
  private_key: string;
  admin_email: string;
  /** The org's verified Workspace domain (gw_credentials.domain). Used to
   *  reject cross-domain impersonation — see the X-Impersonate-User gate. */
  domain: string;
}

// ===== MAIN PROXY ROUTE =====

/**
 * Combined authentication middleware for transparent proxy
 * Accepts the session cookie or an API key
 */
const combinedAuth = (req: Request, res: Response, next: NextFunction): void => {
  // If API key is set (by api-key-auth middleware), populate req.user from it
  if (req.apiKey) {
    // SECURITY: an API key carries ONLY the permissions it was issued with.
    //
    // This previously hardcoded `role: 'admin'` and `isAdmin: true` for any
    // valid key. Combined with unrestricted key issuance, that let any
    // authenticated user mint a key and obtain admin-equivalent domain-wide
    // delegation access to the customer's Google Workspace. A key must never
    // be granted more authority than it was issued with.
    const keyPermissions: string[] = Array.isArray(req.apiKey.permissions)
      ? req.apiKey.permissions
      : [];
    const keyIsAdmin = hasPermission(keyPermissions, 'admin:full');

    req.user = {
      userId: req.apiKey.id,
      email: req.actorContext?.email || 'api-key',
      role: keyIsAdmin ? 'admin' : 'service',
      organizationId: req.apiKey.organizationId,
      isAdmin: keyIsAdmin,
      isEmployee: false, // API keys are not employees (service/vendor accounts)
      keyType: req.apiKey.type,
      apiKeyId: req.apiKey.id,
      apiKeyName: req.apiKey.name,
      serviceName: req.apiKey.serviceConfig?.serviceName,
      serviceEmail: req.apiKey.serviceConfig?.serviceEmail,
      serviceOwner: req.apiKey.serviceConfig?.serviceOwner,
      vendorName: req.apiKey.vendorConfig?.vendorName,
      firstName: req.actorContext?.name?.split(' ')[0],
      lastName: req.actorContext?.name?.split(' ').slice(1).join(' ')
    };
    return next();
  }

  // Otherwise, use JWT authentication
  authenticateToken(req, res, next);
};

/** /api/google/admin/directory/v1/users → admin/directory/v1/users */
function googleApiPathOf(req: Request): string {
  return req.path.replace('/api/google/', '');
}

/**
 * The user the caller asked the proxy to act as (X-Impersonate-User), or null.
 * See step 1.5 in the handler below.
 */
function impersonationTargetOf(req: Request): string | null {
  const raw = req.headers['x-impersonate-user'];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/**
 * Start the audit row for a proxy request. Used for a request that goes on to
 * the handler and for one the administrator gate refuses, so both are recorded
 * with the same fields.
 */
function openAuditEntry(req: Request): Promise<string> {
  return createAuditLogEntry({
    organizationId: req.user?.organizationId,
    actor: extractActor(req),
    method: req.method,
    path: googleApiPathOf(req),
    body: req.body,
    query: req.query,
    impersonatedSubject: impersonationTargetOf(req)
  });
}

/**
 * Administrators only (utils/proxy-access.ts). A person who is not an
 * administrator is refused whatever the relay settings are; an API key without
 * the `admin` permission goes on only while relay rules are enforced, where its
 * issued permissions are the ceiling and the rules decide. A refusal is
 * written to the audit trail like the proxy's other refusals.
 */
const requireAdministrator = requireProxyAdmin({
  source: 'google-proxy',
  relayEnforcing: isRelayEnforcing,
  recordRefusal: async (req, reason) => {
    const auditLogId = await openAuditEntry(req);
    await updateAuditLogEntry(auditLogId, {
      status: 'failure',
      statusCode: 403,
      error: `access-denied: ${reason}`,
      duration: 0
    });
  }
});

/**
 * Catch-all route for Google Workspace API proxying
 *
 * Matches any route starting with /api/google/*
 * Examples:
 *   POST /api/google/admin/directory/v1/users
 *   GET  /api/google/admin/directory/v1/groups
 *   POST /api/google/gmail/v1/users/:userId/settings/delegates
 */
transparentProxyRouter.all('/api/google/*', combinedAuth, requireAdministrator, async (req: Request, res: Response) => {
  const startTime = Date.now();
  let auditLogId: string | null = null;

  try {
    // 1. EXTRACT GOOGLE API PATH
    const googleApiPath = googleApiPathOf(req);

    logger.info('Proxy request received', {
      method: req.method,
      path: googleApiPath,
      organizationId: req.user?.organizationId
    });

    // Track API relay call for telemetry
    // Extract API name like "admin.directory.users" or "gmail.settings.delegates"
    const apiParts = googleApiPath.split('/').filter(p => p && !p.match(/^v\d+$/));
    const apiName = apiParts.slice(0, 3).join('.');
    telemetryService.trackApiCall(apiName);

    // 1.5 PER-USER IMPERSONATION TARGET
    // The caller may ask the proxy to act AS another user (domain-wide
    // delegation `sub`) by supplying an X-Impersonate-User header. This is what
    // makes per-user Gmail/Calendar settings (forwarding, vacation, signature,
    // delegates, calendar sharing) for user X work — without it every such call
    // runs as the admin and 403s. When absent, the proxy acts as the admin,
    // exactly as before. The target's domain is validated against the org's
    // verified domain below (getGoogleCredentials), BEFORE anything is forwarded.
    const impersonateSubject = impersonationTargetOf(req);

    // 2-3. CREATE AUDIT LOG ENTRY (START), with the actor.
    // The impersonated subject is recorded on the audit row from the outset, so
    // it is captured even when the request is later rejected (cross-domain) or
    // fails — an attempted impersonation is itself audit-worthy.
    auditLogId = await openAuditEntry(req);

    // 3.5 RELAY AUTHORIZATION (OpenSpec: secure-api-relay-authorization)
    //
    // Behind the `api_relay` feature flag, OFF by default. Flag OFF =>
    // 'passthrough' for an administrator (the only caller the gate on this
    // route lets through with the flag off). Flag ON =>
    // deny-by-default: the request must match a configured allow rule, fall
    // within the caller's ceiling, and be mintable with minimal scopes. A
    // denial is returned WITHOUT forwarding anything to Google, and the
    // decision (allow or deny) is recorded to the audit trail.
    const relayVerdict = await enforceRelayAuthorization({
      organizationId: req.user?.organizationId,
      path: googleApiPath,
      method: req.method,
      contentType: req.headers['content-type'] as string | undefined,
      body: req.body,
      caller: {
        // Ceiling derives from the ACTUAL authority the caller was issued:
        // API keys carry only their issued permissions (combinedAuth), and a
        // JWT user's isAdmin comes from their real role. Non-admin callers
        // with no relay-pattern permissions can reach nothing (narrow-never-
        // widen).
        isAdmin: req.user?.isAdmin === true,
        patterns: Array.isArray(req.apiKey?.permissions) ? req.apiKey.permissions : [],
      },
    });

    if (relayVerdict.mode === 'deny') {
      logger.warn('Relay authorization denied', {
        organizationId: req.user?.organizationId,
        method: req.method,
        path: googleApiPath,
        reason: relayVerdict.reason
      });

      await updateAuditLogEntry(auditLogId, {
        status: 'failure',
        statusCode: 403,
        error: `relay-denied: ${relayVerdict.reason}`,
        relayDecision: relayVerdict.audit,
        duration: Date.now() - startTime
      });

      return res.status(403).json({
        success: false,
        error: 'Relay request denied by authorization policy',
        reason: relayVerdict.reason
      });
    }

    // 4. GET GOOGLE CREDENTIALS
    const googleCreds = await getGoogleCredentials(req.user?.organizationId);

    if (!googleCreds) {
      await updateAuditLogEntry(auditLogId, {
        status: 'failure',
        statusCode: 400,
        error: 'Google Workspace not configured',
        duration: Date.now() - startTime
      });

      return res.status(400).json({
        success: false,
        error: 'Google Workspace not configured for this organization'
      });
    }

    // 4.5 CROSS-DOMAIN IMPERSONATION GUARD (SECURITY)
    // If the caller asked to impersonate a user, that user MUST belong to one of
    // this org's own verified Workspace domains (primary OR any secondary/alias
    // domain of the same tenant). Impersonating an address outside the tenant is
    // refused OUTRIGHT — no token is minted, nothing is forwarded to Google —
    // which prevents a caller from using the org's domain-wide delegation to act
    // as someone outside the tenant. A malformed target (no parseable domain) is
    // treated the same as a mismatch.
    if (impersonateSubject) {
      const targetDomain = impersonateSubject.includes('@')
        ? impersonateSubject.split('@').pop()!.toLowerCase()
        : null;
      const orgId = req.user?.organizationId;
      const allowedDomains = orgId
        ? await getAllowedImpersonationDomains(orgId, googleCreds.domain || '')
        : new Set<string>([(googleCreds.domain || '').toLowerCase()].filter(Boolean));

      if (!targetDomain || allowedDomains.size === 0 || !allowedDomains.has(targetDomain)) {
        logger.warn('Cross-domain impersonation rejected', {
          organizationId: orgId,
          impersonateSubject,
          allowedDomains: Array.from(allowedDomains),
        });

        await updateAuditLogEntry(auditLogId, {
          status: 'failure',
          statusCode: 403,
          error: `impersonation-denied: target '${impersonateSubject}' is not in a verified domain of this workspace`,
          duration: Date.now() - startTime
        });

        return res.status(403).json({
          success: false,
          error: 'Cross-domain impersonation is not allowed',
          reason: 'The impersonation target must belong to one of this organization\'s verified Workspace domains'
        });
      }
    }

    // 4.6 TARGET RULE: the caller acts as an owner, or on an owner's account
    // named in the path, only when they are an owner themselves, and as or on
    // an administrator only when they are an owner or admin
    // (lib/account-guard.ts). An API key is held to the rule of the account
    // that made it.
    {
      // A system group (mail forwarding): its members are Helios's to change.
      const groupKey = proxiedGroupKey('google', req.method, googleApiPath);
      if (groupKey && await isSystemProviderGroup(req.user?.organizationId, 'google_workspace', groupKey)) {
        await updateAuditLogEntry(auditLogId, {
          status: 'failure',
          statusCode: 409,
          error: 'system-group',
          duration: Date.now() - startTime
        });
        return res.status(409).json({ success: false, error: 'This is a system group (mail forwarding). Its members are managed by Helios.' });
      }
      const refusedShape = proxyRefusedShape('google', req.method, googleApiPath, req.body);
      if (refusedShape) {
        await updateAuditLogEntry(auditLogId, {
          status: 'failure',
          statusCode: 400,
          error: `refused-shape: ${refusedShape}`,
          duration: Date.now() - startTime
        });
        return res.status(400).json({ success: false, error: refusedShape });
      }
      const pathTarget = proxyPathTarget('google', req.method, googleApiPath, req.body);
      if (impersonateSubject || pathTarget) {
        const actor = await proxyActor(req.user, req.apiKey?.id);
        const decision = await checkProxyTargets(actor, req.user?.organizationId, [impersonateSubject, pathTarget]);
        if (!decision.ok) {
          await updateAuditLogEntry(auditLogId, {
            status: 'failure',
            statusCode: 403,
            error: `target-denied: ${decision.code}`,
            duration: Date.now() - startTime
          });
          return res.status(403).json({ success: false, code: decision.code, error: decision.error });
        }
      }
    }

    // 5. PROXY TO GOOGLE
    // Under enforcement ('forward'), mint ONLY the scopes the matched
    // capability needs (design §6, ceiling 2). Flag off ('passthrough') =>
    // null => the legacy broad scopes, exactly as before.
    //
    // `impersonateSubject` (validated same-domain above) becomes the JWT `sub`
    // so Gmail/Calendar act as that user; null => the service account acts as
    // the admin, exactly as before.
    const googleResponse = await proxyToGoogle({
      method: req.method,
      path: googleApiPath,
      body: req.body,
      query: req.query,
      headers: req.headers
    }, googleCreds, relayVerdict.mode === 'forward' ? relayVerdict.scopes : null, impersonateSubject);

    // 6. INTELLIGENT SYNC
    await intelligentSync({
      method: req.method,
      path: googleApiPath,
      response: googleResponse,
      organizationId: req.user?.organizationId,
      body: req.body,
      actorId: req.apiKey ? null : (req.user?.userId ?? null),
      context: { ...requestContext(req), reason: 'Google Workspace API call through Helios' },
    });

    // 7. UPDATE AUDIT LOG (SUCCESS)
    // When enforcement is active, the allow decision is recorded too — every
    // decision is audited, allow and deny alike (design §12).
    await updateAuditLogEntry(auditLogId, {
      status: 'success',
      statusCode: googleResponse.status,
      responseBody: googleResponse.data,
      relayDecision: relayVerdict.mode === 'forward' ? relayVerdict.audit : undefined,
      duration: Date.now() - startTime
    });

    // 8. RETURN GOOGLE'S RESPONSE
    return res.status(googleResponse.status).json(googleResponse.data);

  } catch (error: any) {
    logger.error('Proxy request failed', {
      error: error.message,
      stack: error.stack,
      path: req.path
    });

    // Update audit log with error
    if (auditLogId) {
      await updateAuditLogEntry(auditLogId, {
        status: 'failure',
        statusCode: error.response?.status || 500,
        error: error.message,
        responseBody: error.response?.data,
        duration: Date.now() - startTime
      });
    }

    // Return error response
    // Handle both axios errors (error.response) and our custom thrown errors (error.data)
    const statusCode = error.status || error.response?.status || 500;
    const errorData = error.data || error.response?.data || {
      error: {
        code: statusCode,
        message: error.message,
        status: 'INTERNAL_ERROR'
      }
    };

    return res.status(statusCode).json(errorData);
  }
});

// ===== HELPER FUNCTIONS =====

/**
 * Extract actor information from request
 */
function extractActor(req: Request): Actor {
  const user = req.user as any; // Type assertion for API key fields

  // Service API Key
  if (user?.keyType === 'service') {
    return {
      type: 'service',
      id: user.apiKeyId || 'unknown',
      name: user.apiKeyName || 'Unknown Service',
      email: user.serviceEmail || 'service',
      serviceName: user.serviceName,
      serviceOwner: user.serviceOwner
    };
  }

  // Vendor API Key (requires X-Actor-Name and X-Actor-Email headers)
  if (user?.keyType === 'vendor') {
    return {
      type: 'vendor',
      id: user.apiKeyId || 'unknown',
      name: req.headers['x-actor-name'] as string || 'Unknown',
      email: req.headers['x-actor-email'] as string || 'unknown',
      vendorName: user.vendorName
    };
  }

  // Regular User
  return {
    type: 'user',
    id: user?.userId || 'unknown',
    name: `${user?.firstName || ''} ${user?.lastName || ''}`.trim() || req.user?.email || 'Unknown User',
    email: req.user?.email || 'unknown'
  };
}

/**
 * Allowed impersonation domains per org, cached briefly.
 *
 * The cross-domain guard must permit EVERY verified domain of the bound
 * workspace — not just the single primary stored in gw_credentials.domain — so
 * that a user on a SECONDARY/alias domain (e.g. a workspace whose primary is
 * foo.com but which also owns example.org) can be impersonated. It must still
 * REFUSE any address outside the tenant.
 *
 * The cache key includes the primary domain, so a rebind that changes the bound
 * workspace (new primary) uses a fresh key automatically — no stale allow-list
 * survives a rebind. On any live-lookup failure we fall back to the known-good
 * set (primary + Helios-tracked verified domains): fail-CLOSED, never fail-open.
 */
const impersonationDomainCache = new Map<string, { domains: Set<string>; expires: number }>();
const IMPERSONATION_DOMAIN_TTL_MS = 10 * 60 * 1000;

async function getAllowedImpersonationDomains(
  organizationId: string,
  primaryDomain: string
): Promise<Set<string>> {
  const primary = (primaryDomain || '').toLowerCase();
  const cacheKey = `${organizationId}::${primary}`;
  const now = Date.now();
  const cached = impersonationDomainCache.get(cacheKey);
  if (cached && cached.expires > now) return cached.domains;

  const domains = new Set<string>();
  if (primary) domains.add(primary);

  // 1) Domains Helios already tracks as verified (DB-only, fast).
  try {
    const r = await db.query(
      `SELECT LOWER(domain) AS domain FROM organization_domains
        WHERE organization_id = $1 AND verification_status = 'verified'`,
      [organizationId]
    );
    for (const row of r.rows) if (row.domain) domains.add(row.domain);
  } catch {
    // organization_domains is optional/may be empty — ignore and rely on 2.
  }

  // 2) Authoritative live tenant domain list (covers secondary/alias domains
  //    not yet mirrored into organization_domains). Every domain it returns is
  //    inside this customer's tenant, so allowing them is correct + secure.
  try {
    const live = await googleWorkspaceService.listGoogleWorkspaceDomains(organizationId);
    if (live?.success && Array.isArray(live.domains)) {
      for (const d of live.domains as Array<{ domainName?: string; verified?: boolean }>) {
        const name = (d?.domainName || '').toLowerCase();
        // Google marks unverified domains verified:false — do not trust those.
        if (name && d?.verified !== false) domains.add(name);
      }
    }
  } catch (e) {
    logger.warn('Impersonation-domain live lookup failed; using tracked domains only', {
      organizationId,
      error: (e as Error)?.message,
    });
  }

  impersonationDomainCache.set(cacheKey, { domains, expires: now + IMPERSONATION_DOMAIN_TTL_MS });
  return domains;
}

/** Test-only: clear the impersonation-domain allow-list cache between cases. */
export function __resetImpersonationDomainCache(): void {
  impersonationDomainCache.clear();
}

/**
 * Get Google Workspace credentials for organization
 */
async function getGoogleCredentials(organizationId?: string): Promise<GoogleCredentials | null> {
  if (!organizationId) {
    return null;
  }

  try {
    const result = await db.query(
      'SELECT service_account_key, admin_email, domain FROM gw_credentials WHERE organization_id = $1',
      [organizationId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    const serviceAccountKey = decodeServiceAccountKey(result.rows[0].service_account_key);

    return {
      client_email: serviceAccountKey.client_email,
      private_key: serviceAccountKey.private_key,
      admin_email: result.rows[0].admin_email,
      domain: result.rows[0].domain
    };
  } catch (error) {
    logger.error('Failed to get Google credentials', { organizationId, error: errorKind(error) });
    return null;
  }
}

/**
 * Map a Google API request PATH (e.g. "gmail/v1/users/me/settings/forwarding")
 * to the correct Google API HOST. Google splits its APIs across hostnames:
 * Admin SDK (directory / datatransfer / reports) on admin.googleapis.com, Gmail
 * on gmail.googleapis.com, Calendar & Drive on www.googleapis.com, Licensing on
 * licensing.googleapis.com. The proxy is otherwise generic — no per-endpoint
 * code — so routing the host by path is what lets every API family work.
 */
function googleHostForPath(path: string): string {
  const p = String(path || '').replace(/^\/+/, '');
  if (p.startsWith('gmail/')) return 'https://gmail.googleapis.com';
  if (p.startsWith('calendar/')) return 'https://www.googleapis.com';
  if (p.startsWith('drive/')) return 'https://www.googleapis.com';
  if (p.startsWith('apps/licensing/') || p.startsWith('licensing/')) return 'https://licensing.googleapis.com';
  // admin/directory, admin/datatransfer, admin/reports, and anything else
  return 'https://admin.googleapis.com';
}

/**
 * Proxy request to Google Admin SDK
 * Uses Google SDK clients directly to avoid JWT scope/audience bugs
 *
 * `scopes`: the OAuth scopes to mint. `null` = per-call minting from the path
 * (config/google-scopes.ts googleScopesForPath, relay flag off). Under
 * enforcement the caller passes the minimal scopes selected for the matched
 * capability. Nothing mints the full contract list unless the path is unknown.
 *
 * `subject`: the user to impersonate via domain-wide delegation (the JWT `sub`).
 * When omitted, the service account acts as the org admin (`admin_email`) — the
 * legacy behavior. Per-user Gmail/Calendar settings for a DIFFERENT user require
 * `sub` to be that user, which the caller supplies (validated same-domain first).
 */
async function proxyToGoogle(
  proxyRequest: ProxyRequest,
  credentials: GoogleCredentials,
  scopes: string[] | null = null,
  subject?: string | null
): Promise<{ status: number; data: any; headers: any }> {

  // Use manual JWT token generation to avoid Google Auth Library bugs
  // Build JWT manually and exchange for access token
  const impersonatedSubject = subject || credentials.admin_email;
  let mintScopes = scopes;
  if (!mintScopes) {
    const selected = googleScopesForPath(proxyRequest.method, proxyRequest.path);
    mintScopes = selected.scopes;
    if (selected.fellBack) {
      logger.warn('Google scope map has no entry for this path; minting the frozen contract', {
        method: proxyRequest.method,
        path: proxyRequest.path
      });
    }
  }
  const now = Math.floor(Date.now() / 1000);
  const jwtPayload = {
    iss: credentials.client_email,
    scope: mintScopes.join(' '),
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now,
    sub: impersonatedSubject
  };

  const signedJWT = jwt.sign(jwtPayload, credentials.private_key, {
    algorithm: 'RS256'
  });

  logger.info('JWT signed', {
    subject: impersonatedSubject,
    scopes: jwtPayload.scope
  });

  // Exchange JWT for access token (via the record/replay seam)
  const tokenResponse = await googleHttp.post('https://oauth2.googleapis.com/token', {
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: signedJWT
  });

  const accessToken = tokenResponse.data.access_token;

  if (!accessToken) {
    throw new Error('Failed to obtain access token from Google');
  }

  logger.info('Access token obtained', {
    hasToken: !!accessToken,
    expiresIn: tokenResponse.data.expires_in
  });

  // Build URL — route to the correct Google API host by path (see googleHostForPath)
  const baseUrl = googleHostForPath(proxyRequest.path);
  const url = `${baseUrl}/${proxyRequest.path}`;

  logger.info('Proxying to Google API', {
    host: baseUrl,
    method: proxyRequest.method,
    url,
    hasBody: !!proxyRequest.body,
    hasQuery: !!proxyRequest.query && Object.keys(proxyRequest.query).length > 0
  });

  // Use axios with Bearer token to avoid SDK bugs
  try {
    const requestConfig: any = {
      method: proxyRequest.method,
      url: url,
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      }
    };

    // Add query parameters
    if (proxyRequest.query && Object.keys(proxyRequest.query).length > 0) {
      requestConfig.params = proxyRequest.query;
    }

    // Add body for POST/PUT/PATCH
    if (['POST', 'PUT', 'PATCH'].includes(proxyRequest.method.toUpperCase()) && proxyRequest.body) {
      requestConfig.data = proxyRequest.body;
    }

    logger.info('Axios request config', {
      method: requestConfig.method,
      url: requestConfig.url,
      hasParams: !!requestConfig.params,
      hasData: !!requestConfig.data
    });

    const response = await googleHttp(requestConfig);

    logger.info('Google API request successful', {
      status: response.status,
      hasData: !!response.data
    });

    return {
      status: response.status,
      data: response.data,
      headers: response.headers
    };

  } catch (error: any) {
    logger.error('Google API request failed', {
      path: proxyRequest.path,
      method: proxyRequest.method,
      error: error.message,
      status: error.response?.status,
      statusText: error.response?.statusText,
      data: error.response?.data
    });

    throw {
      status: error.response?.status || 500,
      message: error.message,
      data: error.response?.data
    };
  }
}

/**
 * Create audit log entry for proxy request
 */
async function createAuditLogEntry(params: {
  organizationId?: string;
  actor: Actor;
  method: string;
  path: string;
  body: any;
  query: any;
  /** The user impersonated via X-Impersonate-User, if any (recorded for audit). */
  impersonatedSubject?: string | null;
}): Promise<string> {
  // Determine user_id, actor_id, and actor_type based on actor type
  let userId = null;
  let actorId = null;
  let actorType: 'internal' | 'service' | 'vendor' = 'internal';

  if (params.actor.type === 'user') {
    // For regular users, set both user_id and actor_id to the user's UUID
    userId = params.actor.id;
    actorId = params.actor.id;
    actorType = 'internal';
  } else if (params.actor.type === 'service') {
    actorType = 'service';
  } else if (params.actor.type === 'vendor') {
    actorType = 'vendor';
  }

  const result = await db.query(`
    INSERT INTO activity_logs (
      organization_id,
      user_id,
      actor_id,
      action,
      resource_type,
      resource_id,
      description,
      metadata,
      ip_address,
      user_agent,
      actor_type,
      api_key_id,
      api_key_name,
      vendor_name,
      vendor_technician_name,
      vendor_technician_email,
      ticket_reference,
      service_name,
      service_owner,
      result,
      created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, NOW())
    RETURNING id
  `, [
    params.organizationId,
    userId,
    actorId,
    `google_api.${params.method.toLowerCase()}`,
    'google_api',
    params.path,
    `${params.method} ${params.path} via ${params.actor.type} (${params.actor.name})` +
      (params.impersonatedSubject ? ` impersonating ${params.impersonatedSubject}` : ''),
    JSON.stringify({
      method: params.method,
      path: params.path,
      // Stored copies pass through the shared redaction: a password sent to Google is never kept.
      body: redactSensitiveData(params.body),
      query: redactSensitiveData(params.query),
      status: 'in_progress',
      // Records WHO the proxy was asked to act as (domain-wide delegation `sub`).
      // Reuses the existing metadata jsonb column — no new table/column.
      ...(params.impersonatedSubject ? { impersonatedSubject: params.impersonatedSubject } : {})
    }),
    null, // IP address (can be extracted from req if needed)
    null, // User agent
    actorType,
    params.actor.apiKeyId || null,
    params.actor.name || null,
    params.actor.vendorName || null,
    params.actor.technicianName || null,
    params.actor.technicianEmail || null,
    params.actor.ticketReference || null,
    params.actor.serviceName || null,
    params.actor.serviceOwner || null,
    'success' // Default to success, will be updated on completion
  ]);

  return result.rows[0].id;
}

/**
 * Update audit log entry with results
 */
async function updateAuditLogEntry(
  auditLogId: string,
  update: {
    status: 'success' | 'failure';
    statusCode: number;
    responseBody?: any;
    error?: string;
    duration: number;
    /** Relay authorization decision (allow or deny) when enforcement ran. */
    relayDecision?: RelayAuditRecord;
  }
): Promise<void> {
  await db.query(`
    UPDATE activity_logs
    SET
      metadata = metadata || $1::jsonb,
      result = $3,
      created_at = created_at
    WHERE id = $2
  `, [
    JSON.stringify({
      status: update.status,
      statusCode: update.statusCode,
      responseBody: update.responseBody ? JSON.stringify(redactSensitiveData(update.responseBody)).substring(0, 5000) : null, // Limit size
      error: redactSensitiveData(update.error),
      durationMs: update.duration,
      completedAt: new Date().toISOString(),
      ...(update.relayDecision ? { relayDecision: update.relayDecision } : {})
    }),
    auditLogId,
    update.status // Update the result column with success/failure
  ]);
}

/**
 * Intelligent sync - update Helios DB based on proxied request
 */
async function intelligentSync(params: {
  method: string;
  path: string;
  response: any;
  organizationId?: string;
  body?: any;
  actorId?: string | null;
  context?: GroupChangeContext;
}): Promise<void> {
  if (!params.organizationId) {
    return;
  }

  // Only a call Google accepted changes anything. A refused delete must not be
  // recorded as a deletion.
  const status = Number(params.response?.status);
  if (Number.isFinite(status) && (status < 200 || status >= 300)) {
    return;
  }

  // Identify resource type from path
  const resourceType = identifyResourceType(params.path);

  if (!resourceType) {
    // Not a resource we sync (e.g., calendar, drive)
    logger.debug('Skipping sync for non-tracked resource', { path: params.path });
    return;
  }

  try {
    switch (resourceType) {
      case 'users':
        await syncUserResource(params);
        break;
      case 'groups':
        await syncGroupResource(params);
        break;
      case 'orgunits':
        await syncOrgUnitResource(params);
        break;
      default:
        logger.debug('No sync handler for resource type', { resourceType });
    }
  } catch (error: any) {
    logger.error('Intelligent sync failed', {
      resourceType,
      error: error.message,
      path: params.path
    });
    // Don't throw - sync failures shouldn't break the proxy
  }
}

/**
 * Identify resource type from API path
 */
function identifyResourceType(path: string): string | null {
  const pathLower = path.toLowerCase();

  if (pathLower.includes('admin/directory/v1/users')) return 'users';
  if (pathLower.includes('admin/directory/v1/groups')) return 'groups';
  if (pathLower.includes('admin/directory/v1/orgunits')) return 'orgunits';

  return null;
}

/**
 * Sync user resource changes to Helios DB
 */
async function syncUserResource(params: {
  method: string;
  path: string;
  response: any;
  organizationId?: string;
}): Promise<void> {
  const method = params.method.toUpperCase();
  const responseData = params.response.data;

  if (!params.organizationId) return;
  const organizationId = params.organizationId;

  // CREATE USER (POST): the person and their Google account (lib/directory-link.ts).
  // No Helios account is made.
  if (method === 'POST' && responseData.id) {
    if (!responseData.primaryEmail) return;
    await linkDirectoryAccount({
      organizationId,
      source: 'google_workspace',
      externalId: responseData.id,
      email: responseData.primaryEmail,
      fields: googleNameFields(responseData),
      platformState: responseData.suspended ? 'suspended' : 'active',
    });

    logger.info('Synced user creation', {
      email: responseData.primaryEmail,
      googleId: responseData.id
    });
  }

  // DELETE USER (DELETE)
  else if (method === 'DELETE') {
    // Only a DELETE of the user itself. Removing an alias or a photo is also a
    // DELETE under users/{key} and must not mark the person deleted.
    const userKey = directResourceKey(params.path, 'users');
    if (!userKey) {
      return;
    }

    // The person whose Google account (id or address) this is. Their Google
    // account is marked deleted (their Helios account is suspended by the
    // database) and the person deleted, with no sync reason: an admin
    // deletion that no later sync undoes.
    const people = await db.query(`
      SELECT DISTINCT pd.id
        FROM person_directory pd
        LEFT JOIN platform_accounts pa
          ON pa.person_id = pd.id AND pa.source = 'google_workspace'
       WHERE pd.organization_id = $1
         AND pd.deleted_at IS NULL
         AND (LOWER(pd.email) = LOWER($2) OR pa.external_id = $2)
    `, [organizationId, userKey]);
    let marked = 0;
    for (const row of people.rows) {
      await setPlatformState(row.id, 'google_workspace', 'deleted');
      if (await deletePerson(row.id, null, null)) marked++;
      forgetRequestAccess(row.id);
    }

    // The cached copy of Google's users would otherwise keep listing them
    // until the next full sync.
    await db.query(`
      DELETE FROM gw_synced_users
      WHERE organization_id = $1
        AND (LOWER(email) = LOWER($2) OR google_id = $2)
    `, [organizationId, userKey]);

    // Say how many rows changed: "synced" with zero rows is the failure this
    // used to hide.
    logger.info('Synced user deletion', { userKey, rowsMarked: marked });
  }

  // UPDATE USER (PATCH/PUT)
  else if ((method === 'PATCH' || method === 'PUT') && responseData.id) {
    const linked = await db.query(`
      SELECT person_id FROM platform_accounts
       WHERE organization_id = $1 AND source = 'google_workspace' AND external_id = $2
         AND person_id IS NOT NULL
    `, [organizationId, responseData.id]);
    const personId: string | undefined = linked.rows[0]?.person_id;
    if (personId) {
      const fields = googleNameFields(responseData);
      if (Object.keys(fields).length) await updatePerson(personId, fields);
      // Only a response that says whether the account is suspended changes the state.
      if (typeof responseData.suspended === 'boolean') {
        const changed = await setPlatformState(personId, 'google_workspace', responseData.suspended ? 'suspended' : 'active');
        if (changed) forgetRequestAccess(personId);
      }
    }

    logger.info('Synced user update', { googleId: responseData.id });
  }

  // LIST USERS (GET)
  else if (method === 'GET' && responseData.users && Array.isArray(responseData.users)) {
    for (const user of responseData.users) {
      // A listing asked for with showDeleted=true is Google's bin. Copying it
      // in would bring every deleted account back as an active person.
      if (isDeletedListing(user)) {
        continue;
      }
      // A caller may ask Google for only some fields (fields=users(primaryEmail)).
      // Without the id and the address there is nothing safe to record, and
      // writing the missing values over the stored ones unlinked every person
      // from their Google account.
      if (!user.id || !user.primaryEmail) {
        continue;
      }
      // A deleted person keeps their state (lib/directory-link.ts), and a
      // listing without the suspended field leaves the state as it is: an
      // absent field is not "active".
      await linkDirectoryAccount({
        organizationId,
        source: 'google_workspace',
        externalId: user.id,
        email: user.primaryEmail,
        fields: googleNameFields(user),
        platformState: typeof user.suspended === 'boolean'
          ? (user.suspended ? 'suspended' : 'active')
          : undefined,
      });
    }

    logger.info('Synced user list', { count: responseData.users.length });
  }
}

/** Names and organizational unit from a Google user; an empty or absent value changes nothing. */
function googleNameFields(user: any): PersonFields {
  const fields: PersonFields = {};
  if (user?.name?.givenName) fields.first_name = user.name.givenName;
  if (user?.name?.familyName) fields.last_name = user.name.familyName;
  if (user?.orgUnitPath) fields.organizational_unit = user.orgUnitPath;
  return fields;
}

/**
 * Follow a Google group change made through the proxy in Helios's groups. A
 * member change goes through the audited member functions
 * (lib/group-members.ts) and is recorded as synced, since Google holds it.
 */
async function syncGroupResource(params: {
  method: string;
  path: string;
  response: any;
  organizationId?: string;
  body?: any;
  actorId?: string | null;
  context?: GroupChangeContext;
}): Promise<void> {
  const method = params.method.toUpperCase();
  const responseData = params.response?.data ?? {};
  const organizationId = params.organizationId!;
  const actorId = params.actorId ?? null;
  const clean = params.path.split('?')[0].replace(/^\/+/, '').replace(/\/+$/, '');

  const findGroup = async (key: string): Promise<string | null> => {
    const r = await db.query(
      `SELECT id FROM groups
        WHERE organization_id = $1 AND external_source = 'google_workspace'
          AND (external_id = $2 OR lower(email) = lower($2))
        LIMIT 1`,
      [organizationId, key]
    );
    return r.rows[0]?.id ?? null;
  };

  // A member of a group: groups/{group}/members or groups/{group}/members/{member}
  const memberPath = clean.match(/groups\/([^/]+)\/members(?:\/([^/]+))?$/);
  if (memberPath) {
    const groupKey = decodeURIComponent(memberPath[1]);
    const memberKey = memberPath[2] ? decodeURIComponent(memberPath[2]) : null;
    const groupId = await findGroup(groupKey);
    if (!groupId) return; // Not a group Helios has yet; the next sync brings it.
    const memberEmail = String(responseData.email || memberKey || params.body?.email || '');
    const personId = (await peopleByEmail(organizationId, [memberEmail])).get(memberEmail.toLowerCase());
    if (!personId) return;
    if (method === 'DELETE' && memberKey) {
      await removeGroupMember({ groupId, personId, actorId, context: params.context });
    } else if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      await addGroupMember({
        groupId, personId, actorId, source: 'synced',
        role: googleMemberRole(responseData.role || params.body?.role), context: params.context,
      });
    }
    return;
  }

  const groupKey = directResourceKey(params.path, 'groups');

  // CREATE GROUP (POST groups) or a change to the group itself
  if ((method === 'POST' && !groupKey) || ((method === 'PUT' || method === 'PATCH') && groupKey)) {
    if (!responseData.id) return;
    await upsertExternalGroup({
      organizationId,
      source: 'google_workspace',
      externalId: responseData.id,
      name: responseData.name,
      email: responseData.email,
      description: responseData.description,
      groupType: 'google_group',
    });
    logger.info('Synced group change', { email: responseData.email, googleId: responseData.id });
    return;
  }

  // DELETE GROUP: only a DELETE of the group itself.
  if (method === 'DELETE' && groupKey) {
    const groupId = await findGroup(groupKey);
    if (groupId) {
      await deleteGroup({ groupId, actorId, context: params.context });
    }
    logger.info('Synced group deletion', { groupKey });
  }
}

/**
 * Sync org unit resource changes
 */
async function syncOrgUnitResource(params: {
  method: string;
  path: string;
  response: any;
  organizationId?: string;
}): Promise<void> {
  // TODO: Implement OU sync if needed
  logger.debug('OU sync not yet implemented');
}

/**
 * Extract user key from API path
 * Example: admin/directory/v1/users/john@company.com → john@company.com
 */
function extractUserKeyFromPath(path: string): string {
  const match = path.match(/users\/([^\/\?]+)/);
  return match ? match[1] : '';
}

/**
 * Extract group key from API path
 */
function extractGroupKeyFromPath(path: string): string {
  const match = path.match(/groups\/([^\/\?]+)/);
  return match ? match[1] : '';
}

export default transparentProxyRouter;
