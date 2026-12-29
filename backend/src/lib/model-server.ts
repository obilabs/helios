/**
 * The one way Helios calls the AI model server.
 *
 * Every request goes through callModelServer:
 *   - the address is checked as it is written (validateLlmEndpoint), whether it
 *     was typed now or saved earlier;
 *   - the host name is looked up once, by the connection itself. The addresses
 *     found are checked and the connection is made to those, so what was
 *     checked is what is connected to. No connection is reused between calls;
 *   - the name stays in the Host header and in the TLS certificate check;
 *   - redirects are not followed. A model server has no reason to send one,
 *     and where it points is for the administrator to enter;
 *   - an error's message is Helios's own text, never the server's.
 */
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { LlmEndpointError, allowedAddresses, hostOf, systemResolver, validateLlmEndpoint, type HostResolver } from './llm-endpoint.js';

export type ModelServerFailure = 'unreachable' | 'timeout' | 'secure_connection' | 'redirect' | 'api_key' | 'too_large' | 'compressed' | 'unreadable';

/** The call got no answer Helios can use. The message is for the administrator. */
export class ModelServerError extends Error {
  constructor(readonly reason: ModelServerFailure, message: string) {
    super(message);
  }
}

export interface ModelServerRequest {
  method: 'GET' | 'POST';
  /** Sent as `Authorization: Bearer`. */
  bearer?: string;
  /** Sent as JSON. */
  json?: unknown;
}

export interface ModelServerReply {
  status: number;
  ok: boolean;
  /** The whole body, however many pieces it came in. */
  text: string;
}

export interface ModelServerOptions {
  resolve?: HostResolver;
  /** To look the name up and connect. */
  connectTimeoutMs?: number;
  /** Without a byte in either direction. A local model can think for minutes. */
  idleTimeoutMs?: number;
  maxReplyBytes?: number;
  /** An authority to trust instead of the server's own list. */
  ca?: string;
}

const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 300_000;
/**
 * The largest answer that is read. A long chat answer or a list of thousands of
 * models is a few megabytes at most, so 32 MB leaves room to spare, and is
 * still small next to the memory the backend has.
 */
const MAX_REPLY_BYTES = 32 * 1024 * 1024;

/** What to tell an administrator when the model server did not answer. */
export function unreachableMessage(origin: string): string {
  return (
    `Helios could not reach ${origin}. The address has to be reachable from the server Helios runs on, ` +
    `not only from your browser. Check the address and port, and that the model server accepts connections from that machine.`
  );
}

function redirectMessage(url: URL, location: string | undefined): string {
  const start = `${url.origin} answered with a redirect, and Helios does not follow redirects.`;
  let target: URL | null = null;
  try {
    target = location ? new URL(location, url) : null;
  } catch {
    /* not an address: say only that it redirected */
  }
  if (target && target.origin !== url.origin && /^https?:$/.test(target.protocol)) {
    try {
      validateLlmEndpoint(target.origin);
    } catch {
      return `${start} It points to an address Helios does not use for a model server. Enter the address the model server itself answers on.`;
    }
    return `${start} It points to ${target.origin.slice(0, 300)}. If that is your model server, enter that address in the AI settings instead.`;
  }
  return `${start} Check the path in the address: enter the one the model server itself answers on, usually ending in /v1.`;
}

function secureConnectionMessage(origin: string): string {
  return (
    `Helios reached ${origin} but could not make a secure connection. If the model server answers on plain http, start the address ` +
    `with http://. Otherwise its certificate has to match the name in the address and come from an authority the Helios server trusts.`
  );
}

const tooLarge = (origin: string, limit: number) =>
  new ModelServerError('too_large', `${origin} sent an answer larger than ${Math.round(limit / 1024 / 1024)} MB, and Helios stopped reading it. ` +
    `Check that this is the address of the model server.`);

const compressed = (origin: string) =>
  new ModelServerError('compressed', `${origin} compressed its answer although Helios asks for plain text. ` +
    `Turn compression off for this address on the model server, or on the proxy in front of it.`);

const unreadable = (origin: string) =>
  new ModelServerError('unreadable', `Helios could not read the answer from ${origin}. Try again; if it keeps happening, check that this is the address of the model server.`);

/** The error to report for what Node raised. An address refusal passes as it is. */
function failure(error: NodeJS.ErrnoException, url: URL): Error {
  if (error instanceof LlmEndpointError || error instanceof ModelServerError) return error;
  if (/CERT|^ERR_SSL_|^EPROTO$|UNABLE_TO_/.test(error?.code ?? '')) {
    return new ModelServerError('secure_connection', secureConnectionMessage(url.origin));
  }
  return new ModelServerError('unreachable', unreachableMessage(url.origin));
}

/**
 * The lookup the connection uses: the addresses it is given are the ones that
 * were checked. A refusal comes back as the connection's error; `failed` takes
 * what the connection throws when it is handed the result.
 */
