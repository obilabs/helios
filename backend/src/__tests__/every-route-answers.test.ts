/**
 * Every request gets an answer, whatever is in its address, headers or body.
 *
 * The app is the real mountApi() and error handler, with every router,
 * middleware and proxy in it; the database, the session lookup and the sign-in
 * library's own work are stood in for. Each route is found in the app itself,
 * so one added later is asked too.
 */
import { jest, describe, it, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import express, { type Express } from 'express';
import cookieParser from 'cookie-parser';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { errorReply } from '@obilabs/core';

process.env['SIGN_IN_LIMIT_ENABLED'] = 'false';

type Rows = { rows: any[]; rowCount: number };
/** Set to make the database fail, as it does when it cannot be reached. */
let databaseDown = false;
const query = async (text: string): Promise<Rows> => {
  if (String(text).includes('AS account_status')) {
    return { rows: [{
      account_status: 'active', person_deleted_at: null, must_change_password: false, is_contact: false,
      permissions: ['admin:full'], is_owner: true,
    }], rowCount: 1 };
  }
  if (databaseDown) throw new Error('the database is not there');
  if (/helios_audit_write/i.test(String(text))) return { rows: [{ id: 'audit' }], rowCount: 1 };
  return { rows: [], rowCount: 0 };
};
const dbMock = {
  query,
  inTransaction: async (fn: () => Promise<unknown>): Promise<unknown> => fn(),
  getClient: async (): Promise<unknown> => ({ query, release: (): void => undefined }),
  transaction: async (fn: (c: unknown) => Promise<unknown>): Promise<unknown> => fn({ query }),
};
const logged = jest.fn<(message: string, details?: unknown) => void>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: dbMock, default: dbMock }));
jest.unstable_mockModule('../database/init.js', () => ({ dbInitializer: { isPlatformSetupComplete: async () => true } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: logged },
}));
const mockAuth = {
  handler: async () => new Response('{"library":true}', { headers: { 'content-type': 'application/json' } }),
  api: {
    getSession: async ({ headers }: { headers: Headers }) => (/helios\.session_token=admin/.test(headers.get('cookie') ?? '')
      ? { user: { id: 'admin-id', email: 'admin@corp.test', role: 'user', organizationId: 'org-1' }, session: { token: 't' } }
      : null),
  },
};
jest.unstable_mockModule('../lib/auth.js', () => ({
  reloadAuth: jest.fn(), auth: mockAuth, googleSignInActive: () => false, signInRefused: () => new Error('refused'),
}));

const { mountApi } = await import('../api-mount.js');
const { swaggerSpec } = await import('../config/swagger.js');
const { servedPath, toolOperations } = await import('../mcp/openapi-converter.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const { csrfProtection, CSRF_COOKIE, CSRF_HEADER } = await import('../middleware/csrf.js');
const { requestIdMiddleware } = await import('../middleware/request-id.js');

const app: Express = express();
app.use(express.json());
app.use(cookieParser());
app.use(csrfProtection);
app.use(requestIdMiddleware);
mountApi(app);
app.get('/added-later', async () => { throw new Error('the reason'); });
app.use(errorHandler);

/** Every route in the app: its method and its address, parameters as `:name`. */
function routesOf(stack: any[], at = ''): Array<{ method: string; path: string }> {
  return stack.flatMap((layer) => {
    if (layer.route) {
      const paths: string[] = [layer.route.path].flat();
      const methods = Object.keys(layer.route.methods).filter((m) => m !== '_all');
      return paths.flatMap((path) => (methods.length ? methods : ['get']).map((method) => ({ method, path: at + path })));
    }
    if (layer.name !== 'router') return [];
    const mount = layer.regexp.fast_slash ? '' : layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=.*$/, '').replace(/\\(.)/g, '$1');
    return routesOf(layer.handle.stack, at + mount);
  });
}
/** CONNECT asks for a tunnel: Node closes such a request itself, before the app sees it. */
const ROUTES = routesOf((app as any)._router.stack).filter((r) => r.method !== 'connect');

it('every assistant tool calls an address the app has, and its own route answers there', () => {
  const plain = (path: string): string => path.replace(/:\w+(\([^)]*\))?|\{[^}]+\}/g, ':p').replace(/\/$/, '').toLowerCase();
  const wrong = toolOperations(swaggerSpec as never).flatMap(({ name, method, path }) => {
    const address = plain(servedPath(path));
    const first = ROUTES.find((route) => route.method === method
      && new RegExp(`^${plain(String(route.path)).replace(/:p/g, '[^/]+').replace(/\*/g, '.*')}$`).test(address));
    return first && plain(first.path) === address ? [] : [`${name}: ${method.toUpperCase()} ${path} is answered by ${first?.path ?? 'no route'}`];
  });
  expect(wrong).toEqual([]);
});

let server: http.Server;
let port = 0;
const TOKEN = 'c'.repeat(64);
interface Answer { status: number | string; body: string }

