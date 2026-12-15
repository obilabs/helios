/**
 * An audited change to who can reach what: group membership, a group itself, a
 * mail delegation.
 *
 * The request is recorded first, as "<action>.requested", and the change is
 * refused when that row cannot be written. The outcome is recorded afterwards
 * as "<action>", under the same request id. This is the same pair the share
 * and app revokes write; it lives here so every route does it the same way.
 */
import { randomUUID } from 'crypto';
import type { Request, Response } from 'express';
import { securityAudit, type AuditAction, type Outcome } from '../services/security-audit.service.js';
import { auditActorOf } from './audit-actor.js';

/** What the admin is told when the request row could not be written. */
export const AUDIT_REFUSAL =
  'Not changed: the action could not be recorded in the audit log. Nothing was changed.';

export interface AuditedChange {
  /** The outcome's action name. The request row is this plus ".requested". */
  action: AuditAction;
  targetType: string;
  /** The target's Helios id, when it has one yet. */
  targetId?: string;
  /** Shown as the description on the Audit Log page: name what is changed. */
  targetIdentifier: string;
  /** The state before the change, and what was asked for. */
  changesBefore?: Record<string, any>;
}

export interface OpenAudit {
  /** Record how the change ended. Best-effort: the change has already happened. */
  done(
    outcome: Outcome,
    result?: { errorMessage?: string; changesAfter?: Record<string, any>; targetId?: string }
  ): Promise<void>;
}

/**
 * Record the request. Returns null when it could not be recorded, and the
 * caller must then change nothing and answer with AUDIT_REFUSAL.
 */
/**
 * The request id the audit rows of one request share. Made here, not taken
 * from the caller's X-Request-ID (which only correlates logs), so two
 * requests never share one in the audit log. Kept on the request, so rows
 * the database writes for the same change (group members,
 * lib/group-members.ts) carry it too.
 */
export function auditRequestId(req: Request): string {
  const r = req as Request & { auditRequestId?: string };
  if (!r.auditRequestId) r.auditRequestId = randomUUID();
  return r.auditRequestId;
}

export async function beginAudit(req: Request, change: AuditedChange): Promise<OpenAudit | null> {
  const actor = auditActorOf(req);
  const entry = {
    organizationId: req.user?.organizationId as string,
    actorType: actor.actorType,
    actorId: actor.actorId,
    actorEmail: actor.actorEmail,
    context: actor.context,
    actorIp: req.ip || undefined,
    actorUserAgent: req.get('User-Agent') || undefined,
    targetType: change.targetType,
    targetId: change.targetId,
    targetIdentifier: change.targetIdentifier,
    changesBefore: change.changesBefore,
    requestId: auditRequestId(req),
  };

  try {
    await securityAudit.logRequired({ ...entry, action: `${change.action}.requested`, outcome: 'success' });
  } catch {
    return null;
  }

  // One outcome per request: a later error handler must not add a second.
  let closed = false;
  return {
    async done(outcome, result = {}) {
      if (closed) return;
      const id = await securityAudit.log({
        ...entry,
        action: change.action,
        outcome,
        ...(result.targetId ? { targetId: result.targetId } : {}),
        ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
        ...(result.changesAfter ? { changesAfter: result.changesAfter } : {}),
      });
      // Closed only once the outcome is on record, so a later call can still write it.
      if (id) closed = true;
    },
  };
}

/**
 * Close the audit when the answer goes out, if the route has not: an early
 * refusal or an error answer is recorded as a failure, with its status, so a
 * request row never stands without an outcome because a route returned early.
 */
export function closeAuditOnFinish(res: Response, audit: OpenAudit): void {
  res.once('finish', () => {
    const ok = res.statusCode < 400;
    void audit.done(ok ? 'success' : 'failure', ok ? {} : { errorMessage: `Answered ${res.statusCode}` })
      .catch((): undefined => undefined);
  });
}
