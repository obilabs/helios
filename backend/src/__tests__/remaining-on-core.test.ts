/**
 * The last answers that still used the older `{ success, ... }` or
 * `{ error: '...' }` bodies, now on core's shapes (lib/api-reply.ts):
 *
 *   - the signature asset proxy (/a/_health, /a/{token});
 *   - the catch-all error handler (bad JSON, a body too large, a thrown error);
 *   - the setup check on /api/v1 (setup not done, the check failing);
 *   - the rate limits: app-wide, the password-check limit, the sign-in limits;
 *   - the in-process call's "nothing answered" 404.
 *
 * The MTP surface (/api/v1/mtp/*) keeps its frozen bodies.
 *
 * Every case runs once, in order (the asset proxy's own rate limit last, as it
 * counts per address for the whole module), and two blocks read the results:
 * "statuses" holds on main and on this branch; "shapes" is what moved.
 */
import { jest, describe, it, expect, beforeAll } from '@jest/globals';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import request from 'supertest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { errorReply } from '@obilabs/core';

const SECRET = 'provider said: token ya29.secret-value';

const asset: Record<string, unknown> = {
  id: 'a0000000-0000-4000-8000-000000000001', organization_id: 'org-1', storage_type: 'minio', storage_path: 'assets/logo.png',
  name: 'Logo', filename: 'logo.png', mime_type: 'image/png', size_bytes: 10, folder_id: null, category: 'signatures',
  access_token: 'tok-public', is_public: true, access_count: 0, last_accessed_at: null, created_by: null,
  created_at: new Date(), updated_at: new Date(),
};
const assets: Record<string, Record<string, unknown>> = {
  'tok-public': asset,
  'tok-private': { ...asset, access_token: 'tok-private', is_public: false },
  'tok-offline': { ...asset, access_token: 'tok-offline', storage_path: 'assets/offline.png' },
  'tok-throws': { ...asset, access_token: 'tok-throws', storage_path: 'assets/throws.png' },
};

const mockQuery = jest.fn(async (text: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number }> => {
  const sql = String(text);
  if (sql.includes('FROM media_assets') && sql.includes('access_token')) {
    const row = assets[String(params?.[0])];
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  }
  if (/helios_audit_write/i.test(sql)) return { rows: [{ id: 'audit-1' }], rowCount: 1 };
  return { rows: [], rowCount: 0 };
});
const dbMock = {
  query: mockQuery,
  inTransaction: async (fn: () => Promise<unknown>): Promise<unknown> => fn(),
  getClient: async (): Promise<unknown> => ({ query: mockQuery, release: (): void => undefined }),
  transaction: async (fn: (c: unknown) => Promise<unknown>): Promise<unknown> => fn({ query: mockQuery }),
};
jest.unstable_mockModule('../database/connection.js', () => ({ db: dbMock, default: dbMock }));
const logs: unknown[][] = [];
const record = (...args: unknown[]) => { logs.push(args); };
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: record, error: record, debug: jest.fn() },
}));

let setup: 'done' | 'pending' | 'throws' = 'done';
jest.unstable_mockModule('../database/init.js', () => ({
  dbInitializer: {
    isPlatformSetupComplete: async (): Promise<boolean> => {
      if (setup === 'throws') throw new Error(SECRET);
      return setup === 'done';
    },
  },
}));
const mockAuth = { api: { getSession: async (): Promise<null> => null } };
jest.unstable_mockModule('../lib/auth.js', () => ({
  reloadAuth: jest.fn(), auth: mockAuth, googleSignInActive: () => false, signInRefused: () => new Error('refused'),
}));
jest.unstable_mockModule('../lib/auth-handler.js', () => ({
  auth: mockAuth,
  authHandler: (_req: unknown, res: any) => { res.statusCode = 200; res.setHeader('Content-Type', 'application/json'); res.end('{"library":true}'); },
}));
const { mountApi } = await import('../api-mount.js');
const { csrfProtection } = await import('../middleware/csrf.js');
const { requestIdMiddleware } = await import('../middleware/request-id.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const rateLimits: Record<string, any> = await import('../middleware/rate-limits.js');
const { signInLimits, SIGN_IN_ATTEMPTS } = await import('../middleware/sign-in-limits.js');
const { callApiAsCaller } = await import('../lib/in-process-request.js');
const { mediaAssetCacheService } = await import('../services/media-asset-cache.service.js');
const { mediaAssetStorageService } = await import('../services/media-asset-storage.service.js');

// The asset proxy's cache and storage, answered here (no Redis, no storage).
Object.assign(mediaAssetCacheService, {
  get: async (token: string): Promise<null> => { if (token === 'tok-throws') throw new Error(SECRET); return null; },
  set: async (): Promise<void> => undefined,
  getStats: async (): Promise<{ connected: boolean; keyCount: number }> => ({ connected: true, keyCount: 3 }),
});
Object.assign(mediaAssetStorageService, {
  getAssetFile: async (_org: string, path: string): Promise<{ status: string; data?: Buffer }> =>
    path.includes('offline') ? { status: 'unavailable' } : { status: 'ok', data: Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('png')]) },
  getSettings: async (): Promise<{ cacheTtlSeconds: number }> => ({ cacheTtlSeconds: 60 }),
});

