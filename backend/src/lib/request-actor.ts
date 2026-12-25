/**
 * Who made a request, as Mail Search and External Sharing record it in the
 * audit log.
 */
import { randomUUID } from 'crypto';
import type { Request } from 'express';
import type { RevokeActor } from '../services/drive-sharing-audit.service.js';
import type { Actor } from '../services/mail-search.service.js';

export function mailSearchActor(req: Request): Actor {
  return {
    userId: req.user?.userId,
    email: req.user?.email,
    ip: req.ip,
    userAgent: req.get('user-agent') || undefined,
  };
}

/** Both audit rows of a revoke carry this request id. */
export function revokeActor(req: Request): RevokeActor {
  return {
    id: req.user?.userId,
    email: req.user?.email || 'unknown',
    requestId: req.requestId || randomUUID(),
  };
}
