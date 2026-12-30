import crypto from 'crypto';
import { hasSessionCookie } from '../lib/audit-actor.js';
import { Request, Response, NextFunction } from 'express';
import { fail } from '../lib/api-reply.js';
import { useSecureCookies } from '../config/public-address.js';

/**
 * CSRF protection for cookie-authenticated requests (double-submit token).
 *
 * The browser app authenticates with a session cookie, which the browser
 * attaches automatically. For state-changing requests that rely on that cookie,
 * the client must also echo a token in a header:
 *
 *   1. Every response to a request without the `helios_csrf` cookie sets one
 *      (random, readable by the page's own JavaScript, SameSite=Strict).
 *   2. POST / PUT / PATCH / DELETE carrying a session cookie must send
 *      `X-CSRF-Token` equal to that cookie. Another site can neither read the
 *      cookie nor add a custom header without passing CORS, so it cannot forge
 *      the pair.
 *
 * Not checked:
 *   - GET / HEAD / OPTIONS (must not change state);
 *   - requests without a session cookie (nothing ambient to ride on — setup
 *     wizard, sign-in, integrations);
 *   - requests carrying `X-API-Key` (an explicit credential a browser never
 *     adds on its own). An `Authorization` header is not a sign-in on the
 *     session routes, so it does not skip the check;
 *   - machine routes (MTP pairing, training contract API), which authenticate
 *     with a bearer or API key only.
 *
 * A refusal is 403 `{ error: { code: 'csrf_failed', message } }`.
 *
 * The frontend adds the header for every same-origin state-changing fetch
 * (frontend/src/lib/csrf.ts).
 */

export const CSRF_COOKIE = 'helios_csrf';
export const CSRF_HEADER = 'X-CSRF-Token';


const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Machine-to-machine routers: bearer / API-key authentication only. */
const MACHINE_ROUTE_PREFIXES = ['/api/v1/mtp/', '/api/v1/training/v1/'];

function isMachineRoute(path: string): boolean {
  return MACHINE_ROUTE_PREFIXES.some((prefix) => path.startsWith(prefix) || `${path}/` === prefix);
}


/**
 * An API key request under /api/v1, where the key middleware runs (and
 * refuses a key sent with a session cookie). Elsewhere the header buys
 * nothing: /api/auth and the rest are checked as usual. Matched without
 * regard to case, as Express routes.
 */
function hasApiKey(req: Request): boolean {
  return Boolean(req.headers['x-api-key']) && /^\/api\/v1\//i.test(req.path);
}

/** Constant-time comparison of the cookie token and the header token. */
export function verifyCsrfToken(cookieToken: unknown, headerToken: unknown): boolean {
  if (typeof cookieToken !== 'string' || typeof headerToken !== 'string') return false;
  const cookie = Buffer.from(cookieToken);
  const header = Buffer.from(headerToken);
  if (cookieToken.length < 32 || cookie.length !== header.length) return false;
  return crypto.timingSafeEqual(cookie, header);
}

export function csrfProtection(req: Request, res: Response, next: NextFunction) {
  // Requires cookie-parser to have run (index.ts mounts this right after it).
  const cookieToken = req.cookies.helios_csrf;

  if (typeof cookieToken !== 'string' || cookieToken.length < 32) {
    res.cookie(CSRF_COOKIE, crypto.randomBytes(32).toString('hex'), {
      httpOnly: false, // the page must read it to echo it back
      sameSite: 'strict',
      secure: useSecureCookies(),
      path: '/',
    });
  }

  if (
    SAFE_METHODS.has(req.method) ||
    !hasSessionCookie(req) ||
    hasApiKey(req) ||
    isMachineRoute(req.path)
  ) {
    return next();
  }

  if (!verifyCsrfToken(cookieToken, req.get(CSRF_HEADER))) {
    return fail(res, 403, 'csrf_failed', 'Missing or invalid CSRF token. Reload the page and try again.');
  }

  next();
}
