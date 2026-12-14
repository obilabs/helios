/**
 * Audit Middleware - Automatic API Request Logging
 *
 * This middleware automatically logs all API requests to security_audit_logs.
 * It captures:
 * - WHO: The signed-in actor (user ID, email) or API key
 * - WHAT: Endpoint, method, action type
 * - WHEN: Request timestamp
 * - OUTCOME: Success/failure based on status code
 * - CONTEXT: Request body (sanitized), response summary
 *
 * Combined with database triggers, this provides comprehensive audit coverage:
 * - Middleware: Captures actor context and request details
 * - Triggers: Capture exact data changes (before/after values)
 */

import { Request, Response, NextFunction } from 'express';
import { db } from '../database/connection.js';
import crypto from 'crypto';
import { recordAuditWriteFailure } from '../lib/audit-write-failures.js';
import { redactSensitiveData } from '../lib/audit-redaction.js';
import { auditEnrichment } from '../lib/audit-enrichment.js';

// Routes that should NOT be logged (health checks, static assets, etc.)
const EXCLUDED_ROUTES = [
  '/api/health',
  '/api/v1/health',
  '/favicon.ico',
  '/api/v1/ai/suggestions', // Don't log AI suggestions (too noisy)
];

// Routes that should have their request body excluded from logs (sensitive data)
const SENSITIVE_BODY_ROUTES = [
  '/api/v1/auth/login',
  '/api/v1/auth/register',
  '/api/v1/organization/setup',
  '/api/v1/users', // User creation includes passwords
  '/api/v1/modules/google-workspace/credentials',
  '/api/v1/api-keys',
  '/settings/email', // Email provider credentials (both /api and /api/v1)
];



// security_audit_logs.action is varchar(100).
const MAX_ACTION_LENGTH = 100;

/** The verb for a method. Only a method that reads is ever named a read. */
function methodVerb(method: string): 'create' | 'update' | 'delete' | 'read' {
  switch (method) {
    case 'POST': return 'create';
    case 'PUT':
    case 'PATCH': return 'update';
    case 'DELETE': return 'delete';
    default: return 'read';
  }
}

/**
 * The plain route words of a path (lowercase, hyphenated), in order. Never an
 * id, an email address or a username: naming an action after the last segment
 * produced ":id.delete" and "<address>.delete", which put personal data into
 * the action filter (2026-12-01).
 */
function routeWords(path: string): string[] {
  return path
    .replace(/\/[0-9a-f-]{36}/gi, '/:id') // a uuid is never a route word
    .split('?')[0]
    .split('/')
    .filter((seg) => /^[a-z][a-z-]*$/.test(seg) && !['api', 'v1'].includes(seg))
    // Action names are core's form: lowercase words joined with `_`.
    .map((seg) => seg.replace(/-+/g, '_'));
}

// Map HTTP methods and routes to semantic action names
export function getActionName(method: string, path: string): string {
  const verb = methodVerb(method);

  // Auth actions
  if (path.includes('/auth/login')) return 'auth.sign_in';
  if (path.includes('/auth/refresh')) return 'auth.token.refresh';
  if (path.includes('/auth/password')) return 'auth.password.change';

  // User actions
  if (path.includes('/users')) {
    if (method === 'POST') return 'person.create';
    if (method === 'PUT' || method === 'PATCH') return 'person.update';
    if (method === 'DELETE') return 'person.delete';
    return 'person.read';
  }

  // Organization actions. Named after the sub-resource and the method:
  // "organization.access_groups.members.create", "organization.delegations.delete".
  // Every POST and DELETE under /organization used to be "organization.read",
  // so adding a group member or a mail delegate was stored as a read.
  if (path.includes('/organization/setup')) return 'organization.setup';
  if (path.includes('/organization')) {
    const words = routeWords(path);
    const subResource = words.slice(words.indexOf('organization') + 1);
    const action = ['organization', ...subResource, verb].join('.');
    return action.length <= MAX_ACTION_LENGTH ? action : `organization.${verb}`;
  }

  // Module actions
  if (path.includes('/modules')) {
    if (path.includes('/enable')) return 'module.enable';
    if (path.includes('/disable')) return 'module.disable';
    if (path.includes('/sync')) return 'module.sync';
    if (path.includes('/credentials')) {
      if (method === 'POST' || method === 'PUT') return 'module.credentials.update';
      if (method === 'DELETE') return 'module.credentials.delete';
    }
    return 'module.configure';
  }

  // API key actions
  if (path.includes('/api-keys')) {
    if (method === 'POST') return 'api_key.create';
    if (method === 'DELETE') return 'api_key.revoke';
    return `api_key.${verb}`;
  }

  // Settings actions
  if (path.includes('/settings')) return `settings.${verb}`;

  // Generic fallback based on method, named after the last plain route word.
  const resource = routeWords(path).pop() || 'resource';
  return `${resource}.${verb}`;
}

