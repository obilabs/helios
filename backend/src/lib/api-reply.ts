/**
 * The reply shapes of the /api/v1 routes (@obilabs/core):
 *
 *   success  { data }                                   ok(), created()
 *   list     { data: [...], next_cursor }               listReply(), after readListQuery()
 *   error    { error: { code, message, details? } }     fail() and the shorthands
 *
 * Routes move onto these as they are converted (the directory and admin
 * routes first, then the rest). Until then most routes still answer
 * `{ success, data }` or `{ success: false, error }`; the front end's `api()`
 * (frontend/src/config/api.ts) reads both. The refusals every route shares
 * (permissions, sign-in, the target rule, CSRF, API keys) already answer the
 * error shape everywhere, through lib/refusals.ts.
 *
 * The error body is checked against core's `errorReply`, so a code that is
 * not snake_case fails here, in the test of the route that sent it, rather
 * than in a client.
 */
import type { Request, Response } from 'express';
import { errorReply, type ErrorReply } from '@obilabs/core';

/** `{ data }`, 200 unless told otherwise. */
export function ok<T>(res: Response, data: T, status = 200): Response {
  return res.status(status).json({ data });
}

/** `{ data }` with 201 Created. */
export function created<T>(res: Response, data: T): Response {
  return ok(res, data, 201);
}

/** 204, no body. */
export function noContent(res: Response): Response {
  return res.status(204).end();
}

const MAX_DETAIL_DEPTH = 5;

/**
 * `details` as sent: plain JSON data only (strings, finite numbers, booleans,
 * null, arrays and plain objects, five levels deep). Anything else, such as an
 * Error, a database error or a class instance, is dropped, and so is a `stack`
 * key, so a route cannot send internals by passing what it caught.
 */
export function plainDetails(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (depth >= MAX_DETAIL_DEPTH || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    return value.map((v) => plainDetails(v, depth + 1)).filter((v) => v !== undefined);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'stack') continue;
    const plain = plainDetails(v, depth + 1);
    if (plain !== undefined) out[key] = plain;
  }
  return out;
}

/** The error body for `code`, `message` and optional `details`, checked against core. */
export function errorBody(code: string, message: string, details?: unknown): ErrorReply {
  const plain = details === undefined ? undefined : plainDetails(details);
  const error = plain === undefined ? { code, message } : { code, message, details: plain };
  return errorReply.parse({ error });
}

/**
 * Every error reply: `{ error: { code, message, details? } }`. `code` is a
 * stable snake_case word a client may branch on; `message` is for people.
 */
export function fail(res: Response, status: number, code: string, message: string, details?: unknown): Response {
  return res.status(status).json(errorBody(code, message, details));
}

/** The usual code for a status, for a refusal whose status is decided at run time. */
export const CODE_BY_STATUS: Readonly<Record<number, string>> = {
  400: 'invalid_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  412: 'precondition_failed',
  429: 'rate_limited',
  500: 'internal_error',
  502: 'upstream_error',
  503: 'unavailable',
};

/** A refusal with the usual code for its status. */
export function refuse(res: Response, status: number, message: string, details?: unknown): Response {
  const code = CODE_BY_STATUS[status] ?? (status >= 500 ? 'internal_error' : 'invalid_request');
  return fail(res, status, code, message, details);
}

export const badRequest = (res: Response, message: string, details?: unknown) =>
  fail(res, 400, 'invalid_request', message, details);
export const unauthorized = (res: Response, message = 'Sign in to continue.') =>
  fail(res, 401, 'unauthorized', message);
export const forbidden = (res: Response, message = 'You do not have access to this.') =>
  fail(res, 403, 'forbidden', message);
export const notFound = (res: Response, message = 'Not found.') =>
  fail(res, 404, 'not_found', message);
export const conflict = (res: Response, message: string, details?: unknown) =>
  fail(res, 409, 'conflict', message, details);
/** A 500. The message is for people: never put the caught error's text in it. */
export const serverError = (res: Response, message = 'Something went wrong.') =>
  fail(res, 500, 'internal_error', message);

/**
 * Whether a path id is a UUID. Check it before it reaches SQL: Postgres
 * refuses a non-UUID for a uuid column, which would otherwise be a 500.
 */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

// ---------------------------------------------------------------------------
// Lists: `limit` and `cursor` (core listQuery), `next_cursor` in the reply.
// ---------------------------------------------------------------------------

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 500;

export interface ListQuery {
  limit: number;
  /** Rows to skip: the decoded cursor. */
  offset: number;
}

/** The cursor is opaque to clients: a base64url offset. */
export function encodeCursor(offset: number): string {
  return Buffer.from(`o:${offset}`).toString('base64url');
}

/**
 * The offset a cursor stands for, or null when this server did not issue it:
 * only a safe non-negative whole number, so a forged cursor never reaches
 * SQL as Infinity or an imprecise offset.
 */
export function decodeCursor(cursor: string): number | null {
  const m = /^o:(\d{1,15})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!m) return null;
  const offset = Number(m[1]);
  return Number.isSafeInteger(offset) ? offset : null;
}

/** One query value as a string, or null when absent or repeated. */
function single(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : null;
}

/**
 * Reads `limit` (1..500, default 100 or the route's own) and `cursor` from
 * the query string. A bad value answers 400 in the error shape and returns
 * null, so the handler only has to return.
 */
export function readListQuery(req: Request, res: Response, defaultLimit = DEFAULT_LIMIT): ListQuery | null {
  const rawLimit = single(req.query['limit']);
  let limit = defaultLimit;
  if (rawLimit !== undefined) {
    if (rawLimit === null || !/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > MAX_LIMIT) {
      badRequest(res, `limit must be a whole number from 1 to ${MAX_LIMIT}.`);
      return null;
    }
    limit = Number(rawLimit);
  }
  const rawCursor = single(req.query['cursor']);
  let offset = 0;
  if (rawCursor !== undefined && rawCursor !== '') {
    const decoded = rawCursor === null ? null : decodeCursor(rawCursor);
    if (decoded === null) {
      badRequest(res, 'cursor is not one this server issued.');
      return null;
    }
    offset = decoded;
  }
  return { limit, offset };
}

/**
 * The list reply for rows read with `LIMIT q.limit + 1 OFFSET q.offset`: the
 * extra row only says there is another page and is not returned.
 */
export function listReply<T>(res: Response, rows: T[], q: ListQuery): Response {
  const more = rows.length > q.limit;
  return res.status(200).json({
    data: more ? rows.slice(0, q.limit) : rows,
    next_cursor: more ? encodeCursor(q.offset + q.limit) : null,
  });
}

/** One page of a list already in memory. */
export function pageOf<T>(res: Response, all: T[], q: ListQuery): Response {
  return listReply(res, all.slice(q.offset, q.offset + q.limit + 1), q);
}
