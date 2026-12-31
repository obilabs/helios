/**
 * Transparent Proxy Middleware
 *
 * Proxies Google Workspace API calls through Helios for:
 * - Full audit trail
 * - Actor attribution (user/service/vendor)
 * - Intelligent sync to Helios database
 *
 * Usage:
 *   User calls: POST /api/v1/google/admin/directory/v1/users
 *   Helios proxies to: https://admin.googleapis.com/admin/directory/v1/users
 *   Result: Google's response + audit log + DB sync
 */

import { proxyActor } from '../lib/account-guard.js';
import { fail, refuse } from '../lib/api-reply.js';
import { openProxyAudit, type ProxyAudit } from '../lib/proxy-audit.js';
import { Router, Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from './auth.js';
import { decodeServiceAccountKey } from '../services/gw-credentials.js';
import { telemetryService } from '../services/telemetry.service.js';
import { googleScopesForPath } from '../config/google-scopes.js';
import { inWorkspaceDomains, isOutsideWorkspace } from '../lib/google-delegation-subject.js';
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
import { isDeletedListing } from './proxy-paths.js';
import { readRelayed, type RelayReading } from './relay-reading.js';
import { decideRelayed, type VendorAnswer } from './relay-target.js';
import { hasPermission } from '../utils/apiKey.js';
import { deletePerson, setPlatformState, updatePerson, type PersonFields } from '../lib/person-store.js';
import { forgetRequestAccess } from '../lib/session-gate.js';
import { addGroupMember, deleteGroup, isSystemProviderGroup, googleMemberRole, peopleByEmail, removeGroupMember, requestContext, upsertExternalGroup, type GroupChangeContext } from '../lib/group-members.js';
import { linkDirectoryAccount } from '../lib/directory-link.js';
import { googleGuestFact } from '../lib/google-classification.js';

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
  body?: any;
  query?: any;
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
const combinedAuth = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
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
      firstName: req.actorContext?.name?.split(' ')[0],
      lastName: req.actorContext?.name?.split(' ').slice(1).join(' ')
    };
    return next();
  }

  // Otherwise, use JWT authentication
  await authenticateToken(req, res, next);
};

/**
 * /api/v1/google/admin/directory/v1/users → admin/directory/v1/users. Express
 * matches the route without regard to case, so the prefix is taken off the
 * same way; the rest is kept exactly as sent (still percent-encoded, which
 * relay-reading.ts reads).
 */
