/**
 * POST /api/v1/auth/login (routes/auth.routes.ts) has no code step:
 *
 * 1. A person with two-factor sign-in on gets no token from it; they are told
 *    to sign in on the web page, which asks for the code.
 * 2. Refused attempts are limited per visitor address and per account email
 *    (middleware/rate-limits.ts), and correct sign-ins are not counted.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import bcrypt from 'bcryptjs';

const TEST_SECRET = 'test-secret-for-login-limit-unit-tests-0123456789';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const logAuth = jest.fn<(...args: any[]) => Promise<any>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { logAuth },
  AuditActions: { AUTH_SIGN_IN_SUCCESS: 'auth.sign_in.success', AUTH_SIGN_IN_FAILURE: 'auth.sign_in.failure' },
}));
jest.unstable_mockModule('../config/secrets.js', () => ({
  getJwtSecret: () => TEST_SECRET,
  getAuthSecret: () => TEST_SECRET,
}));

const { SIGN_IN_ATTEMPTS } = await import('../middleware/rate-limits.js');
const { default: authRoutes } = await import('../routes/auth.routes.js');

const PASSWORD = 'correct-password';
const hash = await bcrypt.hash(PASSWORD, 4);

function app() {
  const a = express();
  // So each test can stand in for a different visitor address.
  a.set('trust proxy', true);
  a.use(express.json());
  a.use('/api/v1/auth', authRoutes);
  return a;
}
const server = app();

function accounts(twoFactor: boolean) {
  query.mockImplementation(async (sql: string, params?: any[]) => {
    if (String(sql).includes('FROM organization_users')) {
      return {
        rows: [{
          id: 'u-1', email: params?.[0], password_hash: hash, first_name: 'A', last_name: 'B',
          role: 'admin', is_active: true, organization_id: 'org-1', is_external_admin: false,
          two_factor_enabled: twoFactor, default_view: null,
        }],
      };
    }
    if (String(sql).includes('FROM organizations')) return { rows: [{ id: 'org-1', name: 'Example', domain: 'example.com' }] };
    return { rows: [], rowCount: 1 };
  });
}

const lastLoginWrites = () =>
  query.mock.calls.filter((c) => /UPDATE organization_users SET last_login/.test(String(c[0])));

let n = 0;
/** A fresh address and account for each test, so the limiters' counts do not carry over. */
function fresh() {
  n += 1;
  return { ip: `198.51.100.${n}`, email: `person${n}@example.com` };
}

const login = (ip: string, email: string, password: string) =>
  request(server).post('/api/v1/auth/login').set('X-Forwarded-For', ip).send({ email, password });

beforeEach(() => {
  query.mockReset();
  logAuth.mockReset();
  logAuth.mockResolvedValue('row-1');
});

describe('two-factor sign-in on', () => {
  it('issues no token and points to the web sign-in page', async () => {
    accounts(true);
    const { ip, email } = fresh();
    const res = await login(ip, email, PASSWORD);

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(JSON.stringify(res.body)).not.toMatch(/accessToken|refreshToken/);
    expect(res.body.error.message).toMatch(/web page/i);
    expect(lastLoginWrites()).toEqual([]);
    expect(logAuth).toHaveBeenCalledWith(expect.objectContaining({
      action: 'auth.sign_in.failure', outcome: 'blocked', userId: 'u-1',
    }));
  });

  it('a wrong password still gets the usual answer, so the reply does not reveal two-factor', async () => {
    accounts(true);
    const { ip, email } = fresh();
    const res = await login(ip, email, 'wrong-password');
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).not.toMatch(/two-factor/i);
  });

  it('two-factor off still signs in and issues tokens', async () => {
    accounts(false);
    const { ip, email } = fresh();
    const res = await login(ip, email, PASSWORD);
    expect(res.status).toBe(200);
    expect(res.body.data.tokens.accessToken).toEqual(expect.any(String));
  });
});

describe('limits on refused attempts', () => {
  it(`refuses the ${SIGN_IN_ATTEMPTS + 1}th refused attempt from one address`, async () => {
    accounts(false);
    const { ip } = fresh();
    for (let i = 0; i < SIGN_IN_ATTEMPTS; i++) {
      // Different accounts each time, so only the address limit can trip.
      expect((await login(ip, `spray${n}-${i}@example.com`, 'wrong')).status).toBe(401);
    }
    const res = await login(ip, `spray${n}-last@example.com`, PASSWORD);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it(`refuses the ${SIGN_IN_ATTEMPTS + 1}th refused attempt for one account, from any address`, async () => {
    accounts(false);
    const { email } = fresh();
    for (let i = 0; i < SIGN_IN_ATTEMPTS; i++) {
      expect((await login(`203.0.113.${i + 1}`, email, 'wrong')).status).toBe(401);
    }
    // A new address, and the account email typed differently: still the same account.
    const res = await login('203.0.113.200', `  ${email.toUpperCase()} `, PASSWORD);
    expect(res.status).toBe(429);
  });

  it('does not count correct sign-ins', async () => {
    accounts(false);
    const { ip, email } = fresh();
    for (let i = 0; i < SIGN_IN_ATTEMPTS + 2; i++) {
      expect((await login(ip, email, PASSWORD)).status).toBe(200);
    }
  });
});
