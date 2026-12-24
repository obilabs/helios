/**
 * Draw a page for a screen test (`*.test.tsx`, jsdom) inside the providers
 * the app gives it, with a given session and a faked API.
 *
 *   const api = fakeApi({
 *     'GET /api/v1/media-files/status': ok({ is_configured: true }),
 *     'GET /api/v1/media-files/settings': refuse(403, 'forbidden', 'Not allowed.'),
 *   });
 *   const { user } = renderPage(<MediaFiles organizationId="org-1" />, {
 *     permissions: ['signatures:read'],
 *   });
 *   expect(await screen.findByRole('heading', { name: 'Media Files' })).toBeInTheDocument();
 *   expect(api.called('GET /api/v1/media-files/settings')).toBe(false);
 *
 * The session: the app holds the signed-in person in App.tsx and hands their
 * permissions to PermissionsProvider, which is what every screen reads
 * (`usePermissions().can(...)`). `permissions` here stands in for that session.
 *
 * The API: every screen calls the server through `fetch` (via `api()` in
 * config/api.ts or the `lib/*Api.ts` modules built on it), so faking `fetch`
 * exercises the real request and reply-reading code. A request with no fake
 * answers 404 and is recorded in `api.unhandled`, so a test can assert the
 * page asked for nothing unexpected.
 */
import type { ReactElement, ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import { PermissionsProvider } from '../contexts/PermissionsContext';
import { ToastProvider } from '../contexts/ToastContext';

/** A canned reply: a status and a JSON body. */
export interface FakeReply {
  status: number;
  body?: unknown;
}

/** One request the page made. */
export interface FakeCall {
  /** `METHOD /path` (no query), the same form as the keys of `fakeApi`. */
  key: string;
  method: string;
  /** Path with its query string. */
  url: string;
  body: unknown;
}

/** A reply, or a function of the request that gives one. */
export type FakeRoute = FakeReply | ((call: FakeCall) => FakeReply);

export interface FakeApi {
  calls: FakeCall[];
  /** Requests that matched no route (each answered 404). */
  unhandled: FakeCall[];
  /** True when the page sent `METHOD /path` (query ignored). */
  called: (key: string) => boolean;
}

/** A `{ data }` reply (core's success shape). */
export const ok = (data: unknown, status = 200): FakeReply => ({ status, body: { data } });

/** One page of a list: `{ data, next_cursor }`. */
export const page = (rows: unknown[], nextCursor: string | null = null): FakeReply => ({
  status: 200,
  body: { data: rows, next_cursor: nextCursor },
});

/** A refusal in core's error shape: `{ error: { code, message } }`. */
export const refuse = (status: number, code: string, message: string): FakeReply => ({
  status,
  body: { error: { code, message } },
});

/**
 * Replace `fetch` with one that answers from `routes`, keyed `METHOD /path`
 * (the query string is not part of the key). Undone after each test by the
 * setup file.
 */
// Requests no fake answered, across every fakeApi() in the current test. The
// setup file fails the test if any are left, so a page that starts calling a
// new route cannot pass by quietly getting a 404.
const unansweredCalls: FakeCall[] = [];

/** Empty the list of unanswered requests and return what was in it. */
export function takeUnansweredCalls(): FakeCall[] {
  return unansweredCalls.splice(0, unansweredCalls.length);
}

export function fakeApi(routes: Record<string, FakeRoute>): FakeApi {
  const calls: FakeCall[] = [];
  const unhandled: FakeCall[] = [];

  const fetchFake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown = init?.body ?? null;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        // Not JSON: keep the text.
      }
    }
    const call: FakeCall = { key: `${method} ${url.pathname}`, method, url: url.pathname + url.search, body };
    calls.push(call);

    const route = routes[call.key];
    if (!route) {
      unhandled.push(call);
      unansweredCalls.push(call);
      const missing = refuse(404, 'not_faked', `No fake for ${call.key}`);
      return new Response(JSON.stringify(missing.body), { status: 404, headers: { 'Content-Type': 'application/json' } });
    }
    const reply = typeof route === 'function' ? route(call) : route;
    return reply.status === 204 || reply.body === undefined
      ? new Response(null, { status: reply.status })
      : new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchFake);

  return {
    calls,
    unhandled,
    called: (key) => calls.some((call) => call.key === key),
  };
}

export interface RenderPageOptions {
  /** The session's permissions (core names, e.g. `signatures:read`, `admin:full`). */
  permissions?: readonly string[];
  /** The session's role names (only a few screens read them). */
  roleNames?: readonly string[];
  /** The URL the page is drawn at. */
  route?: string;
}

/**
 * Draw `ui` inside the router, query client, toasts and the session's
 * permissions, the same providers App.tsx gives a page. Fake the API with
 * `fakeApi` first. `user` drives the page (clicks, typing) the way a person does.
 */
export function renderPage(ui: ReactElement, options: RenderPageOptions = {}) {
  const { permissions = [], roleNames = [], route = '/' } = options;
  // No retries: a refused request should show its result at once.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

  function Providers({ children }: { children: ReactNode }) {
    return (
      <MemoryRouter initialEntries={[route]}>
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <PermissionsProvider permissions={permissions} roleNames={roleNames}>
              {children}
            </PermissionsProvider>
          </ToastProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  }

  const user = userEvent.setup();
  return { user, ...render(ui, { wrapper: Providers }) };
}

export type RenderPageResult = ReturnType<typeof renderPage>;