/** The API as index.ts builds it, with routes that fail on purpose ahead of it. */
function apiApp(): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '200b' }));
  app.use(cookieParser());
  app.use(csrfProtection);
  app.use(requestIdMiddleware);
  app.get('/api/v1/test-failures/throws', () => { throw new Error(SECRET); });
  app.get('/api/v1/test-failures/not-found', (_req, _res, next: NextFunction) => next(Object.assign(new Error(SECRET), { statusCode: 404 })));
  app.get('/api/v1/mtp/test-failures/throws', () => { throw new Error(SECRET); });
  mountApi(app);
  app.use(errorHandler);
  return app;
}

/** An app where nothing answers the inner request, so the in-process fallback does. */
function inProcessApp(): Express {
  const app = express();
  app.get('/api/v1/test-failures/in-process', async (req: Request, res: Response) => {
    res.json(await callApiAsCaller(req, 'GET', '/api/v1/test-failures/nothing-here'));
  });
  return app;
}

/** The app-wide limit as index.ts configures it, with a budget of one. */
function appLimitApp(): Express {
  const app = express();
  const refusal = rateLimits['appLimitRefusal']
    ? { handler: rateLimits['appLimitRefusal'] }
    : { message: { error: 'Too many requests from this IP, please try again later.' } };
  app.use(rateLimit({ windowMs: 60_000, max: 1, standardHeaders: true, legacyHeaders: false, ...refusal }));
  app.get(['/api/v1/organization/current', '/api/v1/mtp/poll'], (_req, res) => res.json({ data: {} }));
  return app;
}

/** The password-check limit, one refused attempt allowed. */
function passwordLimitApp(): Express {
  const app = express();
  app.use((req, _res, next) => { (req as any).user = { userId: 'u1' }; next(); });
  app.post('/api/v1/user/change-password', rateLimits['perUserLimit'](1, 'Too many attempts to change the password.'),
    (_req: Request, res: Response) => res.status(401).json({ error: { code: 'wrong_password', message: 'No.' } }));
  return app;
}

function signInApp(): Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(['/api/auth', '/api/v1/auth'], signInLimits());
  app.post('/api/auth/sign-in/email', (_req, res) => res.status(401).json({ code: 'INVALID_EMAIL_OR_PASSWORD' }));
  return app;
}

type Got = { status: number; body: any; headers: Record<string, string> };
type Expect =
  | { code: string; message?: string; details?: unknown }
  | { data: unknown }
  | { legacy: (body: any) => void };
interface Case { name: string; status: number; expect: Expect; run: () => Promise<Got> }

const api = apiApp();
const get = (path: string) => () => request(api).get(path).set('X-Forwarded-For', '198.51.100.7') as unknown as Promise<Got>;

async function repeat(times: number, send: () => Promise<Got>): Promise<Got> {
  let last: Got | undefined;
  for (let i = 0; i < times; i++) last = await send();
  return last!;
}
const withSetup = (state: typeof setup, send: () => Promise<Got>) => async () => {
  setup = state;
  try { return await send(); } finally { setup = 'done'; }
};

