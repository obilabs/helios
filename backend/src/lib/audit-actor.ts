/**
 * The audit actor of a request, kept apart from the audit service (which
 * holds the database) so a test that mocks the service still has it.
 *
 * Core's actor types: a signed-in person (`account`), an API key
 * (`api_key`), an outside firm through a vendor or MTP pairing key
 * (`provider`), or Helios itself (`system`).
 *
 * The actor is set once, by the middleware that decides which credential
 * authorised the request: the session check (middleware/auth.ts), API key
 * auth (middleware/api-key-auth.ts) or MTP pairing auth
 * (middleware/mtp-auth.ts). A request that carries a session and a key is
 * refused before either is used (hasSessionCookie below), so every audit row
 * of one request names the same actor. Nothing set means `system`.
 */
import type { Request } from 'express';

export type ActorType = 'account' | 'api_key' | 'provider' | 'system';

/** Who made a request, as an audit actor. */
export interface RequestActor {
  actorType: ActorType;
  actorId?: string;
  actorEmail?: string;
  /** For changes_after._audit: the key's type, a provider's reported name and ticket. */
  context?: Record<string, unknown>;
}

type WithActor = Request & { auditActor?: RequestActor };

/**
 * Record the credential that authorised the request. Called once, where auth
 * is decided. A second call may only add detail to the same credential (the
 * MTP technician, read after the pairing key); naming a different actor
 * throws, because one request has one actor.
 */
export function setAuditActor(req: Request, actor: RequestActor): void {
  const r = req as WithActor;
  const prev = r.auditActor;
  if (prev && (prev.actorType !== actor.actorType || prev.actorId !== actor.actorId)) {
    throw new Error('setAuditActor: this request already has a different audit actor');
  }
  r.auditActor = prev
    ? {
        ...prev,
        actorEmail: actor.actorEmail ?? prev.actorEmail,
        context: { ...(prev.context ?? {}), ...(actor.context ?? {}) },
      }
    : actor;
}

/** The audit actor of a request: the credential that authorised it, else the system. */
export function auditActorOf(req: Request): RequestActor {
  return (req as WithActor).auditActor ?? { actorType: 'system' };
}

/**
 * The signed-in person behind a request, with the address and browser it came
 * from, as the fields of `securityAudit.log()`. For routes only a session reaches.
 */
export function sessionActor(req: Request): {
  actorId?: string;
  actorEmail?: string;
  actorIp?: string;
  actorUserAgent?: string;
  organizationId?: string;
} {
  const user = (req as any).user || {};
  return {
    actorId: user.userId || user.id || undefined,
    actorEmail: user.email || undefined,
    actorIp: req.ip || undefined,
    actorUserAgent: req.get('User-Agent') || undefined,
    organizationId: user.organizationId || undefined,
  };
}

/** The session's account id, or null when the request was not made by a signed-in person. */
export function accountActorId(req: Request): string | null {
  const actor = auditActorOf(req);
  return actor.actorType === 'account' ? actor.actorId ?? null : null;
}

/** better-auth session cookies (cookiePrefix 'helios'; `__Secure-` in production). */
export const SESSION_COOKIES = ['helios.session_token', '__Secure-helios.session_token'] as const;

/** True when the request carries a session cookie. */
export function hasSessionCookie(req: Request): boolean {
  const cookies = (req as Request & { cookies?: Record<string, unknown> }).cookies ?? {};
  if (SESSION_COOKIES.some((name) => typeof cookies[name] === 'string' && cookies[name] !== '')) return true;
  // Without cookie-parser (some tests), read the header.
  const header = req.headers?.cookie;
  return typeof header === 'string' && SESSION_COOKIES.some((name) => header.includes(`${name}=`));
}

/** The answer to a request that carries both a session and a key. */
export const BOTH_CREDENTIALS = {
  success: false,
  error: 'Send one credential',
  kind: 'two_credentials',
  message:
    'This request carries a signed-in session and an API key. Send the key from a client that is not signed in (no session cookie), or sign in without a key.',
} as const;
