/**
 * The refusals every router shares, in core's error shape
 * (`{ error: { code, message, details? } }`, lib/api-reply.ts).
 *
 * The guards (requirePermission, the session check, the target rule, CSRF,
 * API keys) and the inline checks that repeat them answer through these, so a
 * refusal reads the same on every route. The codes are stable; a client may
 * branch on them:
 *
 *   401 unauthorized              no session, or the account may no longer have one
 *   403 forbidden                 a permission is missing (details.permission names it
 *                                 when one permission decides), or the caller is not
 *                                 the kind of person the route is for
 *   403 owner_only, admin_only, target_refused, own_account
 *   404 not_found
 *   409 last_owner, last_admin    the target rule (lib/account-guard.ts)
 *
 * Statuses are those the guards always answered; only the body moved.
 */
import type { Response } from 'express';
import { CODE_BY_STATUS, errorBody, fail } from './api-reply.js';
import type { ErrorReply } from '@obilabs/core';

/** What the target rule decided, as lib/account-guard.ts returns it. */
export interface RefusedDecision {
  status?: number;
  code?: string;
  error?: string;
}

/** 401: no session, or the account may no longer have one. */
export function refuseSignedOut(res: Response, message = 'Authentication required.'): Response {
  return fail(res, 401, 'unauthorized', message);
}

/** The body of a refusal for a missing permission. */
export function permissionRefusalBody(permission: string, message?: string): ErrorReply {
  return errorBody('forbidden', message ?? `The '${permission}' permission is required.`, { permission });
}

/** 403: the caller does not hold `permission`. */
export function refusePermission(res: Response, permission: string, message?: string): Response {
  return res.status(403).json(permissionRefusalBody(permission, message));
}

/** 403 `forbidden` without a single permission behind it (a role or kind of caller). */
export function refuseForbidden(res: Response, message: string): Response {
  return fail(res, 403, 'forbidden', message);
}

/** The status and body of a target-rule refusal. */
export function targetRefusal(d: RefusedDecision, message?: string): { status: number; body: ErrorReply } {
  const status = d.status ?? 403;
  const code = d.code ?? CODE_BY_STATUS[status] ?? 'forbidden';
  return { status, body: errorBody(code, message ?? d.error ?? 'You cannot change this person.') };
}

/** Sends a target-rule refusal (checkTarget, checkPlatformRelink, checkProxyTargets). */
export function refuseTarget(res: Response, d: RefusedDecision, message?: string): Response {
  const { status, body } = targetRefusal(d, message);
  return res.status(status).json(body);
}
