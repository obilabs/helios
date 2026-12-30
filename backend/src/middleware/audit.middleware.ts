/**
 * Audit Middleware - Automatic API Request Logging
 *
 * This middleware records every mutating API request in core's audit_logs,
 * through the one audit writer (services/security-audit.service.ts).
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
import { securityAudit, type ActionCategory } from '../services/security-audit.service.js';
import { auditActorOf } from '../lib/audit-actor.js';
import { auditRequestId } from '../lib/audited-change.js';
import { redactSensitiveData } from '../lib/audit-redaction.js';
import { auditEnrichment } from '../lib/audit-enrichment.js';
import { logger } from '../utils/logger.js';
import { inBackground } from '../lib/background.js';

// Requests about a person: their body is kept as field names only. The
// person is the row's target; values (names, addresses, phone numbers) would
// stay in a row that can never be changed.
const PERSON_BODY_ROUTES = ['/users', '/people', '/person', '/me', '/profile'];

const UUID_IN_PATH = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** The target of a request: the last id in its path. Never from the body, which the caller chooses. */
export function pathTargetId(path: string): string | null {
  const ids = path.match(UUID_IN_PATH);
  return ids ? ids[ids.length - 1].toLowerCase() : null;
}

/**
 * Rows for requests nobody signed in for are capped: per address and in all,
 * per minute. Anyone can send those requests, and every row is kept for good.
 * Skipped rows are counted and reported in the log once a minute.
 */
export const UNAUTHENTICATED_CAP = { perAddress: 30, total: 300, windowMs: 60_000 };
const unauthenticated = { windowStart: 0, total: 0, skipped: 0, byAddress: new Map<string, number>() };

export function allowUnauthenticatedRow(address: string, now = Date.now()): boolean {
  if (now - unauthenticated.windowStart >= UNAUTHENTICATED_CAP.windowMs) {
    if (unauthenticated.skipped > 0) {
      logger.warn('Audit rows for unauthenticated requests were capped', { skipped: unauthenticated.skipped });
    }
    unauthenticated.windowStart = now;
    unauthenticated.total = 0;
    unauthenticated.skipped = 0;
    unauthenticated.byAddress.clear();
  }
  const fromAddress = unauthenticated.byAddress.get(address) ?? 0;
  if (fromAddress >= UNAUTHENTICATED_CAP.perAddress || unauthenticated.total >= UNAUTHENTICATED_CAP.total) {
    unauthenticated.skipped++;
    return false;
  }
  unauthenticated.byAddress.set(address, fromAddress + 1);
  unauthenticated.total++;
  return true;
}

/** For tests: start a fresh window. */
export function resetUnauthenticatedCap(): void {
  unauthenticated.windowStart = 0;
  unauthenticated.total = 0;
  unauthenticated.skipped = 0;
  unauthenticated.byAddress.clear();
}

// Routes that should NOT be logged (health checks, static assets, etc.)
const EXCLUDED_ROUTES = [
  '/api/v1/health',
  '/favicon.ico',
  '/api/v1/ai/suggestions', // Don't log AI suggestions (too noisy)
];

/**
 * Requests whose body is never stored (passwords, keys, provider credentials):
 * the row says '[SENSITIVE]'. Prefixes of real routes, matched without regard
 * to case as Express routes; __tests__/api-mount.test.ts checks each is served.
 */
export const SENSITIVE_BODY_ROUTES = [
  '/api/v1/auth/setup-password',
  '/api/v1/organization/setup',
  '/api/v1/organization/api-keys',
  '/api/v1/modules/google-workspace/', // test, configure: the service account file
  '/api/v1/google-workspace/setup',
  '/api/v1/google-workspace/test-credentials',
  '/api/v1/microsoft/connect', // client secret
  '/api/v1/microsoft/test',
  '/api/v1/settings/email', // email provider credentials
];

/** The request body as the audit row stores it. */
export function auditedRequestBody(path: string, body: unknown): unknown {
  const lower = path.toLowerCase();
  if (SENSITIVE_BODY_ROUTES.some((route) => lower.startsWith(route))) return '[SENSITIVE]';
  if (PERSON_BODY_ROUTES.some((route) => lower.includes(route))) {
    return body && typeof body === 'object' && !Array.isArray(body) ? { fields: Object.keys(body) } : undefined;
  }
  return redactSensitiveData(body);
}



