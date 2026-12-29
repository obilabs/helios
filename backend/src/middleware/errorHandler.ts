import { Request, Response, NextFunction } from 'express';
import { logger } from '../utils/logger.js';
import { CODE_BY_STATUS, fail } from '../lib/api-reply.js';
import { onMtpPath } from '../lib/mtp-surface.js';

export interface AppError extends Error {
  statusCode?: number;
  status?: number | string;
  /** Set by the JSON body reader (body-parser), e.g. 'entity.parse.failed'. */
  type?: string;
  isOperational?: boolean;
}

/**
 * Fixed answers for the errors the body reader raises before a route runs.
 * Anything else is answered by its status alone.
 */
const BODY_ERRORS: Readonly<Record<string, { code: string; message: string }>> = {
  'entity.parse.failed': { code: 'invalid_json', message: 'The request body is not valid JSON.' },
  'entity.too.large': { code: 'payload_too_large', message: 'The request body is too large.' },
  'encoding.unsupported': { code: 'unsupported_media_type', message: 'The request body uses an encoding this server does not accept.' },
  'charset.unsupported': { code: 'unsupported_media_type', message: 'The request body uses a character set this server does not accept.' },
  'request.aborted': { code: 'invalid_request', message: 'The request was not received in full.' },
};

/** A short, fixed name for what went wrong, safe to log: never the error's own text. */
function kindOf(err: AppError): string {
  if (typeof err?.type === 'string' && /^[a-z.]{1,40}$/.test(err.type)) return err.type;
  if (typeof err?.name === 'string' && /^[A-Za-z]{1,40}$/.test(err.name)) return err.name;
  return 'unknown';
}

/**
 * The last handler: anything a route or middleware passed to `next(err)` or
 * threw. Answers core's error shape (`{ error: { code, message } }`) with a
 * fixed message, never the error's own text, stack or a provider's words.
 * The request id is in the X-Request-ID header of every answer.
 */
export function errorHandler(
  err: AppError,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const raw = Number(err?.statusCode);
  const requestId = req.requestId || res.locals.requestId || 'unknown';
  const status = Number.isInteger(raw) && raw >= 400 && raw <= 599 ? raw : 500;

  logger.error('A request failed in the error handler', {
    requestId,
    method: req.method,
    status,
    kind: kindOf(err),
  });

  // The answer has begun, so it cannot be replaced. One that is not complete is
  // ended here, so the caller is not left waiting for the rest.
  if (res.headersSent) {
    if (!res.writableEnded) res.destroy();
    return;
  }

  if (onMtpPath(req.originalUrl ?? req.path)) {
    // The MTP surface's contract is frozen: its older body, with fixed text.
    res.status(status).json({
      success: false,
      error: status >= 500 ? 'Internal Server Error' : 'The request could not be completed.',
      requestId,
    });
    return;
  }

  const known = typeof err?.type === 'string' ? BODY_ERRORS[err.type] : undefined;
  if (known && status < 500) {
    fail(res, status, known.code, known.message);
    return;
  }
  if (status >= 500) {
    fail(res, status, CODE_BY_STATUS[status] ?? 'internal_error', 'Something went wrong.');
    return;
  }
  fail(res, status, CODE_BY_STATUS[status] ?? 'invalid_request', 'The request could not be completed.');
}

export function createError(message: string, statusCode: number = 500): AppError {
  const error = new Error(message) as AppError;
  error.statusCode = statusCode;
  error.isOperational = true;
  return error;
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<any>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
