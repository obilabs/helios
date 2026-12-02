/**
 * Audit Middleware - Automatic API Request Logging
 *
 * This middleware automatically logs all API requests to security_audit_logs.
 * It captures:
 * - WHO: Actor from JWT token (user ID, email)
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

// Fields to always redact from request bodies
const REDACTED_FIELDS = [
  'password',
  'passwordHash',
  'password_hash',
  'confirmPassword',
  'confirm_password',
  'currentPassword',
  'newPassword',
  'token',
  'accessToken',
  'refreshToken',
  'access_token',
  'refresh_token',
  'serviceAccountKey',
  'service_account_key',
  'apiKey',
  'api_key',
  'secret',
  'privateKey',
  'private_key',
];

// Map HTTP methods and routes to semantic action names
export function getActionName(method: string, path: string): string {
  const normalizedPath = path.replace(/\/[0-9a-f-]{36}/gi, '/:id'); // Replace UUIDs with :id

  // Auth actions
  if (path.includes('/auth/login')) return 'auth.login';
  if (path.includes('/auth/refresh')) return 'auth.token.refresh';
  if (path.includes('/auth/password')) return 'auth.password.change';

  // User actions
  if (path.includes('/users')) {
    if (method === 'POST') return 'user.create';
    if (method === 'PUT' || method === 'PATCH') return 'user.update';
    if (method === 'DELETE') return 'user.delete';
    return 'user.read';
  }

  // Organization actions
  if (path.includes('/organization/setup')) return 'organization.setup';
  if (path.includes('/organization')) {
    if (method === 'PUT' || method === 'PATCH') return 'organization.update';
    return 'organization.read';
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
    if (method === 'POST') return 'api.key.create';
    if (method === 'DELETE') return 'api.key.revoke';
    return 'api.key.read';
  }

  // Settings actions
  if (path.includes('/settings')) {
    if (method === 'PUT' || method === 'PATCH') return 'settings.update';
    return 'settings.read';
  }

  // Generic fallback based on method. Name it after the last plain route word
  // (lowercase, hyphenated), never an id, an email address or a username: the
  // last segment produced actions like ":id.delete" and "<address>.delete",
  // which put personal data into the action filter (2026-12-01).
  const resource = normalizedPath
    .split('?')[0]
    .split('/')
    .filter((seg) => /^[a-z][a-z-]*$/.test(seg) && !['api', 'v1'].includes(seg))
    .pop() || 'resource';
  switch (method) {
    case 'POST': return `${resource}.create`;
    case 'PUT':
    case 'PATCH': return `${resource}.update`;
    case 'DELETE': return `${resource}.delete`;
    default: return `${resource}.read`;
  }
}

// Determine action category
function getActionCategory(action: string): string {
  if (action.startsWith('auth.')) return 'auth';
  if (action.startsWith('user.')) return 'admin';
  if (action.startsWith('organization.')) return 'admin';
  if (action.startsWith('module.')) return 'admin';
  if (action.startsWith('api.key.')) return 'api';
  if (action.startsWith('settings.')) return 'admin';
  return 'data';
}

// Recursively redact sensitive fields
export function redactSensitiveData(obj: any, depth = 0): any {
  if (depth > 10) return '[MAX_DEPTH]';
  if (obj === null || obj === undefined) return obj;
  if (typeof obj !== 'object') return obj;

  if (Array.isArray(obj)) {
    return obj.map(item => redactSensitiveData(item, depth + 1));
  }

  // Object.fromEntries defines own properties, so a body key such as
  // "__proto__" stays an ordinary key instead of changing the copy's prototype.
  return Object.fromEntries(
    Object.entries(obj).map(([key, value]) => {
      if (REDACTED_FIELDS.some(field => key.toLowerCase().includes(field.toLowerCase()))) {
        return [key, '[REDACTED]'];
      }
      return [key, typeof value === 'object' ? redactSensitiveData(value, depth + 1) : value];
    })
  );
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
    const outcome = res.statusCode >= 200 && res.statusCode < 400 ? 'success' : 'failure';
    const errorMessage = outcome === 'failure' && responseBody?.error?.message
      ? responseBody.error.message
      : null;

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
        null, // target_identifier - can be enriched by route handlers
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
 * Enrichment helper - call from route handlers to add context to the current request's log
 * This is useful for adding semantic information that the middleware can't infer
 */
export function enrichAuditLog(req: Request, enrichment: {
  targetIdentifier?: string;
  targetType?: string;
  action?: string;
  metadata?: Record<string, any>;
}) {
  // Store enrichment data on request for the middleware to pick up
  (req as any)._auditEnrichment = {
    ...(req as any)._auditEnrichment,
    ...enrichment,
  };
}
