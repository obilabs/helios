/**
 * Central API Configuration
 *
 * IMPORTANT: All API calls should use these exports instead of hardcoding URLs.
 * This enables the app to work through nginx reverse proxy for remote access.
 *
 * When VITE_API_URL is empty/undefined, uses relative URLs (same origin via nginx).
 * When VITE_API_URL is set, uses that URL (for direct development access).
 *
 * Every API route is under /api/v1. Only the sign-in library (/api/auth) and
 * the tracking pixel (/api/t) sit outside it.
 *
 * `api()` below fetches a path under /api/v1 and returns the reply's `data`.
 */

// API Version - update when new API version is released
export const API_VERSION = 'v1';

// Get the API URL from environment, defaulting to empty (relative URLs)
const envApiUrl = import.meta.env.VITE_API_URL;

// API_BASE_URL: The base URL for API calls (without /api prefix)
// - Empty string = relative URLs (works through nginx proxy)
// - Full URL = direct access (e.g., http://localhost:3001)
export const API_BASE_URL = envApiUrl !== undefined && envApiUrl !== ''
  ? envApiUrl.replace(/\/api(\/v\d+)?$/, '') // Strip any /api or /api/v1 suffix
  : '';

// API_URL: Base URL without /api suffix (for services that add it themselves)
// Alias for backwards compatibility
export const API_URL = API_BASE_URL;

/**
 * Build a versioned API path
 *
 * @param path - The API path (e.g., '/users', '/auth/login', 'organization/settings')
 * @returns Full URL path with API version prefix
 *
 * @example
 * apiPath('/users')              // returns '/api/v1/users'
 * apiPath('/auth/login')         // returns '/api/v1/auth/login'
 * apiPath('organization/users')  // returns '/api/v1/organization/users'
 */
export function apiPath(path: string): string {
  // Ensure path starts with /
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;

  // Build versioned path
  return `${API_BASE_URL}/api/${API_VERSION}${normalizedPath}`;
}

/** The path the backend serves Socket.IO on (backend: websocket/bulk-operations.gateway.ts). */
export const SOCKET_PATH = '/socket.io/';

/**
 * The origin a Socket.IO client connects to: the API's origin when one is
 * configured, otherwise undefined (the page's own origin).
 *
 * Socket.IO reads the path of the URL it is given as a namespace name, not as
 * the transport path, so the URL must never carry one: pass SOCKET_PATH as the
 * `path` option instead. `io('wss://host/socket.io/')` asks the server for a
 * namespace called "/socket.io/" and is refused with "Invalid namespace".
 */
export function socketOrigin(apiBaseUrl: string = API_BASE_URL): string | undefined {
  if (!apiBaseUrl) return undefined;
  try {
    return new URL(apiBaseUrl).origin;
  } catch {
    return undefined;
  }
}

/** Event the app listens for to open Change Password when the API requires it (D-084). */
export const PASSWORD_CHANGE_EVENT = 'helios:password-change-required';

/** The API refuses with this header while an admin-set password is still in use. */
// Reads only the status and a header, and returns nothing, so the response
// itself never passes through it.
function signalChangeRequired(status: number, headers: Headers): void {
  if (status === 403 && headers.get('X-Helios-Password-Change-Required') === '1') {
    try {
      window.dispatchEvent(new CustomEvent(PASSWORD_CHANGE_EVENT));
    } catch {
      // Not in a browser (tests): nothing to notify.
    }
  }
}

/**
 * Authenticated fetch wrapper
 *
 * Sends the httpOnly session cookie (the one way to sign in).
 *
 * @param url - The URL to fetch (can use apiPath())
 * @param options - Standard fetch options
 * @returns Promise<Response>
 *
 * @example
 * // Simple GET request
 * const response = await authFetch(apiPath('/users'));
 *
 * // POST with JSON body
 * const response = await authFetch(apiPath('/users'), {
 *   method: 'POST',
 *   headers: { 'Content-Type': 'application/json' },
 *   body: JSON.stringify({ name: 'John' })
 * });
 */
export async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const response = await fetch(url, {
    ...options,
    credentials: 'include', // the session cookie
  });
  signalChangeRequired(response.status, response.headers);
  return response;
}

/**
 * Authenticated JSON fetch wrapper
 *
 * Like authFetch but automatically sets Content-Type to application/json
 * and parses the response as JSON.
 *
 * @param url - The URL to fetch
 * @param options - Standard fetch options
 * @returns Promise with parsed JSON data
 *
 * @example
 * const { success, data } = await authFetchJson(apiPath('/users'));
 */
export async function authFetchJson<T = any>(url: string, options: RequestInit = {}): Promise<T> {
  const { headers = {}, ...restOptions } = options;

  const response = await fetch(url, {
    ...restOptions,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
  });
  signalChangeRequired(response.status, response.headers);

  return response.json();
}