// Determine action category
function getActionCategory(action: string): string {
  if (action.startsWith('auth.')) return 'auth';
  if (action.startsWith('person.') || action.startsWith('account.')) return 'admin';
  if (action.startsWith('organization.')) return 'admin';
  if (action.startsWith('module.')) return 'admin';
  if (action.startsWith('api_key.')) return 'api';
  if (action.startsWith('settings.')) return 'admin';
  return 'data';
}



/**
 * The full request path, without the query string.
 *
 * `req.path` is relative to where the middleware is mounted, so under
 * `app.use('/api', ...)` a request for `/api/v1/users` reads as `/v1/users` and
 * the route lists above, which are written as full paths, never match.
 */
export function requestPath(req: Pick<Request, 'originalUrl' | 'path'>): string {
  return (req.originalUrl || req.path || '').split('?')[0];
}

const RECORDED = Symbol('auditRecorded');

export async function auditMiddleware(req: Request, res: Response, next: NextFunction) {
  const path = requestPath(req);

  // Skip excluded routes
  if (EXCLUDED_ROUTES.some(route => path.startsWith(route))) {
    return next();
  }

  // Skip GET requests to reduce noise (optional - can be enabled for compliance)
  // if (req.method === 'GET') {
  //   return next();
  // }

  // Only log mutating operations by default
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    return next();
  }

  // One record per request, however many prefixes this is mounted under.
  if ((req as any)[RECORDED]) {
    return next();
  }
  (req as any)[RECORDED] = true;

  const startTime = Date.now();
  const requestId = crypto.randomUUID();

  // Capture request details
  const action = getActionName(req.method, path);
  const actionCategory = getActionCategory(action);

  // NOTE: actor and organization are deliberately NOT read here.
  //
  // This middleware is mounted app-wide (index.ts, `app.use('/api/v1', ...)`)
  // BEFORE the route routers that run authentication, so `req.user` is always
  // undefined at this point. Reading it here captured `undefined` and closed
  // over it, which is why every audit row was written with actor_type
  // 'anonymous', actor_id NULL and organization_id NULL — and, because
  // organization_id is NOT NULL, why every write then failed with 23502 and the
  // audit log showed "no logs" while the app looked healthy.
  //
  // The DB write happens in res.on('finish'), by which point the route's auth
  // middleware HAS populated req.user on this same request object. So the
  // derivation belongs there. See resolveActor() below.

  // Prepare request metadata
  const isSensitiveRoute = SENSITIVE_BODY_ROUTES.some(route => path.includes(route));
  const requestBody = isSensitiveRoute ? '[SENSITIVE]' : redactSensitiveData(req.body);

  // Extract target from URL params or body
  const targetId = req.params.id || req.params.userId || req.body?.id || null;
  const targetType = path.split('/').filter(Boolean)[2] || null; // e.g., /api/v1/users -> users


  // Store original end function
  const originalEnd = res.end;
  let responseBody: any = null;

  // Override res.end to capture response
  res.end = function(chunk?: any, ...args: any[]): Response {
    if (chunk) {
      try {
        responseBody = JSON.parse(chunk.toString());
      } catch {
        responseBody = null;
      }
    }
    return originalEnd.apply(res, [chunk, ...args] as any);
  };

  // Continue with request
  res.on('finish', async () => {
    // Resolved HERE, not at middleware entry — req.user is populated by the
    // route's auth middleware, which runs after this middleware is entered.
    const user = (req as any).user;
    const actorId = user?.id || user?.userId || null;
    const actorType = actorId ? 'user' : (path.includes('/setup') ? 'system' : 'anonymous');
    const actorIdentifier = user?.email || req.ip || 'unknown';
    const organizationId =
      user?.organizationId || user?.organization_id || req.body?.organizationId || null;

    const duration = Date.now() - startTime;
    const { outcome, errorMessage } = auditOutcome(res.statusCode, responseBody);
    // Set by a route through enrichAuditLog(): who the action was about, in
    // words a person searches for (an address), when the URL carries no id.
    const targetIdentifier = auditEnrichment(req).targetIdentifier || null;

    try {
      // previous_hash and record_hash are NOT passed. The BEFORE INSERT
      // trigger from migration 101 assigns chain_seq, hash_version,
      // previous_hash and record_hash itself, under an advisory lock, from the
      // row it is about to write. Anything sent from here was overwritten.
      await db.query(`
        INSERT INTO security_audit_logs (
          actor_id, actor_type, actor_email,
          action, action_category,
          target_type, target_id, target_identifier,
          organization_id,
          outcome, error_message,
          actor_ip, actor_user_agent, request_id,
          changes_after
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::inet, $13, $14, $15)
      `, [
        actorId,
        actorType,
        actorIdentifier, // actor_email
        action,
        actionCategory,
        targetType,
        targetId,
        targetIdentifier,
        organizationId,
        outcome,
        errorMessage,
        req.ip || req.socket.remoteAddress || null, // actor_ip (cast to inet)
        req.get('User-Agent'),
        requestId,
        JSON.stringify({
          http_method: req.method,
          endpoint: path,
          request_body: requestBody,
          response_status: res.statusCode,
          duration_ms: duration,
          // Also here so the audit page's search finds the row by address.
          ...(targetIdentifier ? { target: targetIdentifier } : {}),
        }),
      ]);
    } catch (err) {
      // Best-effort: the request has already been answered. The failure is
      // logged with the action and the actor, and counted for /health.
      recordAuditWriteFailure({
        action,
        actor: actorIdentifier,
        source: 'audit.middleware',
        error: err,
      });
    }
  });

  next();
}

