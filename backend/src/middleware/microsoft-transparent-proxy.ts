/**
 * Microsoft Graph Transparent Proxy Middleware
 *
 * Proxies Microsoft Graph API calls through Helios for:
 * - Full audit trail
 * - Actor attribution (user/service/vendor)
 * - Intelligent sync to Helios database
 *
 * Usage:
 *   User calls: POST /api/v1/microsoft/graph/v1.0/users
 *   Helios proxies to: https://graph.microsoft.com/v1.0/users
 *   Result: Graph's response + audit log + DB sync
 */

import { openProxyAudit, type ProxyAudit } from '../lib/proxy-audit.js';
import { Router, Request, Response, NextFunction } from 'express';
import { db } from '../database/connection.js';
import { addGroupMember, deleteGroup, isSystemProviderGroup, proxiedGroupKey, peopleByMicrosoftId, removeGroupMember, requestContext, upsertExternalGroup, type GroupChangeContext } from '../lib/group-members.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from './auth.js';
import { encryptionService } from '../services/encryption.service.js';
import { fromGraphUser } from '../lib/microsoft-graph-user.js';
// Record/replay seam for the two outbound Microsoft calls below (token exchange
// + Graph API call). In production (and any test that does not opt in) this is a
// straight passthrough to axios — no behavior change. Tests activate replay via
// useGraphReplay(); setting HELIOS_GRAPH_RECORD=1 captures sanitized fixtures.
// See testing/graph-replay.ts.
import { graphHttp } from '../testing/graph-replay.js';
import { errorKind } from '../utils/log-safe.js';
import { requireProxyAdmin } from './proxy-admin-gate.js';
import { fail, forbidden, refuse } from '../lib/api-reply.js';

/** Why an API key is refused on the Graph proxy. */
export const GRAPH_KEY_REFUSED = 'The Microsoft Graph proxy takes a signed-in session, not an API key.';
import { checkProxyTargets, proxyActor } from '../lib/account-guard.js';
import { refuseTarget } from '../lib/refusals.js';
import { refusedRename } from './relayed-rename.js';
import { proxyPathTarget, proxyRefusedShape } from './proxy-paths.js';

export const microsoftTransparentProxyRouter = Router();

// ===== INTERFACES =====

interface ProxyRequest {
  method: string;
  path: string;
  body: any;
  query: any;
  headers: any;
}


interface MicrosoftCredentials {
  microsoftTenantId: string;
  clientId: string;
  clientSecret: string;
}

// Cache for access tokens to avoid repeated token requests
const tokenCache: Map<string, { token: string; expiresAt: number }> = new Map();

// ===== MAIN PROXY ROUTE =====

/**
 * /api/v1/microsoft/graph/v1.0/users → v1.0/users. Express matches the route
 * without regard to case, so the prefix is taken off the same way; the rest
 * is kept exactly as sent (still percent-encoded, which proxy-paths.ts reads).
 */
