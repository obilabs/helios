/**
 * Route-level limits for password checks, on top of the app-wide limit in
 * index.ts (which is sized for an admin page that issues many calls).
 *
 * Built on express-rate-limit, the limiter index.ts already uses. These stay
 * on whatever RATE_LIMIT_ENABLED says: they only count refused attempts, so
 * normal use, scripts that sign in correctly and local development are not
 * slowed down.
 */
import type { Request, RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { errorResponse } from '../utils/response.js';
import { ErrorCode } from '../types/error-codes.js';

const FIFTEEN_MINUTES = 15 * 60 * 1000;

/** Refused password attempts allowed per window, per address and per account. */
export const SIGN_IN_ATTEMPTS = 10;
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
      errorResponse(res, ErrorCode.RATE_LIMIT_EXCEEDED, options.message);
    },
  });
}

function accountKey(req: Request): string {
  const raw = (req.body as { email?: unknown } | undefined)?.email;
  const email = typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, 254) : '';
  return `account:${email}`;
}

/**
 * Two limits for an email-and-password sign-in: one per visitor address
 * (many accounts tried from one place) and one per account email (one account
 * tried from many places). Each instance keeps its own counts.
 */
export function signInLimits(): RequestHandler[] {
  const message = 'Too many sign-in attempts. Wait 15 minutes and try again.';
  return [
    limit({ max: SIGN_IN_ATTEMPTS, key: (req) => `address:${req.ip ?? ''}`, message }),
    limit({ max: SIGN_IN_ATTEMPTS, key: accountKey, message }),
  ];
}

/** A per-person limit for a signed-in route; mount after authentication. */
export function perUserLimit(max: number, message: string): RequestHandler {
  return limit({
    max,
    key: (req) => `user:${(req as any).user?.userId ?? req.ip ?? ''}`,
    message,
  });
}