/**
 * The outcome a request is recorded with.
 *
 * The status code alone is not enough: some routes answer 2xx with
 * `success: false` in the body (a lifecycle run answers 207 when it did not
 * go cleanly, and that includes a run the server refused before its first
 * step). Recording those as "success" made the log say an action happened
 * when nothing did. With `success: false` the outcome is `partial` when the
 * body lists steps that completed, otherwise `failure`, and the reasons the
 * body gives are kept as the error message.
 */
export function auditOutcome(
  statusCode: number,
  body: any
): { outcome: 'success' | 'failure' | 'partial'; errorMessage: string | null } {
  const reasons = (): string | null => {
    if (!body || typeof body !== 'object') return null;
    if (typeof body.error?.message === 'string') return body.error.message;
    const list = Array.isArray(body.errors) ? body.errors.filter((e: unknown) => typeof e === 'string') : [];
    if (list.length > 0) return list.join('; ').slice(0, 1000);
    if (typeof body.error === 'string') return body.error.slice(0, 1000);
    return null;
  };

  if (statusCode < 200 || statusCode >= 400) {
    // As before: only the structured error message is kept for an HTTP error.
    const message = typeof body?.error?.message === 'string' ? body.error.message : null;
    return { outcome: 'failure', errorMessage: message };
  }
  if (body && typeof body === 'object' && body.success === false) {
    const completed = Array.isArray(body.data?.stepsCompleted) ? body.data.stepsCompleted.length : 0;
    return { outcome: completed > 0 ? 'partial' : 'failure', errorMessage: reasons() };
  }
  return { outcome: 'success', errorMessage: null };
}

// Routes add context to their own record with enrichAuditLog(). It lives in a
// module with no imports so a route can use it without loading this one.
export { enrichAuditLog } from '../lib/audit-enrichment.js';
