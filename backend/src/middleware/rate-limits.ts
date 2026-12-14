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

/** A per-person limit for a signed-in route; mount after authentication. */
export function perUserLimit(max: number, message: string): RequestHandler {
  return limit({
    max,
    key: (req) => `user:${(req as any).user?.userId ?? req.ip ?? ''}`,
    message,
  });
}
