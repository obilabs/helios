/**
 * Settings > Email routes (routes/email-settings.routes.ts).
 *
 * The REAL routes, send module and @obilabs/email package run; only the
 * database (an in-memory email_settings / email_attempts), the logger and the
 * auth middleware are replaced. requireAdmin is reimplemented faithfully.
 *
 * Pins down:
 *   1. every route is admin-only (403 for a signed-in non-admin);
 *   2. credentials are stored encrypted and never returned, by GET or PUT;
 *   3. a blank credential keeps the saved one; invalid input is a 400 and
 *      writes nothing;
 *   4. the test send goes to the signed-in admin, is logged, and is limited.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

type QueryResult = { rows: any[]; rowCount?: number };
let settings: Record<string, any> | null;
let attempts: Array<Record<string, any>>;

const mockQuery = jest.fn(async (text: string, params: any[] = []): Promise<QueryResult> => {
  if (text.includes('FROM email_settings')) return { rows: settings ? [settings] : [] };
  if (text.includes('INSERT INTO email_settings')) {
    const [organization_id, provider, config_envelope, from_address, from_name, reply_to] = params;
    settings = { ...(settings ?? {}), organization_id, provider, config_envelope, from_address, from_name, reply_to };
    return { rows: [] };
  }
  if (text.includes('INSERT INTO email_attempts')) {
    const [organization_id, provider, purpose, to_address, subject, status, error_code, error_message] = params;
    attempts.push({
      id: `a${attempts.length}`, organization_id, provider, purpose, to_address, subject, status,
      error_code, error_message, attempted_at: new Date().toISOString(),
    });
    return { rows: [] };
  }
  if (text.includes('FROM email_attempts')) return { rows: [...attempts].reverse() };
  if (text.includes('FROM organizations')) return { rows: [] };
  return { rows: [] };
});
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

let currentUser: Record<string, unknown> | null;
jest.unstable_mockModule('../middleware/auth.js', () => ({
  requireAuth: (req: any, res: any, next: any) => {
    if (!currentUser) return res.status(401).json({ success: false, error: 'Authentication required' });
    req.user = currentUser;
    next();
  },
  requireAdmin: (req: any, res: any, next: any) => {
    if (!req.user) return res.status(401).json({ success: false, error: 'Authentication required' });
    if (!req.user.isAdmin) return res.status(403).json({ success: false, error: 'Forbidden' });
    next();
  },
}));

const { default: emailSettingsRoutes, resetTestSendLimitForTests } = await import('../routes/email-settings.routes.js');
const { resetLegacyImportForTests } = await import('../services/email-delivery.service.js');

const ORG = 'org-1';
const ADMIN = { userId: 'admin-1', email: 'admin@example.com', organizationId: ORG, role: 'admin', isAdmin: true };
const NON_ADMIN = { userId: 'user-1', email: 'user@example.com', organizationId: ORG, role: 'user', isAdmin: false };
const SECRET = 'smtp-password-never-returned';

// Port 1 on loopback refuses at once, so the real SMTP provider fails fast and offline.
const SMTP_BODY = {
  provider: 'smtp',
  config: { host: '127.0.0.1', port: 1, secure: false, username: 'relay', password: SECRET },
  from_address: 'helios@example.com',
  from_name: 'Helios',
};

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/settings/email', emailSettingsRoutes);
  return a;
}

beforeEach(() => {
  settings = null;
  attempts = [];
  currentUser = ADMIN;
  mockQuery.mockClear();
  resetLegacyImportForTests();
  resetTestSendLimitForTests();
});

describe('admin gate', () => {
  it.each([
    ['get', '/api/v1/settings/email'],
    ['put', '/api/v1/settings/email'],
    ['post', '/api/v1/settings/email/test'],
    ['get', '/api/v1/settings/email/attempts'],
  ])('%s %s refuses a non-admin with 403 and touches nothing', async (method, path) => {
    currentUser = NON_ADMIN;
    const res = await (request(app()) as any)[method](path).send(SMTP_BODY);
    expect(res.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('refuses an anonymous caller with 401', async () => {
    currentUser = null;
    expect((await request(app()).get('/api/v1/settings/email')).status).toBe(401);
  });
});

describe('GET / PUT settings', () => {
  it('reports "not configured" before anything is saved', async () => {
    const res = await request(app()).get('/api/v1/settings/email');
    expect(res.status).toBe(200);
    expect(res.body.data.configured).toBe(false);
  });

  it('saves encrypted and never returns the credential', async () => {
    const put = await request(app()).put('/api/v1/settings/email').send(SMTP_BODY);
    expect(put.status).toBe(200);
    expect(JSON.stringify(put.body)).not.toContain(SECRET);

    // Stored as an envelope, not plaintext.
    expect(settings!.config_envelope).toMatch(/^v1\./);
    expect(JSON.stringify(settings)).not.toContain(SECRET);

    const get = await request(app()).get('/api/v1/settings/email');
    expect(get.status).toBe(200);
    expect(JSON.stringify(get.body)).not.toContain(SECRET);
    expect(get.body.data).toMatchObject({
      provider: 'smtp',
      configured: true,
      config: { host: '127.0.0.1', port: 1, secure: false, username: 'relay' },
      secretFields: { password: 'set' },
      fromAddress: 'helios@example.com',
      fromName: 'Helios',
    });
    expect(get.body.data.config.password).toBeUndefined();
  });

  it('keeps the saved password when the field is left blank', async () => {
    await request(app()).put('/api/v1/settings/email').send(SMTP_BODY);
    const res = await request(app())
      .put('/api/v1/settings/email')
      .send({ ...SMTP_BODY, from_name: 'Renamed', config: { ...SMTP_BODY.config, password: '' } });
    expect(res.status).toBe(200);
    expect(res.body.data.secretFields).toEqual({ password: 'set' });
    expect(res.body.data.fromName).toBe('Renamed');
  });

  it('rejects invalid provider settings with 400 and writes nothing', async () => {
    const res = await request(app())
      .put('/api/v1/settings/email')
      .send({ ...SMTP_BODY, config: { host: '', port: 'x' } });
    expect(res.status).toBe(400);
    expect(res.body.error.details.map((d: any) => d.field)).toEqual(
      expect.arrayContaining(['config.host', 'config.port']),
    );
    expect(settings).toBeNull();
  });
});

describe('POST /test and GET /attempts', () => {
  it('says email is not configured when nothing is saved, and logs the attempt', async () => {
    const res = await request(app()).post('/api/v1/settings/email/test');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('email-not-configured');
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ purpose: 'test', to_address: ADMIN.email, status: 'failed' });
  });

  it('sends to the signed-in admin through the saved provider and reports the failure honestly', async () => {
    await request(app()).put('/api/v1/settings/email').send(SMTP_BODY);
    const res = await request(app()).post('/api/v1/settings/email/test').send({ to: 'someone-else@example.org' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('send-failed');
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ provider: 'smtp', purpose: 'test', to_address: ADMIN.email, status: 'failed' });

    const list = await request(app()).get('/api/v1/settings/email/attempts');
    expect(list.status).toBe(200);
    expect(list.body.data[0]).toMatchObject({ purpose: 'test', toAddress: ADMIN.email, status: 'failed' });
    expect(JSON.stringify(list.body)).not.toContain(SECRET);
  });

  it('limits test sends to 5 an hour per admin', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await request(app()).post('/api/v1/settings/email/test')).status).toBe(400);
    }
    const res = await request(app()).post('/api/v1/settings/email/test');
    expect(res.status).toBe(429);
    expect(attempts).toHaveLength(5);
  });
});
