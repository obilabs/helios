/**
 * Route-level limits for password checks, on top of the app-wide limit in
 * index.ts (which is sized for an admin page that issues many calls).
 *
 * Built on express-rate-limit, the limiter index.ts already uses. These stay
 * on whatever RATE_LIMIT_ENABLED says: they only count refused attempts, so
 * normal use, scripts that sign in correctly and local development are not
 * slowed down.
 */
import type { Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { fail } from '../lib/api-reply.js';
import { onMtpPath } from '../lib/mtp-surface.js';

const FIFTEEN_MINUTES = 15 * 60 * 1000;

/** What the app-wide limit (index.ts) says when an address has used its budget. */
export const APP_LIMIT_MESSAGE = 'Too many requests from this address. Wait a few minutes and try again.';

/**
 * Every rate-limit refusal: 429 `rate_limited` in core's error shape
 * (lib/api-reply.ts). The app-wide limit, the password-check limit and the
 * sign-in limits (middleware/sign-in-limits.ts) all answer through this.
 */
export function refuseTooMany(res: Response, message: string): Response {
  return fail(res, 429, 'rate_limited', message);
}

/**
 * The handler of the app-wide limit in index.ts. The MTP surface's contract
 * is frozen, so it keeps its older body there.
 */
export function appLimitRefusal(req: Request, res: Response): void {
  if (onMtpPath(req.originalUrl ?? req.path)) {
    res.status(429).json({ error: 'Too many requests from this IP, please try again later.' });
    return;
  }
  refuseTooMany(res, APP_LIMIT_MESSAGE);
}

/** Refused current-password checks allowed per window, per signed-in person. */
export const PASSWORD_CHANGE_ATTEMPTS = 5;

function limit(options: {
  max: number;
  key: (req: Request) => string;
  message: string;
}): RequestHandler {
  return rateLimit({
    windowMs: FIFTEEN_MINUTES,
    max: options.max,
    // Only refused attempts count (a 4xx or 5xx answer).
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: options.key,
    handler: (_req, res) => {
      refuseTooMany(res, options.message);
    },
  });
}

/** A per-person limit for a signed-in route; mount after authentication. */
export function perUserLimit(max: number, message: string): RequestHandler {
  return limit({
    max,
    key: (req) => `user:${(req as any).user?.userId ?? req.ip ?? ''}`,
    message,
  });
}
