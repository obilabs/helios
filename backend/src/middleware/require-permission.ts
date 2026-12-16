/**
 * The one permission guard.
 *
 * Every route that needs a named permission uses `requirePermission(name)`.
 * The name must be one of Helios's permissions in @obilabs/core; any other
 * name throws when the route is defined, so the server does not start with a
 * guard that cannot be satisfied or that a typo has turned into a no-op.
 *
 * The guard fails closed. A caller passes only when it holds the name
 * (directly or through `admin:full`), and only the caller kind the route
 * accepts is considered:
 *
 *   - 'session' (the default): a signed-in person. The request is
 *     authenticated here (the same checks as every other route), so the guard
 *     is safe on a router without `authenticateToken`. An API key on the same
 *     request is ignored: it cannot stand in for a session.
 *   - 'api_key': an API key (X-API-Key, read by authenticateApiKey). No key
 *     means 401; a signed-in session cannot stand in for a key.
 *   - 'mtp_pairing': an MTP pairing key (authenticateMtpPairing runs first).
 *     The guard itself refuses a key that is not bound yet (`not_paired`), so
 *     it does not rely on requirePairedMtpKey being in the chain. Refusals
 *     keep the MTP contract's frozen shapes (`kind: 'insufficient_scope'`).
 *
 * Session and API key refusals answer core's error shape (lib/refusals.ts):
 * 401 `unauthorized`, 403 `forbidden` with `details.permission`.
 *
 * What a session holds comes from sessionPermissions (utils/roles.ts): the
 * permissions of the account's roles in core (role_permissions), read from
 * the database on every request.
 *
 * `requirePermission(['a:write', 'b:write'])` needs every name in the list
 * (a route whose action is two things at once, such as creating a person and
 * setting their password). The guard is the only route guard: a static test
 * (route-guard-only-permissions.test.ts) refuses any other.
 */
import { Request, Response, NextFunction, RequestHandler } from 'express';
import { hasPermission, isPermission, type HeliosPermission } from '@obilabs/core';
import { authenticateToken } from './auth.js';
import { sessionPermissions } from '../utils/roles.js';
import { logger } from '../utils/logger.js';
import { refusePermission, refuseSignedOut } from '../lib/refusals.js';

export type PermissionCaller = 'session' | 'api_key' | 'mtp_pairing';

export interface RequirePermissionOptions {
  /** Which kind of caller the route accepts. Default 'session'. */
  from?: PermissionCaller;
}

const CALLERS: readonly PermissionCaller[] = ['session', 'api_key', 'mtp_pairing'];

/** 403 `forbidden`, naming the permission in `details.permission` (lib/refusals.ts). */
function refuse(res: Response, permission: HeliosPermission): void {
  refusePermission(res, permission);
}

export function requirePermission(
  required: HeliosPermission | readonly HeliosPermission[],
  options: RequirePermissionOptions = {},
): RequestHandler {
  const names: readonly HeliosPermission[] = Array.isArray(required) ? required : [required as HeliosPermission];
  if (names.length === 0) throw new Error('requirePermission: no permission named');
  for (const name of names) {
    if (!isPermission('helios', name)) {
      throw new Error(`requirePermission: '${String(name)}' is not a Helios permission in @obilabs/core`);
    }
  }
  const holdsAll = (held: readonly string[]): HeliosPermission | null =>
    names.find((name) => !hasPermission(held, name)) ?? null;
  const from = options.from ?? 'session';
  if (!CALLERS.includes(from)) {
    throw new Error(`requirePermission: unknown caller kind '${String(from)}'`);
  }

  if (from === 'api_key') {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (!req.apiKey) {
        refuseSignedOut(res, 'An API key is required.');
        return;
      }
      const held = Array.isArray(req.apiKey.permissions) ? req.apiKey.permissions : [];
      const missing = holdsAll(held);
      if (missing) {
        logger.warn('API key refused: permission not held', {
          required: missing,
          path: req.path,
        });
        refuse(res, missing);
        return;
      }
      next();
    };
  }

  if (from === 'mtp_pairing') {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (!req.mtpPairing) {
        res.status(401).json({
          success: false,
          kind: 'invalid_key',
          error: 'Not authenticated',
          message: 'MTP pairing authentication required',
        });
        return;
      }
      // Checked here as well as in requirePairedMtpKey, so a route that
      // leaves that middleware out still refuses a key that is not bound.
      if (!req.mtpPairing.pairedAt) {
        res.status(403).json({
          success: false,
          kind: 'not_paired',
          error: 'Pairing not completed',
          message: 'Complete POST /api/v1/mtp/handshake before using this endpoint',
        });
        return;
      }
      const scopes = Array.isArray(req.mtpPairing.scopes) ? req.mtpPairing.scopes : [];
      const missing = holdsAll(scopes);
      if (missing) {
        logger.warn('MTP action refused: insufficient scope', {
          keyId: req.mtpPairing.id,
          required: missing,
          path: req.path,
        });
        res.status(403).json({
          success: false,
          kind: 'insufficient_scope',
          error: 'Insufficient scope',
          message: `This action requires the '${missing}' scope, which this pairing was not granted`,
        });
        return;
      }
      next();
    };
  }

  return (req: Request, res: Response, next: NextFunction) =>
    authenticateToken(req, res, () => {
      const missing = req.user ? holdsAll(sessionPermissions(req.user)) : names[0];
      if (missing) {
        logger.warn('Session refused: permission not held', {
          userId: req.user?.userId,
          required: missing,
          path: req.path,
        });
        return refuse(res, missing);
      }
      next();
    });
}
