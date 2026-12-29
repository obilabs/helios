/**
 * A handler or middleware that fails after waiting for something is answered
 * by the error handler, once, like one that throws (middleware/async-errors.ts).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

const error = jest.fn<(message: string, details?: Record<string, unknown>) => void>();
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error },
}));
await import('../middleware/async-errors.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const { inBackground } = await import('../lib/background.js');

/** Fails after waiting, as a query or a call to a provider does. */
const fails = async (reason: unknown = new Error('the reason')): Promise<never> => {
  await new Promise((done) => setTimeout(done, 5));
  throw reason;
};
function appWith(add: (app: Express) => void): Express {
  const app = express();
  add(app);
  app.use(errorHandler);
  return app;
}
const get = (app: Express, path = '/x') => request(app).get(path).timeout(5000);
const FAILED = { error: { code: 'internal_error', message: 'Something went wrong.' } };

beforeEach(() => error.mockClear());

describe('a failure after waiting answers 500 in the core error shape, and is logged once', () => {
  it.each<[string, (app: Express) => void]>([
    ['a route', (app) => { app.get('/x', async () => fails()); }],
    ['a route for several methods', (app) => { app.route('/x').all(async () => fails()); }],
    ['a middleware', (app) => { app.use(async () => fails()); app.get('/x', (_req, res) => { res.json({}); }); }],
    ['the second middleware of a route', (app) => { app.get('/x', (_req, _res, next) => next(), async () => fails(), (_req, res) => { res.json({}); }); }],
    ['a route of a router in a router', (app) => {
      const inner = express.Router();
      inner.get('/x', async () => fails());
      app.use(express.Router().use(inner));
    }],
    ['a callback for a route parameter', (app) => {
      const router = express.Router();
      router.param('name', async () => fails());
      router.get('/:name', (_req, res) => { res.json({}); });
      app.use(router);
    }],
    ['an error handler', (app) => {
      app.get('/x', () => { throw new Error('first'); });
      app.use(async (_err: unknown, _req: Request, _res: Response, _next: NextFunction) => fails());
    }],
    ['a route that fails without a reason', (app) => { app.get('/x', async () => fails(undefined)); app.get('/x', (_req, res) => { res.json({}); }); }],
    ['a route that fails with a word Express reads as "skip this route"', (app) => { app.get('/x', async () => fails('route')); app.get('/x', (_req, res) => { res.json({}); }); }],
    ['a route that throws at once', (app) => { app.get('/x', () => { throw new Error('at once'); }); }],
  ])('%s', async (_what, add) => {
    const res = await get(appWith(add));
    expect([res.status, res.body]).toEqual([500, FAILED]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([res.body, error.mock.calls])).not.toContain('the reason');
  });
});

describe('a request that has its answer keeps it', () => {
  it('a route that fails after it answered', async () => {
    const res = await get(appWith((app) => { app.get('/x', async (_req, r) => { r.json({ data: 1 }); await fails(); }); }));
    expect([res.status, res.body]).toEqual([200, { data: 1 }]);
    await new Promise((done) => setTimeout(done, 30));
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('a middleware that fails after it passed the request on', async () => {
    const app = appWith((a) => {
      a.use(async (_req, _res, next) => { next(); await fails(); });
      a.get('/x', async (_req, res) => { await new Promise((done) => setTimeout(done, 40)); res.json({ data: 1 }); });
    });
    const res = await get(app);
    expect([res.status, res.body]).toEqual([200, { data: 1 }]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('an answer that stops halfway is ended, not left open', async () => {
    const app = appWith((a) => { a.get('/x', async (_req, res) => { res.writeHead(200, { 'Content-Length': '100' }); res.write('part'); await fails(); }); });
    await expect(get(app)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(error).toHaveBeenCalledTimes(1);
  });
});

it('ordinary requests go through as before, and a route keeps the function it was given', async () => {
  const handler = async (_req: Request, res: Response) => { res.json({ data: 1 }); };
  const router = express.Router();
  router.param('id', (req, _res, next, value, name) => { (req as any).seen = [value, name]; next(); });
  router.get('/skip', (_req, _res, next) => next('route'), () => { throw new Error('skipped'); });
  router.get('/skip', handler);
  router.get('/by/:id', async (req, res) => { res.json({ data: (req as any).seen }); });
  router.get('/plain', handler);
  const app = appWith((a) => { a.use(router); });
  expect((await get(app, '/plain')).body).toEqual({ data: 1 });
  expect((await get(app, '/skip')).body).toEqual({ data: 1 });
  expect((await get(app, '/by/a%40b')).body).toEqual({ data: ['a@b', 'id'] });
  expect((await get(app, '/by/%E0%A4%A')).status).toBe(400);
  expect((await get(app, '/none')).status).toBe(404);
  expect((router.stack.at(-1) as any).route.stack[0].handle).toBe(handler);
});

it('work nobody waits for is logged when it fails', async () => {
  inBackground('The nightly job', fails());
  inBackground('Nothing to wait for', undefined);
  await new Promise((done) => setTimeout(done, 30));
  expect(error.mock.calls).toEqual([['The nightly job failed', { error: 'the reason' }]]);
});
