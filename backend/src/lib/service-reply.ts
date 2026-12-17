/**
 * Replies for the `{ success, ... }` results the platform services return
 * (Google Workspace, and later Microsoft 365), in core's shapes
 * (lib/api-reply.ts).
 *
 * A service answers `{ success: true, data? , ...more }` or
 * `{ success: false, error, message? }`. The route used to send that object
 * as it was; it now sends `{ data }` or `{ error: { code, message } }`, with
 * the status the old helper (utils/response.ts `serviceResultResponse`)
 * picked from the error text, so no status changes.
 */
import type { Response } from 'express';
import { fail, ok } from './api-reply.js';

/**
 * The status for a failed service result, from the text those services
 * produce:
 *
 *   - integration not configured / no credentials -> 409 (fix configuration first)
 *   - "... not found"                              -> 404
 *   - missing/invalid input                        -> 400
 *   - anything else (the upstream call failed)     -> 502
 */
export function statusForServiceError(error: unknown): number {
  const text = typeof error === 'string' ? error : (error as any)?.message ?? '';
  if (/not configured|no credentials|credentials not (found|configured)|no admin email|admin email not configured|no domain configured|no google workspace credentials/i.test(text)) {
    return 409;
  }
  if (/not found|does not exist/i.test(text)) return 404;
  if (/\brequired\b|invalid|must be/i.test(text)) return 400;
  return 502;
}

/** The code for each status statusForServiceError picks. */
const CODE_FOR_SERVICE_STATUS: Readonly<Record<number, string>> = {
  400: 'invalid_request',
  404: 'not_found',
  409: 'not_configured',
  502: 'upstream_error',
};

export interface ServiceResult {
  success?: boolean;
  error?: unknown;
  message?: unknown;
  data?: unknown;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

/**
 * What a failed result says, for people: its `message` when the service wrote
 * one for people (the connection tests do), else its `error`, else `fallback`.
 */
export function serviceFailureText(result: ServiceResult | null | undefined, fallback: string): string {
  return text(result?.message)
    ?? text(result?.error)
    ?? text((result?.error as { message?: unknown } | undefined)?.message)
    ?? fallback;
}

/** Sends a failed service result: the status statusForServiceError picks, and its code. */
export function serviceFailure(res: Response, result: ServiceResult | null | undefined, fallback: string): Response {
  const status = statusForServiceError(result?.error);
  return fail(res, status, CODE_FOR_SERVICE_STATUS[status] ?? 'upstream_error', serviceFailureText(result, fallback));
}

/** A successful result's payload: its `data`, or the result without `success` and `error`. */
export function servicePayload(result: ServiceResult): unknown {
  if (result.data !== undefined) return result.data;
  const { success: _s, error: _e, ...rest } = result as ServiceResult & Record<string, unknown>;
  return rest;
}

/**
 * Sends a service result: `{ data }` (200) when it succeeded, otherwise the
 * failure. A result that is not an object, or has no `success: false`, counts
 * as success, as before.
 */
export function serviceReply(res: Response, result: ServiceResult | null | undefined, fallback: string): Response {
  if (result && result.success === false) return serviceFailure(res, result, fallback);
  return ok(res, result ? servicePayload(result) : null);
}