export function googleApiPathOf(req: Request): string {
  return req.path.replace(/^\/api\/v1\/google\//i, '');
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
function openAuditEntry(req: Request, path = googleApiPathOf(req)): Promise<ProxyAudit> {
  return openProxyAudit(req, {
    api: 'google_api',
    path,
    impersonatedSubject: impersonationTargetOf(req),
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
    const audit = await openAuditEntry(req);
    await audit.done({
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
 * Matches any route starting with /api/v1/google/*
 * Examples:
 *   POST /api/v1/google/admin/directory/v1/users
 *   GET  /api/v1/google/admin/directory/v1/groups
 *   POST /api/v1/google/gmail/v1/users/:userId/settings/delegates
 */
transparentProxyRouter.all('/api/v1/google/*', combinedAuth, requireAdministrator, async (req: Request, res: Response) => {
  const startTime = Date.now();
  let audit: ProxyAudit | null = null;

  try {
    // 1. READ THE CALL, once: everything below is about this address and the
    // accounts it names (relay-reading.ts).
    const reading = readRelayed({
      provider: 'google', method: req.method, path: googleApiPathOf(req), query: req.query, body: req.body, headers: req.headers,
    });
    const googleApiPath = reading.ok ? reading.path : googleApiPathOf(req);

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
    audit = await openAuditEntry(req, googleApiPath);

    if (reading.ok === false) {
      await audit.done({ status: 'failure', statusCode: 400, error: `refused-shape: ${reading.message}`, duration: Date.now() - startTime });
      return fail(res, 400, 'refused_shape', reading.message);
    }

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

      await audit.done({
        status: 'failure',
        statusCode: 403,
        error: `relay-denied: ${relayVerdict.reason}`,
        relayDecision: relayVerdict.audit,
        duration: Date.now() - startTime
      });

      return fail(res, 403, 'relay_denied', 'Relay request denied by authorization policy', { reason: relayVerdict.reason });
    }

    // 4. GET GOOGLE CREDENTIALS
    const googleCreds = await getGoogleCredentials(req.user?.organizationId);

    if (!googleCreds) {
      await audit.done({
        status: 'failure',
        statusCode: 400,
        error: 'Google Workspace not configured',
        duration: Date.now() - startTime
      });

      return fail(res, 400, 'not_configured', 'Google Workspace not configured for this organization');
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
      const orgId = req.user?.organizationId;
      if (!(await inWorkspaceDomains(orgId, googleCreds.domain || '', impersonateSubject))) {
        logger.warn('Cross-domain impersonation rejected', {
          organizationId: orgId,
          impersonateSubject,
        });

        await audit.done({
          status: 'failure',
          statusCode: 403,
          error: `impersonation-denied: target '${impersonateSubject}' is not in a verified domain of this workspace`,
          duration: Date.now() - startTime
        });

        return fail(res, 403, 'impersonation_refused', 'Cross-domain impersonation is not allowed',
          { reason: 'The impersonation target must belong to one of this organization\'s verified Workspace domains' });
      }
    }

    // 4.6 TARGET RULE: the caller acts as an owner, or on an owner's account
    // the call names, only when they are an owner themselves, and as or on
    // an administrator only when they are an owner or admin
    // (lib/account-guard.ts, relay-target.ts). An API key is held to the rule
    // of the account that made it.
    // A system group (mail forwarding): its members are Helios's to change.
    if (reading.changes && reading.group && await isSystemProviderGroup(req.user?.organizationId, 'google_workspace', reading.group)) {
      await audit.done({
        status: 'failure',
        statusCode: 409,
        error: 'system-group',
        duration: Date.now() - startTime
      });
      return fail(res, 409, 'system_group', 'This is a system group (mail forwarding). Its members are managed by Helios.');
    }
    if (reading.refused) {
      await audit.done({
        status: 'failure',
        statusCode: 400,
        error: `refused-shape: ${reading.refused}`,
        duration: Date.now() - startTime
      });
      return fail(res, 400, 'refused_shape', reading.refused);
    }
    const tokenFor = googleTokens(googleCreds);
    const decision = await decideRelayed(reading, {
      actor: await proxyActor(req.user, req.apiKey?.id),
      organizationId: req.user?.organizationId,
      body: req.body,
      vendor: {
        source: 'google_workspace',
        read: async (path, query) => readFromGoogle(path, query,
          // A file is looked up as the account the call is made as: another may not see it.
          await tokenFor(googleScopesForPath('GET', path).scopes, (path.startsWith('drive/v3/files/') && impersonateSubject) || googleCreds.admin_email)),
        google: {
          adminEmail: googleCreds.admin_email || '',
          actingAs: impersonateSubject,
          isOutside: (address) => isOutsideWorkspace(req.user?.organizationId, googleCreds.domain || '', address),
        },
      },
    });
    if (decision.ok === false) {
      await audit.done({
        status: 'failure',
        statusCode: decision.status,
        error: decision.reason,
        ...('answer' in decision ? { responseBody: decision.answer } : {}),
        duration: Date.now() - startTime
      });
      if ('answer' in decision && decision.retryAfter) res.setHeader('Retry-After', decision.retryAfter);
      if ('answer' in decision) return res.status(decision.status).json(decision.answer);
      return fail(res, decision.status, decision.code, decision.message);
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
      path: decision.path,
      body: decision.body,
      query: req.query
    }, tokenFor, relayVerdict.mode === 'forward' ? relayVerdict.scopes : null, impersonateSubject || googleCreds.admin_email);

    // 6. INTELLIGENT SYNC
    await intelligentSync({
      method: req.method,
      reading,
      userKeys: decision.userKeys,
      response: googleResponse,
      organizationId: req.user?.organizationId,
      body: req.body,
      actorId: req.apiKey ? null : (req.user?.userId ?? null),
      context: { ...requestContext(req), reason: 'Google Workspace API call through Helios' },
    });

    // 7. UPDATE AUDIT LOG (SUCCESS)
    // When enforcement is active, the allow decision is recorded too — every
    // decision is audited, allow and deny alike (design §12).
    await audit.done({
      status: 'success',
      statusCode: googleResponse.status,
      responseBody: googleResponse.data,
      relayDecision: relayVerdict.mode === 'forward' ? relayVerdict.audit : undefined,
      sentPath: decision.path === googleApiPath ? undefined : decision.path,
      accountIds: decision.accountIds,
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
    if (audit) {
      await audit.done({
        status: 'failure',
        // proxyTo* rethrows upstream errors as { status, message, data }.
        statusCode: error.status || error.response?.status || 500,
        error: error.message || (error.data ? JSON.stringify(error.data).slice(0, 500) : 'Proxy request failed'),
        responseBody: error.data ?? error.response?.data,
        duration: Date.now() - startTime
      });
    }

    // Return error response
    // Handle both axios errors (error.response) and our custom thrown errors (error.data).
    // Google's own error body is passed through as Google sent it (this is a
    // transparent proxy); when there is none, Helios answers in core's shape
    // with fixed text (the caught error is logged above, never sent).
    const statusCode = error.status || error.response?.status || 500;
    const upstreamBody = error.data || error.response?.data;
    if (upstreamBody) return res.status(statusCode).json(upstreamBody);
    return refuse(res, statusCode, 'The request to Google Workspace could not be completed.');
  }
});

// ===== HELPER FUNCTIONS =====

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

/** Tokens for one relayed call: one for each account and set of scopes it needs, asked for once. */
type GoogleTokens = (scopes: string[], subject: string) => Promise<string>;

/**
 * `subject`: the user to act as via domain-wide delegation (the JWT `sub`):
 * the org admin (`admin_email`), or for per-user Gmail/Calendar settings the
 * user the caller named (validated same-domain first).
 */
function googleTokens(credentials: GoogleCredentials): GoogleTokens {
  const held = new Map<string, string>();
  return async (scopes, subject) => {
    const scope = scopes.join(' ');
    const holding = held.get(`${subject} ${scope}`);
    if (holding) return holding;

    // Build the JWT manually and exchange it for an access token, to avoid
    // Google Auth Library scope/audience bugs.
    const now = Math.floor(Date.now() / 1000);
    const jwtPayload = {
      iss: credentials.client_email,
      scope,
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now,
      sub: subject
    };

    const signedJWT = jwt.sign(jwtPayload, credentials.private_key, {
      algorithm: 'RS256'
    });

    logger.info('JWT signed', {
      subject,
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
    held.set(`${subject} ${scope}`, accessToken);
    return accessToken;
  };
}

/**
 * Proxy request to Google
 *
 * `scopes`: the OAuth scopes to mint. `null` = per-call minting from the path
 * (config/google-scopes.ts googleScopesForPath, relay flag off). Under
 * enforcement the caller passes the minimal scopes selected for the matched
 * capability. Nothing mints the full contract list unless the path is unknown.
 */
async function proxyToGoogle(
  proxyRequest: ProxyRequest,
  tokenFor: GoogleTokens,
  scopes: string[] | null,
  subject: string
): Promise<{ status: number; data: any; headers: any }> {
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
  const accessToken = await tokenFor(mintScopes, subject);

  // Use axios with Bearer token to avoid SDK bugs
  try {
    const response = await requestGoogle(proxyRequest, accessToken);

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

/** One HTTP call to Google, at the host for its path (see googleHostForPath). */
function requestGoogle(proxyRequest: ProxyRequest, accessToken: string): Promise<any> {
  const baseUrl = googleHostForPath(proxyRequest.path);
  const url = `${baseUrl}/${proxyRequest.path}`;

  logger.info('Proxying to Google API', {
    host: baseUrl,
    method: proxyRequest.method,
    url,
    hasBody: !!proxyRequest.body,
    hasQuery: !!proxyRequest.query && Object.keys(proxyRequest.query).length > 0
  });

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
  return googleHttp(requestConfig);
}

/** A read Helios makes for itself: any status is an answer, and it throws when there is none. */
async function readFromGoogle(path: string, query: Record<string, string> | undefined, accessToken: string): Promise<VendorAnswer> {
  try {
    const { status, data } = await requestGoogle({ method: 'GET', path, query }, accessToken);
    return { status, data };
  } catch (error: any) {
    if (!error?.response) throw error;
    return { status: error.response.status, data: error.response.data, retryAfter: error.response.headers?.['retry-after'] };
  }
}

/**
 * Intelligent sync - update Helios DB based on proxied request
 */
async function intelligentSync(params: {
  method: string;
  reading: RelayReading;
  userKeys: string[];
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

  // Only a call about a user, a group or its members itself: something
  // beneath one (an alias, a photo, a token) changes nothing Helios copies.
  const about = params.reading.about;

  if (!about) {
    logger.debug('Skipping sync for non-tracked resource', { path: params.reading.path });
    return;
  }

  try {
    if (about === 'users' || about === 'user') await syncUserResource(params);
    else await syncGroupResource(params);
  } catch (error: any) {
    logger.error('Intelligent sync failed', {
      about,
      error: error.message,
      path: params.reading.path
    });
    // Don't throw - sync failures shouldn't break the proxy
  }
}

/**
 * Sync user resource changes to Helios DB
 */
async function syncUserResource(params: {
  method: string;
  userKeys: string[];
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
      otherAddresses: [...(responseData.aliases ?? []), ...(responseData.nonEditableAliases ?? [])],
      fields: googleNameFields(responseData),
      platformState: responseData.suspended ? 'suspended' : 'active',
      isGuestAccount: googleGuestFact(responseData),
    });

    logger.info('Synced user creation', {
      email: responseData.primaryEmail,
      googleId: responseData.id
    });
  }

  // DELETE USER (DELETE)
  else if (method === 'DELETE') {
    const userKeys = params.userKeys.map((key) => key.toLowerCase());
    if (userKeys.length === 0) {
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
         AND (LOWER(pd.email) = ANY($2) OR pa.external_id = ANY($2))
    `, [organizationId, userKeys]);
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
        AND (LOWER(email) = ANY($2) OR google_id = ANY($2))
    `, [organizationId, userKeys]);

    // Say how many rows changed: "synced" with zero rows is the failure this
    // used to hide.
    logger.info('Synced user deletion', { userKeys, rowsMarked: marked });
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
        otherAddresses: [...(user.aliases ?? []), ...(user.nonEditableAliases ?? [])],
        fields: googleNameFields(user),
        platformState: typeof user.suspended === 'boolean'
          ? (user.suspended ? 'suspended' : 'active')
          : undefined,
        // Likewise a listing without isGuestUser leaves the recorded guest fact.
        isGuestAccount: googleGuestFact(user),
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
  reading: RelayReading;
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
  const { about, group: groupKey, member: memberKey } = params.reading;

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
  if (about === 'members' || about === 'member') {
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

export default transparentProxyRouter;