// Kept short enough to read and filter on.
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
  if (path.includes('/auth/password')) return 'auth.password.change';

  // User actions
  if (path.includes('/users')) {
    if (method === 'POST') return 'person.create';
    if (method === 'PUT' || method === 'PATCH') return 'person.update';
    if (method === 'DELETE') return 'person.delete';
    return 'person.read';
  }

  // Organization actions. Named after the sub-resource and the method:
  // "organization.groups.members.create", "organization.delegations.delete".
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
function getActionCategory(action: string): ActionCategory {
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
  // The same id as any row a route or the database writes for this request.
  const requestId = auditRequestId(req);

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
  // derivation belongs there (auditActorOf in the 'finish' handler).

  // Prepare request metadata
  const requestBody = auditedRequestBody(path, req.body);

  // The target is the last id in the path.
  const targetId = pathTargetId(path);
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
  res.on('finish', () => inBackground('Recording a request in the audit log', record()));
  async function record(): Promise<void> {
    // Resolved HERE, not at middleware entry: req.user, req.apiKey and
    // req.mtpPairing are set by the route's auth middleware, which runs after
    // this middleware is entered.
    const user = (req as any).user;
    const actor = auditActorOf(req);
    // Core has no anonymous actor. A request nobody signed in for (first-run
    // setup, a refused call) is the system's, and _audit.caller says which.
    const address = req.ip || req.socket.remoteAddress || 'unknown';
    if (actor.actorType === 'system') {
      if (!allowUnauthenticatedRow(address)) return;
      actor.context = { caller: path.includes('/setup') ? 'setup' : 'unauthenticated' };
    }
    const organizationId =
      (req as any).mtpPairing?.organizationId || (req as any).apiKey?.organizationId ||
      user?.organizationId || user?.organization_id || null;

    const duration = Date.now() - startTime;
    const { outcome, errorMessage } = auditOutcome(res.statusCode, responseBody);
    // Set by a route through enrichAuditLog(): who the action was about, in
    // words a person searches for (an address), when the URL carries no id.
    const targetIdentifier = auditEnrichment(req).targetIdentifier || undefined;

    // Best-effort: the request has already been answered. A failed write is
    // logged with the action and the actor, and counted for /health.
    await securityAudit.log({
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorEmail: actor.actorEmail,
      actorIp: address === 'unknown' ? undefined : address,
      actorUserAgent: req.get('User-Agent') || undefined,
      action,
      actionCategory,
      targetType: targetType || undefined,
      targetId: targetId ? String(targetId) : undefined,
      targetIdentifier,
      organizationId,
      requestId,
      outcome,
      errorMessage: errorMessage || undefined,
      context: actor.context,
      changesAfter: {
        http_method: req.method,
        endpoint: path,
        request_body: requestBody,
        response_status: res.statusCode,
        duration_ms: duration,
        // Also here so the audit page's search finds the row by address.
        ...(targetIdentifier ? { target: targetIdentifier } : {}),
      },
    }, 'audit.middleware');
  }

  next();
}

/**
 * The outcome a request is recorded with.
 *
 * The status code alone is not enough: some routes answer 2xx with
 * `success: false` in the body (a lifecycle run answers 207 when it did not
 * go cleanly, and that includes a run the server refused before its first
 * step). Recording those as "success" made the log say an action happened
 * when nothing did. With `success: false`, or a run that answers
 * `{ data: { succeeded: false, steps_completed, ..., errors } }` (the lifecycle
 * runs on core's shapes), the outcome is `partial` when the body lists steps
 * that completed, otherwise `failure`, and the reasons the body gives are kept
 * as the error message.
 */
export function auditOutcome(
  statusCode: number,
  body: any
): { outcome: 'success' | 'failure' | 'partial'; errorMessage: string | null } {
  const reasons = (): string | null => {
    if (!body || typeof body !== 'object') return null;
    if (typeof body.error?.message === 'string') return body.error.message;
    const given = Array.isArray(body.errors) ? body.errors : Array.isArray(body.data?.errors) ? body.data.errors : [];
    const list = given.filter((e: unknown) => typeof e === 'string');
    if (list.length > 0) return list.join('; ').slice(0, 1000);
    if (typeof body.error === 'string') return body.error.slice(0, 1000);
    return null;
  };

  if (statusCode < 200 || statusCode >= 400) {
    // As before: only the structured error message is kept for an HTTP error.
    const message = typeof body?.error?.message === 'string' ? body.error.message : null;
    return { outcome: 'failure', errorMessage: message };
  }
  const notClean = body && typeof body === 'object' && (body.success === false || body.data?.succeeded === false);
  if (notClean) {
    const completed = Array.isArray(body.data?.steps_completed) ? body.data.steps_completed.length : 0;
    return { outcome: completed > 0 ? 'partial' : 'failure', errorMessage: reasons() };
  }
  return { outcome: 'success', errorMessage: null };
}

// Routes add context to their own record with enrichAuditLog(). It lives in a
// module with no imports so a route can use it without loading this one.
export { enrichAuditLog } from '../lib/audit-enrichment.js';