function checkedLookup(resolve: HostResolver, failed: (error: Error) => void): LookupFunction {
  return (hostname, options, callback) => {
    allowedAddresses(hostname, resolve).then(
      (addresses) => {
        if (addresses.length === 0) {
          callback(Object.assign(new Error('No address found'), { code: 'ENOTFOUND' }), '');
        } else if (options.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      },
      (error) => callback(error, ''),
    ).catch(failed);
  };
}

/**
 * One request to the model server at `address` (the full address, path
 * included). Any answer but a redirect is returned, whatever its status.
 * Throws LlmEndpointError for an address that is not allowed and
 * ModelServerError when there was no usable answer.
 */
export async function callModelServer(
  address: string,
  request: ModelServerRequest,
  options: ModelServerOptions = {},
): Promise<ModelServerReply> {
  const url = new URL(validateLlmEndpoint(address));
  // A pasted key often ends in a line break.
  const authorization = request.bearer ? `Bearer ${String(request.bearer).trim()}` : undefined;
  if (authorization && /[^\t\x20-\x7e\x80-\xff]/.test(authorization)) {
    throw new ModelServerError('api_key', 'The API key has characters that cannot be sent. Enter it again.');
  }
  const secure = url.protocol === 'https:';
  const maxReplyBytes = options.maxReplyBytes ?? MAX_REPLY_BYTES;
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const body = request.json === undefined ? undefined : Buffer.from(JSON.stringify(request.json));

  return new Promise<ModelServerReply>((resolve, reject) => {
    let answered = false;
    /** Ends the call: the caller gets the error and the connection is closed. */
    const stop = (error: Error) => {
      fail(error);
      req.destroy();
    };
    /** A listener that throws ends the call. Outside it, nothing would catch the error. */
    const guarded = <A extends unknown[]>(listener: (...args: A) => void) => (...args: A): void => {
      try {
        listener(...args);
      } catch {
        stop(unreadable(url.origin));
      }
    };
    const req = (secure ? https : http).request({
      hostname: hostOf(url),
      port: url.port || undefined,
      path: url.pathname,
      method: request.method,
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
        'User-Agent': 'Helios',
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}),
        ...(authorization ? { Authorization: authorization } : {}),
      },
      // A connection of its own, so the lookup below runs for every call.
      agent: false,
      lookup: checkedLookup(options.resolve ?? systemResolver, (error) => stop(error)),
      timeout: options.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
      ...(options.ca ? { ca: options.ca } : {}),
    });

    const connecting = setTimeout(
      () => req.destroy(new ModelServerError('unreachable', unreachableMessage(url.origin))),
      connectTimeoutMs,
    );
    const fail = (error: Error) => {
      clearTimeout(connecting);
      reject(failure(error, url));
    };

    req.on('socket', (socket) => socket.once(secure ? 'secureConnect' : 'connect', () => clearTimeout(connecting)));
    req.on('timeout', () =>
      req.destroy(new ModelServerError('timeout', `${url.origin} took too long to answer. Check that the model server is running and not overloaded, or use a smaller model.`)));
    req.on('error', fail);
    // The connection ended without an answer or an error (an upgrade, for one).
    req.on('close', () => { if (!answered) fail(new Error('closed')); });
    req.on('response', guarded((res: http.IncomingMessage) => {
      answered = true;
      res.on('error', fail);
      const status = res.statusCode ?? 0;
      const ok = status >= 200 && status < 300;
      if (status >= 300 && status < 400) return stop(new ModelServerError('redirect', redirectMessage(url, res.headers.location)));
      if (Number(res.headers['content-length']) > maxReplyBytes) return stop(tooLarge(url.origin, maxReplyBytes));
      // An error status says enough without its body.
      const encodings = (res.headers['content-encoding'] ?? '').split(',').map((e) => e.trim().toLowerCase());
      if (ok && encodings.some((e) => e && e !== 'identity')) return stop(compressed(url.origin));

      let chunks: Buffer[] = [];
      let size = 0;
      res.on('data', guarded((chunk: Buffer) => {
        size += chunk.length;
        if (size > maxReplyBytes) {
          chunks = [];
          return stop(tooLarge(url.origin, maxReplyBytes));
        }
        chunks.push(chunk);
      }));
      res.on('end', guarded(() => resolve({ status, ok, text: new TextDecoder().decode(Buffer.concat(chunks)) })));
    }));
    req.end(body);
  });
}

/** What an error status from the model server means, in Helios's words. */
export function statusMessage(status: number): string {
  if (status === 401 || status === 403) return `The model server refused the API key (HTTP ${status}). Check the key.`;
  if (status === 404) {
    return 'The model server found no such model or chat address (HTTP 404). Check the model name, and that the address ends as the server expects, usually /v1.';
  }
  if (status === 429) return 'Rate limit reached at the model server (HTTP 429). Wait a moment and try again.';
  if (status >= 400 && status < 500) return `The model server did not accept the request (HTTP ${status}). Check the model name and the address.`;
  return `The model server answered with an error (HTTP ${status}). Try again; if it keeps happening, check the model server itself.`;
}