const CASES: Case[] = [
  // The asset proxy (public, in sent mail).
  { name: 'asset proxy health', status: 200, expect: { data: { service: 'asset-proxy', cache: { connected: true, key_count: 3 } } }, run: get('/a/_health') },
  { name: 'asset: unknown token', status: 404, expect: { code: 'not_found', message: 'Asset not found.' }, run: get('/a/tok-none') },
  { name: 'asset: unknown token with a filename', status: 404, expect: { code: 'not_found', message: 'Asset not found.' }, run: get('/a/tok-none/logo.png') },
  { name: 'asset: not public', status: 403, expect: { code: 'forbidden', message: 'This asset is not public.' }, run: get('/a/tok-private') },
  { name: 'asset: storage unavailable', status: 503, expect: { code: 'unavailable', message: 'Storage is temporarily unavailable.' }, run: get('/a/tok-offline') },
  { name: 'asset: a read throws', status: 500, expect: { code: 'internal_error', message: 'Something went wrong.' }, run: get('/a/tok-throws') },
  { name: 'asset: served image', status: 200, expect: { legacy: (body) => expect(Buffer.isBuffer(body)).toBe(true) }, run: get('/a/tok-public') },

  // The catch-all error handler.
  {
    name: 'error handler: body is not JSON', status: 400, expect: { code: 'invalid_json', message: 'The request body is not valid JSON.' },
    run: () => request(api).post('/api/v1/organization/departments').set('Content-Type', 'application/json').send('{"name":') as any,
  },
  {
    name: 'error handler: body too large', status: 413, expect: { code: 'payload_too_large', message: 'The request body is too large.' },
    run: () => request(api).post('/api/v1/organization/departments').send({ name: 'x'.repeat(400) }) as any,
  },
  { name: 'error handler: a route throws', status: 500, expect: { code: 'internal_error', message: 'Something went wrong.' }, run: get('/api/v1/test-failures/throws') },
  { name: 'error handler: next(err) with 404', status: 404, expect: { code: 'not_found', message: 'The request could not be completed.' }, run: get('/api/v1/test-failures/not-found') },
  {
    name: 'error handler on the MTP surface: frozen body', status: 500,
    expect: { legacy: (body) => expect(body).toEqual({ success: false, error: 'Internal Server Error', requestId: expect.any(String) }) },
    run: get('/api/v1/mtp/test-failures/throws'),
  },

  // The setup check.
  {
    name: 'setup not done', status: 503, expect: { code: 'setup_required', message: 'Complete platform setup before using this.', details: { setup_url: '/platform/setup' } },
    run: withSetup('pending', get('/api/v1/organization/users')),
  },
  {
    name: 'setup not done, MTP surface: frozen body', status: 503,
    expect: { legacy: (body) => expect(body).toEqual({ error: 'Platform setup required', setupUrl: '/platform/setup', message: 'Please complete platform setup before accessing this resource.', requestId: expect.any(String) }) },
    run: withSetup('pending', get('/api/v1/mtp/poll')),
  },
  {
    name: 'setup check fails', status: 500, expect: { code: 'internal_error', message: 'Unable to determine platform setup status.' },
    run: withSetup('throws', get('/api/v1/organization/users')),
  },
  {
    name: 'setup check fails, MTP surface: frozen body', status: 500,
    expect: { legacy: (body) => expect(body).toEqual({ error: 'Platform setup check failed', message: 'Unable to determine platform setup status.', requestId: expect.any(String) }) },
    run: withSetup('throws', get('/api/v1/mtp/poll')),
  },

  // In process: nothing answered the inner request.
  {
    name: 'in-process call that nothing answers', status: 200,
    expect: { data: undefined },
    run: () => request(inProcessApp()).get('/api/v1/test-failures/in-process') as any,
  },

  // The rate limits.
  {
    name: 'app-wide limit', status: 429,
    expect: { code: 'rate_limited', message: 'Too many requests from this address. Wait a few minutes and try again.' },
    run: (() => { const app = appLimitApp(); return () => repeat(2, () => request(app).get('/api/v1/organization/current') as any); })(),
  },
  {
    name: 'app-wide limit, MTP surface: frozen body', status: 429,
    expect: { legacy: (body) => expect(body).toEqual({ error: 'Too many requests from this IP, please try again later.' }) },
    run: (() => { const app = appLimitApp(); return () => repeat(2, () => request(app).get('/api/v1/mtp/poll') as any); })(),
  },
  {
    name: 'password-check limit', status: 429, expect: { code: 'rate_limited', message: 'Too many attempts to change the password.' },
    run: (() => { const app = passwordLimitApp(); return () => repeat(2, () => request(app).post('/api/v1/user/change-password').send({}) as any); })(),
  },
  {
    name: 'sign-in limit', status: 429, expect: { code: 'rate_limited', message: 'Too many sign-in attempts. Wait 15 minutes and try again.' },
    run: (() => {
      const app = signInApp();
      return () => repeat(SIGN_IN_ATTEMPTS + 1, () => request(app).post('/api/auth/sign-in/email').set('X-Forwarded-For', '203.0.113.9').send({ email: 'p@example.test', password: 'x' }) as any);
    })(),
  },

  // Last: the asset proxy's own limit (100 a minute per address) is spent here.
  {
    name: 'asset proxy limit', status: 429, expect: { code: 'rate_limited', message: 'Too many requests. Try again shortly.', details: { retry_after: expect.any(Number) } },
    run: () => repeat(101, () => request(api).get('/a/tok-none').set('X-Forwarded-For', '198.51.100.99') as any),
  },
];