export function graphApiPathOf(req: Request): string {
  return req.path.replace(/^\/api\/v1\/microsoft\/graph\//i, '');
}

/**
 * Start the audit row for a proxy request. Used for a request that goes on to
 * the handler and for one the administrator gate refuses, so both are recorded
 * with the same fields.
 */
function openAuditEntry(req: Request): Promise<ProxyAudit> {
  return openProxyAudit(req, {
    api: 'microsoft_graph',
    path: graphApiPathOf(req),
  });
}

/**
 * Administrators only (utils/proxy-access.ts). Relay rules do not cover
 * Microsoft Graph, so there is no narrower path for anyone else: a person who
 * is not an administrator, and an API key without the `admin` permission, are
 * always refused. A refusal is written to the audit trail like the proxy's
 * other failures.
 */
const requireAdministrator = requireProxyAdmin({
  source: 'microsoft-proxy',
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
 * A signed-in session only. The Graph proxy has never been reachable with an
 * API key (the /microsoft router's sign-in check answered first), and it
 * stays that way: a key is refused here and the refusal is audited. Letting
 * keys use it is a separate decision.
 */
const sessionOnly = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (req.apiKey) {
    try {
      const audit = await openAuditEntry(req);
      await audit.done({ status: 'failure', statusCode: 403, error: `access-denied: ${GRAPH_KEY_REFUSED}`, duration: 0 });
    } catch (error) {
      logger.error('Could not audit a refused Graph proxy call', { error: errorKind(error) });
    }
    forbidden(res, GRAPH_KEY_REFUSED);
    return;
  }
  await authenticateToken(req, res, next);
};

/**
 * @openapi
 * /microsoft/graph/{path}:
 *   get:
 *     summary: Proxy GET request to Microsoft Graph API
 *     description: |
 *       Transparently proxies requests to Microsoft Graph API.
 *       All requests are logged to the audit trail.
 *
 *       Examples:
 *       - GET /api/v1/microsoft/graph/v1.0/users
 *       - GET /api/v1/microsoft/graph/v1.0/groups
 *       - GET /api/v1/microsoft/graph/v1.0/users/{id}/memberOf
 *     tags: [Microsoft 365 Proxy]
 *     security:
 *       - SessionCookie: []
 *       - ApiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The Microsoft Graph API path (e.g., v1.0/users)
 *     responses:
 *       200:
 *         description: Response from Microsoft Graph API
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Administrator access required
 *       400:
 *         description: Microsoft 365 not configured
 *       500:
 *         description: Proxy error
 *   post:
 *     summary: Proxy POST request to Microsoft Graph API
 *     description: Transparently proxies POST requests to Microsoft Graph API.
 *     tags: [Microsoft 365 Proxy]
 *     security:
 *       - SessionCookie: []
 *       - ApiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: path
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *     responses:
 *       200:
 *         description: Response from Microsoft Graph API
 *   patch:
 *     summary: Proxy PATCH request to Microsoft Graph API
 *     description: Transparently proxies PATCH requests to Microsoft Graph API.
 *     tags: [Microsoft 365 Proxy]
 *     security:
 *       - SessionCookie: []
 *       - ApiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: path
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *     responses:
 *       200:
 *         description: Response from Microsoft Graph API
 *   delete:
 *     summary: Proxy DELETE request to Microsoft Graph API
 *     description: Transparently proxies DELETE requests to Microsoft Graph API.
 *     tags: [Microsoft 365 Proxy]
 *     security:
 *       - SessionCookie: []
 *       - ApiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Response from Microsoft Graph API
 */
microsoftTransparentProxyRouter.all('/api/v1/microsoft/graph/*', sessionOnly, requireAdministrator, async (req: Request, res: Response) => {
  const startTime = Date.now();
  let audit: ProxyAudit | null = null;

  try {
    // 1. EXTRACT GRAPH API PATH
    const graphApiPath = graphApiPathOf(req);

    logger.info('Microsoft Graph proxy request received', {
      method: req.method,
      path: graphApiPath,
      organizationId: req.user?.organizationId
    });

    // 2-3. CREATE AUDIT LOG ENTRY (START), with the actor.
    audit = await openAuditEntry(req);

    // 4. GET MICROSOFT CREDENTIALS
    const msCreds = await getMicrosoftCredentials(req.user?.organizationId);

    if (!msCreds) {
      await audit.done({
        status: 'failure',
        statusCode: 400,
        error: 'Microsoft 365 not configured',
        duration: Date.now() - startTime
      });

      return fail(res, 400, 'not_configured', 'Microsoft 365 not configured for this organization');
    }

    // 4.5 TARGET RULE: a change to an owner's or administrator's Microsoft
    // 365 account is held to the same rule as one made in Helios
    // (lib/account-guard.ts). An API key is held to the rule of the account
    // that made it.
    // A system group (mail forwarding): its members are Helios's to change.
    const groupKey = proxiedGroupKey('microsoft', req.method, graphApiPath);
    if (groupKey && await isSystemProviderGroup(req.user?.organizationId, 'microsoft_365', groupKey)) {
      await audit.done({
        status: 'failure',
        statusCode: 409,
        error: 'system-group',
        duration: Date.now() - startTime
      });
      return fail(res, 409, 'system_group', 'This is a system group (mail forwarding). Its members are managed by Helios.');
    }
    const rawQuery = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    const refusedShape = proxyRefusedShape('microsoft', req.method, graphApiPath + rawQuery, req.body);
    if (refusedShape) {
      await audit.done({
        status: 'failure',
        statusCode: 400,
        error: `refused-shape: ${refusedShape}`,
        duration: Date.now() - startTime
      });
      return fail(res, 400, 'refused_shape', refusedShape);
    }
    const pathTarget = proxyPathTarget('microsoft', req.method, graphApiPath, req.body);
    if (pathTarget) {
      const actor = await proxyActor(req.user, req.apiKey?.id);
      const decision = await checkProxyTargets(actor, req.user?.organizationId, [pathTarget]);
      if (!decision.ok) {
        await audit.done({
          status: 'failure',
          statusCode: 403,
          error: `target-denied: ${decision.code}`,
          duration: Date.now() - startTime
        });
        return refuseTarget(res, { ...decision, status: 403 });
      }
    }
    const renames = await refusedRename('microsoft', req.user?.organizationId, req.method, graphApiPath, req.body);
    if (renames) {
      await audit.done({
        status: 'failure',
        statusCode: 409,
        error: 'use-person-email',
        duration: Date.now() - startTime
      });
      return fail(res, 409, 'use_person_email', renames);
    }

    // 5. PROXY TO MICROSOFT GRAPH
    const graphResponse = await proxyToMicrosoftGraph({
      method: req.method,
      path: graphApiPath,
      body: req.body,
      query: req.query,
      headers: req.headers
    }, msCreds);

    // 6. INTELLIGENT SYNC
    await intelligentSync({
      method: req.method,
      path: graphApiPath,
      response: graphResponse,
      organizationId: req.user?.organizationId,
      body: req.body,
      actorId: req.apiKey ? null : (req.user?.userId ?? null),
      context: { ...requestContext(req), reason: 'Microsoft Graph call through Helios' },
    });

    // 7. UPDATE AUDIT LOG (SUCCESS)
    await audit.done({
      status: 'success',
      statusCode: graphResponse.status,
      responseBody: graphResponse.data,
      duration: Date.now() - startTime
    });

    // 8. RETURN GRAPH'S RESPONSE
    return res.status(graphResponse.status).json(graphResponse.data);

  } catch (error: any) {
    // Fixed text: what Microsoft Graph or the token exchange said is kept in
    // the audit row below, never in the log.
    logger.error('Microsoft Graph proxy request failed', {
      organizationId: req.user?.organizationId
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

    // Return error response.
    // Microsoft's own error body is passed through as Microsoft sent it (this
    // is a transparent proxy); when there is none, Helios answers in core's
    // shape with fixed text (the caught error is never sent).
    const statusCode = error.status || error.response?.status || 500;
    const upstreamBody = error.data || error.response?.data;
    if (upstreamBody) return res.status(statusCode).json(upstreamBody);
    return refuse(res, statusCode, 'The request to Microsoft 365 could not be completed.');
  }
});

// ===== HELPER FUNCTIONS =====


/**
 * Get Microsoft 365 credentials for organization
 */
async function getMicrosoftCredentials(organizationId?: string): Promise<MicrosoftCredentials | null> {
  if (!organizationId) {
    return null;
  }

  try {
    const result = await db.query(
      `SELECT microsoft_tenant_id, client_id, client_secret_encrypted
       FROM ms_credentials
       WHERE organization_id = $1 AND is_active = true`,
      [organizationId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0];
    const clientSecret = await encryptionService.decrypt(row.client_secret_encrypted);

    return {
      microsoftTenantId: row.microsoft_tenant_id,
      clientId: row.client_id,
      clientSecret
    };
  } catch (error) {
    logger.error('Failed to get Microsoft credentials', { organizationId, error: errorKind(error) });
    return null;
  }
}

/**
 * Get or refresh access token for Microsoft Graph
 */
async function getAccessToken(credentials: MicrosoftCredentials): Promise<string> {
  const cacheKey = `${credentials.microsoftTenantId}:${credentials.clientId}`;
  const cached = tokenCache.get(cacheKey);

  // Return cached token if still valid (with 5 minute buffer)
  if (cached && cached.expiresAt > Date.now() + 300000) {
    return cached.token;
  }

  // Request new token using client credentials flow
  const tokenUrl = `https://login.microsoftonline.com/${credentials.microsoftTenantId}/oauth2/v2.0/token`;

  const params = new URLSearchParams();
  params.append('client_id', credentials.clientId);
  params.append('client_secret', credentials.clientSecret);
  params.append('scope', 'https://graph.microsoft.com/.default');
  params.append('grant_type', 'client_credentials');

  const response = await graphHttp.post(tokenUrl, params, {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    }
  });

  const token = response.data.access_token;
  const expiresIn = response.data.expires_in || 3600;

  // Cache the token
  tokenCache.set(cacheKey, {
    token,
    expiresAt: Date.now() + (expiresIn * 1000)
  });

  return token;
}

/**
 * Proxy request to Microsoft Graph API
 */
async function proxyToMicrosoftGraph(
  proxyRequest: ProxyRequest,
  credentials: MicrosoftCredentials
): Promise<{ status: number; data: any; headers: any }> {

  const accessToken = await getAccessToken(credentials);

  // Build URL for Microsoft Graph API
  const baseUrl = 'https://graph.microsoft.com';
  const url = `${baseUrl}/${proxyRequest.path}`;

  logger.info('Proxying to Microsoft Graph API', {
    method: proxyRequest.method,
    url,
    hasBody: !!proxyRequest.body,
    hasQuery: !!proxyRequest.query && Object.keys(proxyRequest.query).length > 0
  });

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

    const response = await graphHttp(requestConfig);

    logger.info('Microsoft Graph API request successful', {
      status: response.status,
      hasData: !!response.data
    });

    return {
      status: response.status,
      data: response.data,
      headers: response.headers
    };

  } catch (error: any) {
    // The method and status only: Microsoft's message and body go to the
    // caller and the audit row, not the log.
    logger.error('Microsoft Graph API request failed', {
      method: proxyRequest.method,
      status: error.response?.status
    });

    throw {
      status: error.response?.status || 500,
      message: error.message,
      data: error.response?.data
    };
  }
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

  const resourceType = identifyResourceType(params.path);

  if (!resourceType) {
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
      default:
        logger.debug('No sync handler for resource type', { resourceType });
    }
  } catch {
    logger.error('Microsoft intelligent sync failed', {
      resourceType,
      organizationId: params.organizationId
    });
    // Don't throw - sync failures shouldn't break the proxy
  }
}

/**
 * Identify resource type from API path
 */
function identifyResourceType(path: string): string | null {
  const pathLower = path.toLowerCase();

  if (pathLower.includes('/users')) return 'users';
  if (pathLower.includes('/groups')) return 'groups';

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

  // CREATE USER (POST)
  if (method === 'POST' && responseData?.id) {
    const fields = fromGraphUser(responseData);
    await db.query(`
      INSERT INTO ms_synced_users (
        organization_id,
        ms_id,
        upn,
        display_name,
        given_name,
        surname,
        email,
        job_title_name,
        department,
        office_location,
        company_name,
        mobile_phone,
        business_phones,
        is_account_enabled,
        last_sync_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
      ON CONFLICT (organization_id, ms_id)
      DO UPDATE SET
        upn = EXCLUDED.upn,
        display_name = EXCLUDED.display_name,
        given_name = EXCLUDED.given_name,
        surname = EXCLUDED.surname,
        email = EXCLUDED.email,
        job_title_name = EXCLUDED.job_title_name,
        department = EXCLUDED.department,
        is_account_enabled = EXCLUDED.is_account_enabled,
        last_sync_at = NOW()
    `, [
      params.organizationId,
      responseData.id,
      fields.upn,
      fields.display_name,
      fields.given_name,
      fields.surname,
      fields.email,
      fields.job_title_name,
      fields.department,
      fields.office_location,
      fields.company_name,
      fields.mobile_phone,
      JSON.stringify(fields.business_phones),
      fields.is_account_enabled !== false
    ]);

    logger.info('Synced Microsoft user creation', {
      upn: fields.upn,
      msId: responseData.id
    });
  }

  // DELETE USER (DELETE)
  else if (method === 'DELETE') {
    const userKey = extractUserKeyFromPath(params.path);

    await db.query(`
      DELETE FROM ms_synced_users
      WHERE organization_id = $1
        AND (upn = $2 OR ms_id = $2)
    `, [params.organizationId, userKey]);

    logger.info('Synced Microsoft user deletion', { userKey });
  }

  // UPDATE USER (PATCH)
  else if (method === 'PATCH' && responseData?.id) {
    const fields = fromGraphUser(responseData);
    await db.query(`
      UPDATE ms_synced_users
      SET
        display_name = COALESCE($1, display_name),
        given_name = COALESCE($2, given_name),
        surname = COALESCE($3, surname),
        job_title_name = COALESCE($4, job_title_name),
        department = COALESCE($5, department),
        is_account_enabled = COALESCE($6, is_account_enabled),
        last_sync_at = NOW()
      WHERE organization_id = $7
        AND ms_id = $8
    `, [
      fields.display_name,
      fields.given_name,
      fields.surname,
      fields.job_title_name,
      fields.department,
      fields.is_account_enabled,
      params.organizationId,
      responseData.id
    ]);

    logger.info('Synced Microsoft user update', { msId: responseData.id });
  }

  // LIST USERS (GET)
  else if (method === 'GET' && responseData?.value && Array.isArray(responseData.value)) {
    for (const user of responseData.value) {
      const fields = fromGraphUser(user);
      await db.query(`
        INSERT INTO ms_synced_users (
          organization_id,
          ms_id,
          upn,
          display_name,
          given_name,
          surname,
          email,
          job_title_name,
          department,
          office_location,
          company_name,
          mobile_phone,
          business_phones,
          is_account_enabled,
          last_sync_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
        ON CONFLICT (organization_id, ms_id)
        DO UPDATE SET
          upn = EXCLUDED.upn,
          display_name = EXCLUDED.display_name,
          given_name = EXCLUDED.given_name,
          surname = EXCLUDED.surname,
          email = EXCLUDED.email,
          job_title_name = EXCLUDED.job_title_name,
          department = EXCLUDED.department,
          is_account_enabled = EXCLUDED.is_account_enabled,
          last_sync_at = NOW()
      `, [
        params.organizationId,
        user.id,
        fields.upn,
        fields.display_name,
        fields.given_name,
        fields.surname,
        fields.email,
        fields.job_title_name,
        fields.department,
        fields.office_location,
        fields.company_name,
        fields.mobile_phone,
        JSON.stringify(fields.business_phones),
        fields.is_account_enabled !== false
      ]);
    }

    logger.info('Synced Microsoft user list', { count: responseData.value.length });
  }
}

/**
 * Sync group resource changes to Helios DB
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
  const responseData = params.response.data;
  const organizationId = params.organizationId!;

  // Helios's group (core groups) follows each change, its members through the
  // audited member functions (lib/group-members.ts), as synced members.
  const heliosGroup = async (msGroupId: string): Promise<string | null> => {
    const r = await db.query(
      `SELECT id FROM groups WHERE organization_id = $1 AND external_source = 'microsoft_365' AND external_id = $2`,
      [organizationId, msGroupId]
    );
    return r.rows[0]?.id ?? null;
  };
  const heliosMember = async (msGroupId: string, msUserId: string, change: 'add' | 'remove'): Promise<void> => {
    const groupId = await heliosGroup(msGroupId);
    const personId = (await peopleByMicrosoftId(organizationId, [msUserId])).get(msUserId);
    if (!groupId || !personId) return;
    if (change === 'add') {
      await addGroupMember({ groupId, personId, actorId: params.actorId ?? null, source: 'synced', context: params.context });
    } else {
      await removeGroupMember({ groupId, personId, actorId: params.actorId ?? null, context: params.context });
    }
  };

  // ADD MEMBER: POST groups/{gid}/members/$ref { "@odata.id": ".../directoryObjects/{uid}" }
  const addMember = method === 'POST' ? params.path.match(/groups\/([^/?]+)\/members\/\$ref/i) : null;
  if (addMember) {
    const ref = String(params.body?.['@odata.id'] || '');
    const uid = ref.match(/\/(?:users|directoryObjects)\/([^/?]+)\/?$/i)?.[1];
    if (uid) {
      try {
        await heliosMember(decodeURIComponent(addMember[1]), decodeURIComponent(uid), 'add');
      } catch {
        logger.warn('proxy member-add mirror failed', { organizationId: params.organizationId });
      }
    }
    return;
  }

  // CREATE GROUP
  if (method === 'POST' && responseData?.id) {
    await db.query(`
      INSERT INTO ms_synced_groups (
        organization_id,
        ms_id,
        display_name,
        description,
        mail,
        mail_enabled,
        security_enabled,
        group_types,
        last_sync_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
      ON CONFLICT (organization_id, ms_id)
      DO UPDATE SET
        display_name = EXCLUDED.display_name,
        description = EXCLUDED.description,
        mail = EXCLUDED.mail,
        mail_enabled = EXCLUDED.mail_enabled,
        security_enabled = EXCLUDED.security_enabled,
        group_types = EXCLUDED.group_types,
        last_sync_at = NOW()
    `, [
      params.organizationId,
      responseData.id,
      responseData.displayName,
      responseData.description,
      responseData.mail,
      responseData.mailEnabled || false,
      responseData.securityEnabled || false,
      JSON.stringify(responseData.groupTypes || [])
    ]);

    const isUnified = Array.isArray(responseData.groupTypes) && responseData.groupTypes.includes('Unified');
    await upsertExternalGroup({
      organizationId,
      source: 'microsoft_365',
      externalId: responseData.id,
      name: responseData.displayName,
      email: responseData.mail,
      description: responseData.description,
      groupType: isUnified ? 'microsoft_365_group' : responseData.securityEnabled ? 'security_group' : 'distribution_group',
    });

    logger.info('Synced Microsoft group creation', {
      displayName: responseData.displayName,
      msId: responseData.id
    });
  }

  // DELETE — group OR member removal
  else if (method === 'DELETE') {
    // A member-remove path is /groups/{gid}/members/{uid}/$ref. The historic bug
    // ran extractGroupKeyFromPath here (which matches the GROUP id in that path)
    // and DELETE'd the whole group row, cascading away every membership. Detect
    // the member path and remove only the membership.
    const memberMatch = params.path.match(/groups\/([^/?]+)\/members\/([^/?]+)/i);
    if (memberMatch) {
      const gMsId = decodeURIComponent(memberMatch[1]);
      const uMsId = decodeURIComponent(memberMatch[2]);
      try {
        await db.query(`
          DELETE FROM ms_group_memberships m
          USING ms_synced_groups g, ms_synced_users u
          WHERE m.group_id = g.id AND m.user_id = u.id
            AND m.organization_id = $1 AND g.ms_id = $2 AND u.ms_id = $3
        `, [params.organizationId, gMsId, uMsId]);
        await db.query(`
          UPDATE ms_synced_groups SET member_count = (SELECT COUNT(*) FROM ms_group_memberships WHERE group_id = ms_synced_groups.id)
          WHERE organization_id = $1 AND ms_id = $2
        `, [params.organizationId, gMsId]);
        await heliosMember(gMsId, uMsId, 'remove');
      } catch {
        logger.warn('proxy member-remove mirror failed', { organizationId: params.organizationId });
      }
      logger.info('Synced Microsoft group member removal', { group: gMsId, user: uMsId });
    } else if (/groups\/[^/?]+\/?(\?.*)?$/i.test(params.path)) {
      // ONLY a bare /groups/{id} delete removes the group row. Any other group
      // sub-resource DELETE (/owners/{id}/$ref, /acceptedSenders/..., etc.) must
      // NOT touch ms_synced_groups — extractGroupKeyFromPath would return the
      // GROUP id and cascade-delete every membership.
      const groupKey = extractGroupKeyFromPath(params.path);
      await db.query(`
        DELETE FROM ms_synced_groups
        WHERE organization_id = $1
          AND ms_id = $2
      `, [params.organizationId, groupKey]);
      const groupId = await heliosGroup(groupKey);
      if (groupId) await deleteGroup({ groupId, actorId: params.actorId ?? null, context: params.context });
      logger.info('Synced Microsoft group deletion', { groupKey });
    } else {
      // Some other group sub-resource (owners / senders / …) the mirror doesn't
      // track — leave ms_synced_groups untouched.
      logger.debug('Proxy DELETE on unmirrored group sub-resource — mirror untouched', { path: params.path });
    }
  }

  // LIST GROUPS (GET)
  else if (method === 'GET' && responseData?.value && Array.isArray(responseData.value)) {
    for (const group of responseData.value) {
      await db.query(`
        INSERT INTO ms_synced_groups (
          organization_id,
          ms_id,
          display_name,
          description,
          mail,
          mail_enabled,
          security_enabled,
          group_types,
          last_sync_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
        ON CONFLICT (organization_id, ms_id)
        DO UPDATE SET
          display_name = EXCLUDED.display_name,
          description = EXCLUDED.description,
          mail = EXCLUDED.mail,
          mail_enabled = EXCLUDED.mail_enabled,
          security_enabled = EXCLUDED.security_enabled,
          group_types = EXCLUDED.group_types,
          last_sync_at = NOW()
      `, [
        params.organizationId,
        group.id,
        group.displayName,
        group.description,
        group.mail,
        group.mailEnabled || false,
        group.securityEnabled || false,
        JSON.stringify(group.groupTypes || [])
      ]);
    }

    logger.info('Synced Microsoft group list', { count: responseData.value.length });
  }
}

/**
 * Extract user key from API path
 * Example: v1.0/users/john@company.com → john@company.com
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

export default microsoftTransparentProxyRouter;
