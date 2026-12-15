/**
 * The audit middleware records a request once and reads the full request path,
 * whichever prefix it is mounted under.
 */
import { jest, describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { auditMiddleware, requestPath, auditedRequestBody, SENSITIVE_BODY_ROUTES } = await import('../middleware/audit.middleware.js');

function request(originalUrl: string, mountRelativePath: string, method = 'POST') {
  return {
    method,
    originalUrl,
    path: mountRelativePath,
    params: {},
    body: {},
    headers: {},
    get: (): undefined => undefined,
    ip: '127.0.0.1',
    socket: {},
  } as any;
}

function response() {
  const on = jest.fn<(...args: any[]) => any>();
  return { on, statusCode: 200, getHeader: (): undefined => undefined } as any;
}

describe('audit middleware', () => {
  it('reads the full path, not the mount-relative one', () => {
    expect(requestPath({ originalUrl: '/api/v1/users?limit=5', path: '/users' } as any)).toBe('/api/v1/users');
    expect(requestPath({ originalUrl: '', path: '/users' } as any)).toBe('/users');
  });

  it('attaches one record to a request that passes through it twice', async () => {
    const req = request('/api/v1/lifecycle/offboard', '/lifecycle/offboard');
    const res = response();
    const next = jest.fn<(...args: any[]) => any>();

    await auditMiddleware(req, res, next);
    await auditMiddleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(2);
    expect(res.on.mock.calls.filter((c: any[]) => c[0] === 'finish')).toHaveLength(1);
  });

  it('does not record reads or excluded paths', async () => {
    const read = response();
    await auditMiddleware(request('/api/v1/organization/users', '/organization/users', 'GET'), read, jest.fn());
    expect(read.on).not.toHaveBeenCalled();

    const health = response();
    await auditMiddleware(request('/api/v1/health', '/health'), health, jest.fn());
    expect(health.on).not.toHaveBeenCalled();
  });

  it('is mounted once in the application', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const index = fs.readFileSync(path.join(here, '..', 'api-mount.ts'), 'utf8');
    const mounts = index.match(/app\.use\([^)]*auditMiddleware\)/g) || [];
    expect(mounts).toEqual(["app.use('/api', auditMiddleware)"]);
  });
});

describe('request bodies the audit log never stores', () => {
  const secret = { name: 'CI key', permissions: ['admin:full'], clientSecret: 's3cr3t', serviceAccountKey: '{"client_email":"x@y"}' };

  it.each([
    '/api/v1/organization/api-keys',
    '/api/v1/organization/api-keys/3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b/renew',
    '/api/v1/modules/google-workspace/configure',
    '/api/v1/modules/google-workspace/test',
    '/api/v1/google-workspace/setup',
    '/api/v1/google-workspace/test-credentials',
    '/api/v1/microsoft/connect',
    '/api/v1/microsoft/test',
    '/api/v1/settings/email',
    '/api/v1/settings/email/test',
    '/api/v1/auth/setup-password',
    '/api/v1/organization/setup',
    '/API/V1/Organization/Api-Keys',
  ])('%s stores [SENSITIVE]', (path) => {
    expect(auditedRequestBody(path, secret)).toBe('[SENSITIVE]');
  });

  it('every entry is a path under /api/v1', () => {
    for (const route of SENSITIVE_BODY_ROUTES) expect(route.startsWith('/api/v1/')).toBe(true);
  });

  it('another route keeps its body, with secret-looking keys redacted', () => {
    const stored = auditedRequestBody('/api/v1/organization/departments', { name: 'Ops', clientSecret: 'x' }) as Record<string, unknown>;
    expect(stored.name).toBe('Ops');
    expect(stored.clientSecret).not.toBe('x');
  });
});
