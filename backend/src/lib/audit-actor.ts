/**
 * The audit actor of a request, kept apart from the audit service (which
 * holds the database) so a test that mocks the service still has it.
 *
 * Core's actor types: a signed-in person (`account`), an API key
 * (`api_key`), an outside firm through a vendor or MTP pairing key
 * (`provider`), or Helios itself (`system`).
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

/**
 * The audit actor of a request. A key is the key, never the session: a vendor
 * or MTP pairing key is a provider (with the person the firm reported), a
 * service key an api_key. A session is its account. Nothing is the system.
 */
export function auditActorOf(req: Request): RequestActor {
  const r = req as Request & {
    apiKey?: { id: string; type?: string };
    actorContext?: { name?: string; email?: string; clientReference?: string };
    mtpPairing?: { id: string };
    mtpActor?: { email?: string };
    user?: { userId?: string; id?: string; email?: string };
  };
  if (r.mtpPairing?.id) {
    return {
      actorType: 'provider',
      actorId: r.mtpPairing.id,
      actorEmail: r.mtpActor?.email || undefined,
      context: { key_type: 'mtp_pairing' },
    };
  }
  if (r.apiKey?.id) {
    if (r.apiKey.type === 'vendor' || r.apiKey.type === 'helios-mtp-pairing') {
      return {
        actorType: 'provider',
        actorId: r.apiKey.id,
        actorEmail: r.actorContext?.email || undefined,
        context: {
          key_type: r.apiKey.type === 'vendor' ? 'vendor' : 'mtp_pairing',
          reported_name: r.actorContext?.name || undefined,
          ticket_reference: r.actorContext?.clientReference || undefined,
        },
      };
    }
    return { actorType: 'api_key', actorId: r.apiKey.id, context: { key_type: r.apiKey.type || 'service' } };
  }
  const accountId = r.user?.userId || r.user?.id;
  if (accountId) return { actorType: 'account', actorId: accountId, actorEmail: r.user?.email || undefined };
  return { actorType: 'system' };
}
