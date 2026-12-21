/**
 * Run one Helios API request in this process, as the person who made the
 * current request.
 *
 * MCP tools and resources answer from the API's own handlers. They used to
 * call the API over HTTP with the caller's bearer token; there is no bearer
 * token any more (the session cookie is the one sign-in), and an internal
 * credential would let any caller read whatever that credential can. Instead
 * the request is handed to the Express app directly, carrying only the
 * caller's own session cookie (and CSRF pair), so it passes the same
 * authentication, session checks, guards and audit as if the caller had sent
 * it: nobody gets more through MCP than from the API itself.
 *
 * No network, no new credential, no elevated identity.
 */
import http from 'http';
import { Socket } from 'net';
import { errorBody } from './api-reply.js';
import type { Request } from 'express';

/** Only what identifies the caller, and what Express needs to read the request the same way. */
const CALLER_HEADERS = ['cookie', 'x-csrf-token', 'user-agent', 'host', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host'];

/** Set on a request made by this module, so it cannot start another one. */
export const IN_PROCESS_HEADER = 'x-helios-in-process';

const DEFAULT_TIMEOUT_MS = 30_000;

export interface InProcessResponse {
  status: number;
  body: unknown;
}

export class InProcessRequestError extends Error {}

/**
 * True for a path this module may call: the versioned API, which holds the Google
 * proxy, but never MCP itself. Express matches routes without regard to case, so the
 * check does too.
 */
export function mayCallInProcess(path: string): boolean {
  const pathname = path.split('?')[0].toLowerCase();
  if (!pathname.startsWith('/api/v1/')) return false;
  return !/^\/api\/v1\/mcp(\/|$)/.test(pathname);
}

/** A call to the Google proxy, made as the person who made the current request. */
export type GoogleCall = (method: string, googlePath: string, body?: unknown) => Promise<InProcessResponse>;

/**
 * Call the Google proxy (`/api/v1/google/...`) in this process as the caller:
 * same guards, scopes and audit as if the caller had sent the request. Never
 * over HTTP and never with a credential of its own.
 */
export function googleAsCaller(caller: Request): GoogleCall {
  return (method, googlePath, body) =>
    callApiAsCaller(caller, method, `/api/v1/google/${googlePath.replace(/^\/+/, '')}`, body);
}

export function callApiAsCaller(
  caller: Request,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<InProcessResponse> {
  if (caller.headers[IN_PROCESS_HEADER]) {
    return Promise.reject(new InProcessRequestError('An in-process request cannot start another'));
  }
  if (!mayCallInProcess(path)) {
    return Promise.reject(new InProcessRequestError(`Not callable in process: ${path}`));
  }
  const app = caller.app as unknown as { handle?: (req: unknown, res: unknown, done: (err?: unknown) => void) => void };
  if (typeof app?.handle !== 'function') {
    return Promise.reject(new InProcessRequestError('No application to handle the request'));
  }

  const socket = new Socket();
  // Express works out req.ip from the socket (and X-Forwarded-For when the
  // proxy is trusted): use the caller's, so limits and logs see the same visitor.
  Object.defineProperty(socket, 'remoteAddress', { value: caller.socket?.remoteAddress ?? '127.0.0.1' });

  const req = new http.IncomingMessage(socket) as http.IncomingMessage & { body?: unknown; _body?: boolean };
  req.method = method.toUpperCase();
  req.url = path;
  const headers: http.IncomingHttpHeaders = {};
  for (const name of CALLER_HEADERS) {
    const value = caller.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  headers['accept'] = 'application/json';
  headers[IN_PROCESS_HEADER] = '1';
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    // Already parsed: the body parsers skip a request marked this way.
    req.body = body;
    req._body = true;
  }
  req.headers = headers;
  req.push(null);

  return new Promise<InProcessResponse>((resolve, reject) => {
    const res = new http.ServerResponse(req);
    const chunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => finish(new InProcessRequestError(`No answer from ${method.toUpperCase()} ${path}`)), timeoutMs);
    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) return reject(error);
      const text = Buffer.concat(chunks).toString('utf8');
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // Not JSON: hand back the text.
      }
      resolve({ status: res.statusCode, body: parsed });
    }

    const collect = (chunk: unknown, encoding?: unknown) => {
      if (chunk === undefined || chunk === null || typeof chunk === 'function') return;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), (typeof encoding === 'string' ? encoding : 'utf8') as BufferEncoding));
    };
    res.write = ((chunk: unknown, encoding?: unknown) => {
      collect(chunk, encoding);
      return true;
    }) as typeof res.write;
    res.end = ((chunk?: unknown, encoding?: unknown) => {
      collect(chunk, encoding);
      finish();
      res.emit('finish');
      return res;
    }) as typeof res.end;

    try {
      app.handle!(req, res, (err?: unknown) => {
        if (err) return finish(err instanceof Error ? err : new InProcessRequestError(String(err)));
        res.statusCode = 404;
        res.end(JSON.stringify(errorBody('not_found', 'Not found.')));
      });
    } catch (error) {
      finish(error instanceof Error ? error : new InProcessRequestError(String(error)));
    }
  });
}
