/**
 * The audit rows of a Google or Microsoft Graph proxy call.
 *
 * Core's audit log is append-only, so a call is two rows that share one
 * request id, the same pair lib/audited-change.ts writes:
 *   - "<api>.<method>.requested" before anything is forwarded, required: when
 *     it cannot be written the call is refused. It holds the path, the
 *     (redacted) body and query, and the person the caller asked the proxy to
 *     act as, so an attempt is on record even when it is refused or fails.
 *   - "<api>.<method>" when the call ends: the outcome, the status Google or
 *     Microsoft answered (or the error), duration, the relay decision and the
 *     size of the answer. The answer itself is not kept: it can list other
 *     people, and an audit row can never be changed afterwards. Of a transfer of
 *     files its number is, and whether it is over (lib/started-transfers.ts).
 * The actor is the request's (auditActorOf): a session's account, a service
 * key, or a vendor key as a provider with the person it reported.
 */
import type { Request } from 'express';
import { securityAudit } from '../services/security-audit.service.js';
import { auditActorOf } from './audit-actor.js';
import { auditRequestId } from './audited-change.js';
import { redactSensitiveData } from './audit-redaction.js';
import { relayedTransfer } from './started-transfers.js';

export type ProxyApi = 'google_api' | 'microsoft_graph';

export interface ProxyAuditUpdate {
  status: 'success' | 'failure';
  statusCode: number;
  responseBody?: unknown;
  error?: string;
  duration: number;
  /** The relay decision (allow or deny) when enforcement ran. */
  relayDecision?: unknown;
  /** The path sent, when an account in it was given by its id instead of the name the caller wrote. */
  sentPath?: string;
  /** The ids of accounts read at the vendor for this call. */
  accountIds?: string[];
}

export interface ProxyAudit {
  /**
   * Record how the call ended. Once per call: after the outcome row is
   * written, later calls do nothing. True when the row is written (now or
   * before); false when it could not be, and a later call tries again. Never
   * throws: the call has already happened.
   */
  done(update: ProxyAuditUpdate): Promise<boolean>;
}

/** The size in bytes of an answer as JSON, or null when it has none. */
export function responseSize(body: unknown): number | null {
  if (body === undefined || body === null) return null;
  try {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return text === undefined ? null : Buffer.byteLength(text, 'utf8');
  } catch {
    return null;
  }
}

/** U+0000 as U+FFFD, in names and values: the database cannot keep it. */
const storable = (value: unknown): unknown => {
  const text = JSON.stringify(value);
  return text === undefined ? undefined : JSON.parse(text.replace(/\\(u0000|[^])/g, (as, what) => (what === 'u0000' ? '\ufffd' : as)));
};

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
      body: storable(redactSensitiveData(req.body)),
      query: storable(redactSensitiveData(req.query)),
      ...(subject ? { impersonated_subject: subject } : {}),
    },
  });

  let closed = false;
  return {
    async done(update) {
      if (closed) return true;
      const transfer = params.api === 'google_api' && update.status === 'success' ? relayedTransfer(req.method, params.path, update.responseBody) : null;
      try {
        await securityAudit.logRequired({
          ...base,
          action: `${params.api}.${method}`,
          outcome: update.status,
          errorMessage: update.error ? String(redactSensitiveData(update.error)) : undefined,
          changesAfter: {
            status_code: update.statusCode,
            duration_ms: update.duration,
            response_bytes: responseSize(update.responseBody),
            ...(update.relayDecision ? { relay_decision: update.relayDecision } : {}),
            ...(transfer ? { transfer } : {}),
            ...(update.sentPath ? { sent_path: update.sentPath } : {}),
            ...(update.accountIds?.length ? { account_ids: update.accountIds } : {}),
            ...(subject ? { impersonated_subject: subject } : {}),
          },
        });
        closed = true;
        return true;
      } catch {
        // logRequired has logged and counted the failure (/health).
        return false;
      }
    },
  };
}
