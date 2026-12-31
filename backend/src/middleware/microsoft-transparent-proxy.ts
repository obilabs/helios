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
import { addGroupMember, deleteGroup, isSystemProviderGroup, peopleByMicrosoftId, removeGroupMember, requestContext, upsertExternalGroup, type GroupChangeContext } from '../lib/group-members.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from './auth.js';
import { encryptionService } from '../services/encryption.service.js';
import { fromGraphUser, type MicrosoftAccountFields } from '../lib/microsoft-graph-user.js';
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
import { proxyActor } from '../lib/account-guard.js';
import { readRelayed, type RelayReading } from './relay-reading.js';
import { decideRelayed, type VendorAnswer } from './relay-target.js';

export const microsoftTransparentProxyRouter = Router();

// ===== INTERFACES =====

interface ProxyRequest {
  method: string;
  path: string;
  body?: any;
  query?: any;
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
 * is kept exactly as sent (still percent-encoded, which relay-reading.ts reads).
 */
export function graphApiPathOf(req: Request): string {
  return req.path.replace(/^\/api\/v1\/microsoft\/graph\//i, '');
}

/**
 * Start the audit row for a proxy request. Used for a request that goes on to
 * the handler and for one the administrator gate refuses, so both are recorded
 * with the same fields.
 */
function openAuditEntry(req: Request, path = graphApiPathOf(req)): Promise<ProxyAudit> {
  return openProxyAudit(req, {
    api: 'microsoft_graph',
    path,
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
    // 1. READ THE CALL, once: everything below is about this address and the
    // accounts it names (relay-reading.ts).
    const reading = readRelayed({
      provider: 'microsoft', method: req.method, path: graphApiPathOf(req), query: req.query, body: req.body, headers: req.headers,
    });
    const graphApiPath = reading.ok ? reading.path : graphApiPathOf(req);

    logger.info('Microsoft Graph proxy request received', {
      method: req.method,
      path: graphApiPath,
      organizationId: req.user?.organizationId
    });

    // 2-3. CREATE AUDIT LOG ENTRY (START), with the actor.
    audit = await openAuditEntry(req, graphApiPath);

    if (reading.ok === false) {
      await audit.done({ status: 'failure', statusCode: 400, error: `refused-shape: ${reading.message}`, duration: Date.now() - startTime });
      return fail(res, 400, 'refused_shape', reading.message);
    }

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
    // (lib/account-guard.ts, relay-target.ts).
    // A system group (mail forwarding): its members are Helios's to change.
    if (reading.changes && reading.group && await isSystemProviderGroup(req.user?.organizationId, 'microsoft_365', reading.group)) {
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
    const decision = await decideRelayed(reading, {
      actor: await proxyActor(req.user, req.apiKey?.id),
      organizationId: req.user?.organizationId,
      body: req.body,
      vendor: { source: 'microsoft_365', read: (path, query) => readFromGraph(path, query, msCreds) },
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

    // 5. PROXY TO MICROSOFT GRAPH
    const graphResponse = await proxyToMicrosoftGraph({
      method: req.method,
      path: decision.path,
      body: decision.body,
      query: req.query
    }, msCreds);

    // 6. INTELLIGENT SYNC
    await intelligentSync({
      method: req.method,
      reading,
      userKeys: decision.userKeys,
      memberKey: decision.memberKey,
      response: graphResponse,
      organizationId: req.user?.organizationId,
      actorId: req.apiKey ? null : (req.user?.userId ?? null),
      context: { ...requestContext(req), reason: 'Microsoft Graph call through Helios' },
    });

    // 7. UPDATE AUDIT LOG (SUCCESS)
    await audit.done({
      status: 'success',
      statusCode: graphResponse.status,
      responseBody: graphResponse.data,
      sentPath: decision.path === graphApiPath ? undefined : decision.path,
      accountIds: decision.accountIds,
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

  try {
    const response = await requestGraph(proxyRequest, accessToken);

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

/** One HTTP call to Microsoft Graph. */
function requestGraph(proxyRequest: ProxyRequest, accessToken: string): Promise<any> {
  const baseUrl = 'https://graph.microsoft.com';
  const url = `${baseUrl}/${proxyRequest.path}`;

  logger.info('Proxying to Microsoft Graph API', {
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
  return graphHttp(requestConfig);
}

/** A read Helios makes for itself: any status is an answer, and it throws when there is none. */
async function readFromGraph(path: string, query: Record<string, string> | undefined, credentials: MicrosoftCredentials): Promise<VendorAnswer> {
  const accessToken = await getAccessToken(credentials);
  try {
    const { status, data } = await requestGraph({ method: 'GET', path, query }, accessToken);
    return { status, data };
  } catch (error: any) {
    if (!error?.response) throw error;
    return { status: error.response.status, data: error.response.data, retryAfter: error.response.headers?.['retry-after'] };
  }
}

/** What Helios's own copy follows of a relayed call that Microsoft accepted. */
interface SyncParams {
  method: string;
  reading: RelayReading;
  /** The keys the account in the path may be on record under. */
  userKeys: string[];
  /** The object a member change is about, by its id. */
  memberKey: string | null;
  response: any;
  organizationId?: string;
  actorId?: string | null;
  context?: GroupChangeContext;
}

/**
 * Intelligent sync - update Helios DB based on proxied request
 */
async function intelligentSync(params: SyncParams): Promise<void> {
  if (!params.organizationId) {
    return;
  }

  // Only a call about a user, a group or its members itself: a person's
  // messages or a group's member list are not users or groups to copy in.
  const about = params.reading.about;

  if (!about) {
    logger.debug('Skipping sync for non-tracked resource', { path: params.reading.path });
    return;
  }

  try {
    if (about === 'users' || about === 'user') await syncUserResource(params);
    else await syncGroupResource(params);
  } catch {
    logger.error('Microsoft intelligent sync failed', {
      about,
      organizationId: params.organizationId
    });
    // Don't throw - sync failures shouldn't break the proxy
  }
}

/** The columns of ms_synced_users a reply can fill, and the Graph field each comes from. */
const USER_COLUMNS: ReadonlyArray<[Exclude<keyof MicrosoftAccountFields, 'ms_id' | 'assigned_licenses'>, string]> = [
  ['upn', 'userPrincipalName'],
  ['display_name', 'displayName'],
  ['given_name', 'givenName'],
  ['surname', 'surname'],
  ['email', 'mail'],
  ['job_title_name', 'jobTitle'], // vocabulary-allow: Microsoft Graph user field
  ['department', 'department'],
  ['office_location', 'officeLocation'],
  ['company_name', 'companyName'],
  ['mobile_phone', 'mobilePhone'], // vocabulary-allow: Microsoft Graph user field
  ['business_phones', 'businessPhones'],
  ['is_account_enabled', 'accountEnabled'],
];

const GROUP_COLUMNS: ReadonlyArray<[string, string]> = [
  ['display_name', 'displayName'],
  ['description', 'description'],
  ['mail', 'mail'],
  ['mail_enabled', 'mailEnabled'],
  ['security_enabled', 'securityEnabled'],
  ['group_types', 'groupTypes'],
];

/**
 * Keeps what a reply says about a user or group. A caller can ask for only
 * some fields ($select): the ones that did not come leave what is stored as it
 * is, and a record is only made when `needed` came.
 */
async function keepReply(
  table: 'ms_synced_users' | 'ms_synced_groups', organizationId: string, reply: Record<string, any>,
  columns: ReadonlyArray<[string, string]>, values: Record<string, unknown>, needed: string,
): Promise<void> {
  if (!reply?.id || '@removed' in reply) return;
  const came = columns.filter(([, field]) => reply[field] !== undefined);
  const params: unknown[] = [organizationId, reply.id];
  const set = came.map(([column]) => {
    const value = values[column] ?? null;
    params.push(value !== null && typeof value === 'object' ? JSON.stringify(value) : value);
    return { column, value: `$${params.length}` };
  });
  const updated = await db.query(
    `UPDATE ${table} SET ${[...set.map(({ column, value }) => `${column} = ${value}`), 'last_sync_at = NOW()'].join(', ')}
      WHERE organization_id = $1 AND ms_id = $2`, params);
  if (updated.rowCount || !reply[needed]) return;
  await db.query(
    `INSERT INTO ${table} (organization_id, ms_id, ${set.map(({ column }) => `${column}, `).join('')}last_sync_at)
     VALUES ($1, $2, ${set.map(({ value }) => `${value}, `).join('')}NOW())
     ON CONFLICT (organization_id, ms_id) DO NOTHING`, params);
}

const keepUser = (organizationId: string, user: Record<string, any>) =>
  keepReply('ms_synced_users', organizationId, user, USER_COLUMNS, { ...fromGraphUser(user) }, 'userPrincipalName');

const keepGroup = (organizationId: string, group: Record<string, any>) =>
  keepReply('ms_synced_groups', organizationId, group, GROUP_COLUMNS,
    Object.fromEntries(GROUP_COLUMNS.map(([column, field]) => [column, group?.[field]])), 'displayName');

/**
 * Sync user resource changes to Helios DB
 */
async function syncUserResource(params: SyncParams): Promise<void> {
  const method = params.method.toUpperCase();
  const responseData = params.response.data;
  const organizationId = params.organizationId!;

  // DELETE USER (DELETE)
  if (method === 'DELETE') {
    const userKeys = params.userKeys.map((key) => key.toLowerCase());
    await db.query(`
      DELETE FROM ms_synced_users
      WHERE organization_id = $1
        AND (LOWER(upn) = ANY($2) OR LOWER(ms_id) = ANY($2))
    `, [organizationId, userKeys]);

    logger.info('Synced Microsoft user deletion', { userKeys });
  }

  // CREATE USER (POST) or UPDATE USER (PATCH)
  else if ((method === 'POST' || method === 'PATCH') && responseData?.id) {
    await keepUser(organizationId, responseData);
    logger.info('Synced Microsoft user', { msId: responseData.id });
  }

  // LIST USERS (GET)
  else if (method === 'GET' && Array.isArray(responseData?.value)) {
    for (const user of responseData.value) await keepUser(organizationId, user);
    logger.info('Synced Microsoft user list', { count: responseData.value.length });
  }
}

/**
 * Sync group resource changes to Helios DB
 */
async function syncGroupResource(params: SyncParams): Promise<void> {
  const method = params.method.toUpperCase();
  const responseData = params.response.data;
  const organizationId = params.organizationId!;
  const { about, group: groupKey } = params.reading;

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
  if (about === 'members') {
    if (method === 'POST' && groupKey && params.memberKey) {
      try {
        await heliosMember(groupKey, params.memberKey, 'add');
      } catch {
        logger.warn('proxy member-add mirror failed', { organizationId });
      }
    }
    return;
  }

  // REMOVE MEMBER: DELETE groups/{gid}/members/{uid}/$ref: the membership, never the group.
  if (about === 'member') {
    const userKey = params.memberKey;
    if (method !== 'DELETE' || !groupKey || !userKey) return;
    try {
      await db.query(`
        DELETE FROM ms_group_memberships m
        USING ms_synced_groups g, ms_synced_users u
        WHERE m.group_id = g.id AND m.user_id = u.id
          AND m.organization_id = $1 AND g.ms_id = $2 AND u.ms_id = $3
      `, [organizationId, groupKey, userKey]);
      await db.query(`
        UPDATE ms_synced_groups SET member_count = (SELECT COUNT(*) FROM ms_group_memberships WHERE group_id = ms_synced_groups.id)
        WHERE organization_id = $1 AND ms_id = $2
      `, [organizationId, groupKey]);
      await heliosMember(groupKey, userKey, 'remove');
    } catch {
      logger.warn('proxy member-remove mirror failed', { organizationId });
    }
    logger.info('Synced Microsoft group member removal', { group: groupKey, user: userKey });
    return;
  }

  // CREATE GROUP
  if (method === 'POST' && about === 'groups' && responseData?.id) {
    await keepGroup(organizationId, responseData);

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

  // DELETE GROUP: the group itself
  else if (method === 'DELETE' && about === 'group' && groupKey) {
    await db.query(`
      DELETE FROM ms_synced_groups
      WHERE organization_id = $1
        AND ms_id = $2
    `, [organizationId, groupKey]);
    const groupId = await heliosGroup(groupKey);
    if (groupId) await deleteGroup({ groupId, actorId: params.actorId ?? null, context: params.context });
    logger.info('Synced Microsoft group deletion', { groupKey });
  }

  // LIST GROUPS (GET)
  else if (method === 'GET' && Array.isArray(responseData?.value)) {
    for (const group of responseData.value) await keepGroup(organizationId, group);
    logger.info('Synced Microsoft group list', { count: responseData.value.length });
  }
}

export default microsoftTransparentProxyRouter;
