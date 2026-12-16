/**
 * Refused sign-in attempts are limited per address and per account, on every
 * way in, in every environment; reaching the limit means a wait, never a
 * disabled account.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import express, { Express } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { signInLimits, signInKind, addressKey, SIGN_IN_ATTEMPTS, SIGN_IN_WINDOW_MS } = await import('../middleware/sign-in-limits.js');

const GOOD = 'correct horse';

function app(): Express {
  const a = express();
  a.set('trust proxy', 1);
  a.use(express.json());
  a.use(cookieParser());
  a.use(['/api/auth', '/api/v1/auth'], signInLimits());
  // Stand-ins for the sign-in library and Helios's own auth routes.
  a.post('/api/auth/sign-in/email', (req, res) =>
    req.body.password === GOOD ? res.json({ ok: true }) : res.status(401).json({ code: 'INVALID_EMAIL_OR_PASSWORD' }));
  a.get('/api/auth/callback/google', (req, res) =>
    res.redirect(req.query['code'] === 'good' ? '/' : '/login?error=access_denied'));
  a.post('/api/auth/two-factor/verify-totp', (req, res) =>
    req.body.code === '123456' ? res.json({ ok: true }) : res.status(401).json({ code: 'INVALID_CODE' }));
  a.post('/api/auth/passkey/verify-authentication', (_req, res) => res.status(401).json({ code: 'PASSKEY_NOT_FOUND' }));
  a.post('/api/v1/auth/setup-password', (_req, res) => res.status(400).json({ error: 'Invalid or expired link' }));
  a.get('/api/auth/get-session', (_req, res) => res.status(401).json(null));
  return a;
}

const from = (ip: string) => ({ 'X-Forwarded-For': ip });
const signIn = (a: Express, ip: string, email: string, password = 'wrong') =>
  request(a).post('/api/auth/sign-in/email').set(from(ip)).send({ email, password });

async function refuse(times: number, send: () => Promise<{ status: number }>): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < times; i++) statuses.push((await send()).status);
  return statuses;
}

const saved = { ...process.env };
beforeEach(() => {
  delete process.env['SIGN_IN_LIMIT_ENABLED'];
});
afterEach(() => {
  process.env = { ...saved };
  jest.useRealTimers();
});

describe('per address', () => {
  it(`refuses the ${SIGN_IN_ATTEMPTS + 1}th refused attempt from one address, for any account`, async () => {
    const a = app();
    const statuses = await refuse(SIGN_IN_ATTEMPTS, () => signIn(a, '203.0.113.5', `p${Math.random()}@example.com`));
    expect(statuses.every((s) => s === 401)).toBe(true);
    const next = await signIn(a, '203.0.113.5', 'someone@example.com', GOOD);
    expect(next.status).toBe(429);
    expect(Number(next.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(next.headers['retry-after'])).toBeLessThanOrEqual(SIGN_IN_WINDOW_MS / 1000);
    // Another address is not affected.
    expect((await signIn(a, '203.0.113.6', 'someone@example.com', GOOD)).status).toBe(200);
  });

  it('counts IPv6 per /64', async () => {
    const a = app();
    await refuse(SIGN_IN_ATTEMPTS, () => signIn(a, `2001:db8:1:2::${Math.floor(Math.random() * 9999).toString(16)}`, `x${Math.random()}@example.com`));
    expect((await signIn(a, '2001:db8:1:2:ffff::1', 'y@example.com', GOOD)).status).toBe(429);
    expect(addressKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
  });
});

describe('per account', () => {
  it('refuses one account tried from many addresses', async () => {
    const a = app();
    const statuses = await refuse(SIGN_IN_ATTEMPTS, () => signIn(a, `198.51.100.${Math.floor(Math.random() * 250)}`, 'Target@Example.com'));
    expect(statuses.every((s) => s === 401)).toBe(true);
    expect((await signIn(a, '192.0.2.200', ' target@example.com ', GOOD)).status).toBe(429);
    // Other accounts from that address still sign in.
    expect((await signIn(a, '192.0.2.200', 'other@example.com', GOOD)).status).toBe(200);
  });

  it('limits two-factor codes per pending sign-in', async () => {
    const a = app();
    for (let i = 0; i < SIGN_IN_ATTEMPTS; i++) {
      await request(a).post('/api/auth/two-factor/verify-totp').set(from(`198.51.100.${i + 1}`))
        .set('Cookie', 'helios.two_factor=pending-1').send({ code: '000000' });
    }
    const res = await request(a).post('/api/auth/two-factor/verify-totp').set(from('192.0.2.99'))
      .set('Cookie', 'helios.two_factor=pending-1').send({ code: '123456' });
    expect(res.status).toBe(429);
  });
});

describe('every way in', () => {
  const paths: Array<[string, (a: Express, ip: string) => Promise<{ status: number }>]> = [
    ['email and password', (a, ip) => signIn(a, ip, `r${Math.random()}@example.com`)],
    ['Sign in with Google', (a, ip) => request(a).get('/api/auth/callback/google?code=bad').set(from(ip))],
    ['two-factor', (a, ip) => request(a).post('/api/auth/two-factor/verify-totp').set(from(ip)).send({ code: '000000' })],
    ['passkey', (a, ip) => request(a).post('/api/auth/passkey/verify-authentication').set(from(ip)).send({ response: { id: `k${Math.random()}` } })],
    ['set-password link', (a, ip) => request(a).post('/api/v1/auth/setup-password').set(from(ip)).send({ token: `t${Math.random()}`, password: 'x' })],
  ];
  it.each(paths)('%s: refused attempts are limited per address', async (_name, attempt) => {
    const a = app();
    await refuse(SIGN_IN_ATTEMPTS, () => attempt(a, '203.0.113.77'));
    expect((await attempt(a, '203.0.113.77')).status).toBe(429);
  });

  it('a successful Google sign-in does not count', async () => {
    const a = app();
    await refuse(SIGN_IN_ATTEMPTS + 5, () => request(a).get('/api/auth/callback/google?code=good').set(from('203.0.113.8')));
    expect((await request(a).get('/api/auth/callback/google?code=good').set(from('203.0.113.8'))).status).toBe(302);
  });

  it('matches paths without regard to case or a trailing slash', () => {
    expect(signInKind('/Sign-In/Email/')).toBe('password');
    expect(signInKind('/get-session')).toBeNull();
    expect(signInKind('/sign-out')).toBeNull();
  });
});

describe('never a lockout', () => {
  it('successful sign-ins are not counted', async () => {
    const a = app();
    const statuses = await refuse(SIGN_IN_ATTEMPTS * 2, () => signIn(a, '203.0.113.9', 'regular@example.com', GOOD));
    expect(statuses.every((s) => s === 200)).toBe(true);
  });

  it('the account signs in again once the window has passed', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const a = app();
    await refuse(SIGN_IN_ATTEMPTS, () => signIn(a, '203.0.113.10', 'waits@example.com'));
    expect((await signIn(a, '203.0.113.10', 'waits@example.com', GOOD)).status).toBe(429);
    jest.advanceTimersByTime(SIGN_IN_WINDOW_MS + 1000);
    expect((await signIn(a, '203.0.113.10', 'waits@example.com', GOOD)).status).toBe(200);
  });
});

describe('on in every environment', () => {
  it('stays on in development with the general rate limit turned off', async () => {
    process.env['NODE_ENV'] = 'development';
    process.env['RATE_LIMIT_ENABLED'] = 'false';
    const a = app();
    await refuse(SIGN_IN_ATTEMPTS, () => signIn(a, '203.0.113.11', 'dev@example.com'));
    expect((await signIn(a, '203.0.113.11', 'dev@example.com', GOOD)).status).toBe(429);
  });

  it('is off only when turned off explicitly', async () => {
    process.env['SIGN_IN_LIMIT_ENABLED'] = 'false';
    const a = app();
    await refuse(SIGN_IN_ATTEMPTS + 2, () => signIn(a, '203.0.113.12', 'test@example.com'));
    expect((await signIn(a, '203.0.113.12', 'test@example.com', GOOD)).status).toBe(200);
  });

  it('is mounted before the sign-in library and the auth routes', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const index = readFileSync(join(here, '..', 'api-mount.ts'), 'utf8');
    const mount = index.indexOf("app.use(['/api/auth', '/api/v1/auth'], signInLimits())");
    expect(mount).toBeGreaterThan(0);
    expect(mount).toBeLessThan(index.indexOf("app.all('/api/v1/auth/*'"));
    expect(mount).toBeLessThan(index.indexOf("app.all('/api/auth/*'"));
    expect(mount).toBeLessThan(index.indexOf("apiRouter.use('/auth'"));
  });
});