/** One request, sent as written: an address or a header an HTTP client would not send. */
function send(method: string, path: string, { headers = {}, body }: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Answer> {
  const text = body === undefined ? '' : JSON.stringify(body);
  const all: Record<string, string> = {
    Host: `127.0.0.1:${port}`, Connection: 'close', Cookie: `helios.session_token=admin; ${CSRF_COOKIE}=${TOKEN}`, [CSRF_HEADER]: TOKEN,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)) }),
    ...headers,
  };
  return new Promise((done) => {
    let got = '';
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`${method.toUpperCase()} ${path} HTTP/1.1\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n${text}`);
    });
    const end = (answer?: Answer) => { clearTimeout(timer); socket.destroy(); done(answer ?? { status: Number(got.split(' ')[1]) || 'closed', body: got.slice(got.indexOf('\r\n\r\n') + 4) }); };
    const timer = setTimeout(() => end({ status: 'no answer', body: '' }), 5000);
    socket.on('data', (d) => { got += d.toString('latin1'); });
    socket.on('error', () => end());
    socket.on('close', () => end());
  });
}

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});
beforeEach(() => { databaseDown = false; logged.mockClear(); });

/** Asks every address in turn; the ones without an answer, or with an error in another shape. */
async function unanswered(asks: Array<{ method: string; path: string; body?: unknown }>): Promise<string[]> {
  const bad: string[] = [];
  for (let i = 0; i < asks.length; i += 20) {
    await Promise.all(asks.slice(i, i + 20).map(async ({ method, path, body }) => {
      const answer = await send(method, path, { body });
      // The MTP surface keeps its own error bodies (lib/mtp-surface.ts).
      const json = /\{.*\}/s.exec(answer.body)?.[0];
      const shaped = method === 'head' || path.startsWith('/api/v1/mtp') || Number(answer.status) < 400 || (json && errorReply.safeParse(JSON.parse(json)).success);
      if (typeof answer.status !== 'number' || !shaped) bad.push(`${method} ${path}: ${answer.status} ${answer.body.slice(0, 80)}`);
    }));
  }
  return bad;
}
const withBody = (method: string) => (['get', 'head', 'delete'].includes(method) ? {} : { body: {} });

it('finds the routes', () => {
  expect(ROUTES.length).toBeGreaterThan(400);
  for (const known of ['put /api/v1/organization/users/:person_id', 'post /api/v1/microsoft/sync', 'get /a/:token/:filename']) {
    expect(ROUTES.map((r) => `${r.method} ${r.path}`)).toContain(known);
  }
});

describe('every route answers', () => {
  const named = ROUTES.filter((r) => /[:*]/.test(r.path));
  const fill = (path: string, value: string) => path.replace(/:\w+(\([^)]*\))?/g, value).replace(/\*/g, value);

  it.each(['%25', '%2541', '%25E0%25A4%25A', 'a%2540b.example', '%00', '%E0%A4%A'])('%s as each name in the address', async (value) => {
    expect(await unanswered(named.map((r) => ({ method: r.method, path: fill(r.path, value), ...withBody(r.method) })))).toEqual([]);
  }, 300_000);

  it('a list where the body should be an object', async () => {
    const writes = ROUTES.filter((r) => ['post', 'put', 'patch', 'delete'].includes(r.method));
    expect(await unanswered(writes.map((r) => ({ method: r.method, path: fill(r.path, 'x'), body: [null] as unknown[] })))).toEqual([]);
  }, 300_000);

  it('the database cannot be reached', async () => {
    databaseDown = true;
    // The asset proxy's status page waits for Redis, which there is none of here.
    const asked = ROUTES.filter((r) => r.path !== '/a/_health');
    expect(await unanswered(asked.map((r) => ({ method: r.method, path: fill(r.path, 'x'), ...withBody(r.method) })))).toEqual([]);
  }, 300_000);
});

it('a route added later is answered too, and its failure is logged once', async () => {
  const answer = await send('get', '/added-later');
  expect(answer.status).toBe(500);
  expect(answer.body).toBe('{"error":{"code":"internal_error","message":"Something went wrong."}}');
  // Only this failure: the Redis clients log to the same place when there is none.
  const failures = logged.mock.calls.filter(([message]) => message === 'A request failed in the error handler');
  expect(failures).toHaveLength(1);
});

describe('the sign-in paths answer', () => {
  it.each(['/api/auth/get-session', '/api/v1/auth/get-session'])('%s', async (path) => {
    expect((await send('get', path)).status).toBe(200);
    const refused = { status: 400, body: '{"error":{"code":"invalid_request","message":"This request cannot be read. Check its method and its Host header."}}' };
    for (const headers of [{ Host: '[' }, { Host: 'a b' }, { Host: 'name@host' }, { 'X-Forwarded-Proto': '::' }] as Array<Record<string, string>>) {
      expect([headers, await send('get', path, { headers })]).toEqual([headers, refused]);
    }
    expect(await send('trace', path)).toEqual(refused);
  });
});
