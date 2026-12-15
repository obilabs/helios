/**
 * The audit rows of a Google or Microsoft Graph proxy call.
 *
 * Core's audit log is append-only, so a call is two rows that share one
 * request id, the same pair lib/audited-change.ts writes:
 *   - "<api>.<method>.requested" before anything is forwarded, required: when
 *     it cannot be written the call is refused. It holds the path, the
 *     (redacted) body and query, and the person the caller asked the proxy to
 *     act as, so an attempt is on record even when it is refused or fails.
 *   - "<api>.<method>" when the call ends: the outcome, status, duration,
 *     the relay decision and the (redacted, shortened) answer.
 * The actor is the request's (auditActorOf): a session's account, a service
 * key, or a vendor key as a provider with the person it reported.
 */
import type { Request } from 'express';
import { securityAudit } from '../services/security-audit.service.js';
import { auditActorOf } from './audit-actor.js';
import { auditRequestId } from './audited-change.js';
import { redactSensitiveData } from './audit-redaction.js';

export type ProxyApi = 'google_api' | 'microsoft_graph';

export interface ProxyAuditUpdate {
  status: 'success' | 'failure';
  statusCode: number;
  responseBody?: unknown;
  error?: string;
  duration: number;
  /** The relay decision (allow or deny) when enforcement ran. */
  relayDecision?: unknown;
}

export interface ProxyAudit {
  /** Record how the call ended. Once per call; best-effort. */
  done(update: ProxyAuditUpdate): Promise<void>;
}

const MAX_RESPONSE_CHARS = 5000;

/** Write the request row (required) and return the call's outcome writer. */
export async function openProxyAudit(
  req: Request,
  params: { api: ProxyApi; path: string; impersonatedSubject?: string | null },
): Promise<ProxyAudit> {
  const actor = auditActorOf(req);
  const method = req.method.toLowerCase();
  const subject = params.impersonatedSubject || undefined;
  const base = {
    organizationId: req.user?.organizationId as string,
    actorType: actor.actorType,
    actorId: actor.actorId,
    actorEmail: actor.actorEmail,
    actorIp: req.ip || undefined,
    actorUserAgent: req.get?.('User-Agent') || undefined,
    actionCategory: 'api' as const,
    targetType: params.api,
    targetId: params.path,
    targetIdentifier: `${req.method} ${params.path}` + (subject ? ` as ${subject}` : ''),
    requestId: auditRequestId(req),
    context: actor.context,
  };

  await securityAudit.logRequired({
    ...base,
    action: `${params.api}.${method}.requested`,
    outcome: 'success',
    changesAfter: {
      method: req.method,
      path: params.path,
      // Stored copies pass through the shared redaction: a password sent on is never kept.
      body: redactSensitiveData(req.body),
      query: redactSensitiveData(req.query),
      ...(subject ? { impersonated_subject: subject } : {}),
    },
  });

  let closed = false;
  return {
    async done(update) {
      if (closed) return;
      closed = true;
      await securityAudit.log({
        ...base,
        action: `${params.api}.${method}`,
        outcome: update.status,
        errorMessage: update.error ? String(redactSensitiveData(update.error)) : undefined,
        changesAfter: {
          status_code: update.statusCode,
          duration_ms: update.duration,
          ...(update.responseBody !== undefined && update.responseBody !== null
            ? { response_body: JSON.stringify(redactSensitiveData(update.responseBody)).substring(0, MAX_RESPONSE_CHARS) }
            : {}),
          ...(update.relayDecision ? { relay_decision: update.relayDecision } : {}),
          ...(subject ? { impersonated_subject: subject } : {}),
        },
      });
    },
  };
}
