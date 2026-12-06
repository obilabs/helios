/**
 * Route gate for the API proxies: administrators only.
 *
 * Every route a proxy registers carries this gate, after authentication and
 * before the handler, so nothing is forwarded for a caller the rule in
 * utils/proxy-access.ts refuses. __tests__/proxy-admin-gate.test.ts fails if a
 * proxy route is registered without it.
 *
 * A refusal is a 403 in the standard error shape, and is written to the audit
 * trail by the proxy's own recorder, the same way its other refusals are.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { logger } from '../utils/logger.js';
import { errorResponse } from '../utils/response.js';
import { ErrorCode } from '../types/error-codes.js';
import { recordAuditWriteFailure } from '../lib/audit-write-failures.js';
import { PROXY_ADMIN_REQUIRED, proxyCallerAllowed } from '../utils/proxy-access.js';

export interface ProxyAdminGateOptions {
  /** Name used in logs, e.g. `google-proxy`. */
  source: string;
  /**
   * Only for a proxy whose requests are judged by relay rules: resolves true
   * while those rules are being enforced. Omit it for a proxy the relay does
   * not cover; a key without the `admin` permission is then always refused.
   */
  relayEnforcing?: () => Promise<boolean>;
  /** Write the refused request to the audit trail. */
  recordRefusal: (req: Request, reason: string) => Promise<void>;
}

const gates = new WeakSet<RequestHandler>();

/** True for a handler built by `requireProxyAdmin` (used by the coverage test). */
export function isProxyAdminGate(handler: unknown): boolean {
  return typeof handler === 'function' && gates.has(handler as RequestHandler);
}

export function requireProxyAdmin(options: ProxyAdminGateOptions): RequestHandler {
  const gate = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required');
      return;
    }

    const caller = { role: req.user.role, viaApiKey: !!req.apiKey };
    let allowed: boolean;
    try {
      // The enforcement state only matters for a key without the admin
      // permission, so it is read only then.
      allowed =
        proxyCallerAllowed(caller, false) ||
        (caller.viaApiKey &&
          !!options.relayEnforcing &&
          proxyCallerAllowed(caller, await options.relayEnforcing()));
    } catch (error) {
      logger.error('Could not decide access to the API proxy', {
        source: options.source,
        error: (error as Error)?.message,
      });
      errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Could not check access to the API proxy');
      return;
    }

    if (allowed) {
      next();
      return;
    }

    // Who was refused is in the audit row written below; this line names the route.
    logger.warn('API proxy refused: administrator access required', {
      source: options.source,
      role: req.user.role,
      method: req.method,
      path: req.path,
    });

    // The refusal stands whether or not the audit write succeeds; a failed
    // write is logged and counted, never silent.
    try {
      await options.recordRefusal(req, PROXY_ADMIN_REQUIRED);
    } catch (error) {
      recordAuditWriteFailure({
        action: `${options.source}.refused`,
        actor: req.user.email || req.user.userId,
        source: options.source,
        error,
      });
    }

    errorResponse(res, ErrorCode.FORBIDDEN, 'Administrator access is required to use the API proxy');
  };

  gates.add(gate);
  return gate;
}