// ---------------------------------------------------------------------------
// api(): the reply shapes of @obilabs/core (backend lib/api-reply.ts)
//
//   const people = await api<Person[]>('/api/v1/organization/users')
//   await api('/api/v1/organization/settings', { method: 'PUT', json: { name } })
//
// `api` returns `data`; an error reply throws ApiError with the error's
// `code`, `message` and `details`. `apiPage` returns one page of a list with
// its `next_cursor`; `apiAll` follows `next_cursor` to the end.
//
// Routes are moving onto these shapes. Until a route has moved it answers
// `{ success, data }` or `{ success: false, error: '...' }`, which `api` reads
// the same way.
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ApiInit extends Omit<RequestInit, 'body'> {
  /** Sent as the JSON body. */
  json?: unknown;
  body?: BodyInit | null;
}

/** The message of an error reply, whichever shape it has, or `fallback`. */
export function errorMessage(body: unknown, fallback: string): string {
  const error = (body as { error?: unknown } | null)?.error;
  if (typeof error === 'string' && error) return error;
  const message = (error as { message?: unknown } | undefined)?.message;
  if (typeof message === 'string' && message) return message;
  const top = (body as { message?: unknown } | null)?.message;
  return typeof top === 'string' && top ? top : fallback;
}

/**
 * The stable code of an error body, whichever shape it has: core's
 * `error.code` (every shared refusal: `forbidden`, `unauthorized`,
 * `owner_only`, `csrf_failed`, ...), or the `code` an older route sends
 * beside its `error`. Null when the body names none.
 */
export function refusalCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const error = (body as { error?: unknown }).error;
  const shaped = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof shaped === 'string' && shaped) return shaped;
  const top = (body as { code?: unknown }).code;
  return typeof top === 'string' && top ? top : null;
}

/** The `details` of a core error body, if it has any. */
function errorDetails(body: unknown): unknown {
  const error = (body as { error?: unknown } | null)?.error;
  return error && typeof error === 'object' ? (error as { details?: unknown }).details : undefined;
}

/** The message to show for anything `api` threw. */
export function messageOf(err: unknown, fallback = 'Something went wrong.'): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function apiUrl(path: string): string {
  if (!/^\/api\/v1(\/|\?|$)/.test(path)) {
    throw new Error(`api() takes a path under /api/v1, not ${path}`);
  }
  return `${API_BASE_URL}${path}`;
}

async function send(path: string, init: ApiInit = {}): Promise<unknown> {
  const { json, headers, ...rest } = init;
  const response = await fetch(apiUrl(path), {
    ...rest,
    credentials: 'include',
    headers: json === undefined ? headers : { 'Content-Type': 'application/json', ...(headers as Record<string, string> | undefined) },
    body: json === undefined ? rest.body : JSON.stringify(json),
  });
  signalChangeRequired(response.status, response.headers);
  if (response.status === 204) return undefined;
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Not JSON: reported below.
  }
  const legacyRefusal = (body as { success?: unknown } | null)?.success === false;
  if (!response.ok || legacyRefusal) {
    const code = refusalCode(body) ?? `http_${response.status}`;
    throw new ApiError(response.status, code, errorMessage(body, `Request failed (${response.status}).`), errorDetails(body));
  }
  if (body === null || typeof body !== 'object' || !('data' in body)) {
    throw new ApiError(response.status, 'bad_reply', 'The server sent a reply this page cannot read.');
  }
  return body;
}

/** `data` of a `{ data }` reply. A 204 gives undefined. */
export async function api<T = unknown>(path: string, init?: ApiInit): Promise<T> {
  const body = await send(path, init);
  return (body as { data: T } | undefined)?.data as T;
}

/** One page of a list reply. */
export async function apiPage<T = unknown>(path: string, init?: ApiInit): Promise<{ data: T[]; next_cursor: string | null }> {
  const body = (await send(path, init)) as { data: T[]; next_cursor?: string | null } | undefined;
  if (!body || !Array.isArray(body.data)) {
    throw new ApiError(200, 'bad_reply', 'The server sent a reply this page cannot read.');
  }
  return { data: body.data, next_cursor: body.next_cursor ?? null };
}

/** Every row of a list, following `next_cursor`. Stops after `maxPages`. */
export async function apiAll<T = unknown>(path: string, init?: ApiInit, maxPages = 1000): Promise<T[]> {
  const rows: T[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const url: string = cursor ? `${path}${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}` : path;
    const result: { data: T[]; next_cursor: string | null } = await apiPage<T>(url, init);
    rows.push(...result.data);
    cursor = result.next_cursor;
    if (!cursor) return rows;
  }
  throw new ApiError(200, 'too_many_pages', `More than ${maxPages} pages at ${path}.`);
}