const results = new Map<string, Got>();
beforeAll(async () => {
  for (const c of CASES) {
    const res = await c.run();
    results.set(c.name, { status: res.status, body: res.body, headers: res.headers });
  }
}, 120_000);

describe('statuses (unchanged from main)', () => {
  it.each(CASES.map((c) => [c.name, c.status] as const))('%s: %i', (name, status) => {
    expect(results.get(name)!.status).toBe(status);
  });

  it('the in-process call still reports the inner 404', () => {
    expect(results.get('in-process call that nothing answers')!.body.status).toBe(404);
  });

  it('the sign-in limit still says when to come back', () => {
    expect(results.get('sign-in limit')!.headers['retry-after']).toBe('900');
  });
});

describe('shapes', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const got = results.get(c.name)!;
    if ('legacy' in c.expect) return c.expect.legacy(got.body);
    if ('data' in c.expect) {
      if (c.name.startsWith('in-process')) {
        expect(got.body.body).toEqual({ error: { code: 'not_found', message: 'Not found.' } });
        return;
      }
      expect(got.body).toEqual({ data: c.expect.data });
      return;
    }
    expect(errorReply.safeParse(got.body).success).toBe(true);
    const error: Record<string, unknown> = { code: c.expect.code, message: c.expect.message ?? expect.any(String) };
    if (c.expect.details !== undefined) error['details'] = c.expect.details;
    expect(got.body).toEqual({ error });
  });

  it('the asset proxy\'s 429 says how long to wait, in details and the header', () => {
    const got = results.get('asset proxy limit')!;
    expect(got.body.error.details.retry_after).toBeGreaterThan(0);
    expect(Number(got.headers['retry-after'])).toBe(got.body.error.details.retry_after);
  });

  it('no reply or log line carries the caught error\'s text', () => {
    for (const [name, got] of results) {
      expect([name, JSON.stringify(got.body ?? null).includes('ya29')]).toEqual([name, false]);
    }
    expect(JSON.stringify(logs)).not.toContain('ya29');
    expect(JSON.stringify(logs)).not.toContain('provider said');
  });

  it('index.ts answers the app-wide limit through the shared refusal', () => {
    const src = readFileSync(fileURLToPath(new URL('../index.ts', import.meta.url)), 'utf8');
    expect(src).toMatch(/handler:\s*appLimitRefusal/);
    expect(src).not.toMatch(/message:\s*\{\s*error:\s*'Too many requests/);
  });

  it('nothing outside the MTP surface still builds the older bodies', () => {
    for (const file of ['../middleware/errorHandler.ts', '../middleware/rate-limits.ts', '../middleware/sign-in-limits.ts', '../routes/asset-proxy.routes.ts', '../lib/in-process-request.ts']) {
      const src = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
      const outsideMtp = src.replace(/if \(onMtpPath[\s\S]*?\r?\n {2,4}\}\r?\n/g, '');
      expect([file, /success:\s*(true|false)|errorResponse\(|successResponse\(/.test(outsideMtp)]).toEqual([file, false]);
    }
  });
});
