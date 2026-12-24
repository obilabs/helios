/**
 * Settings > Email routes (routes/email-settings.routes.ts).
 *
 * The REAL routes, send module and @obilabs/email package run; only the
 * database (an in-memory email_settings / email_attempts), the logger and the
 * auth middleware are replaced. the real requirePermission checks the user's permissions.
 *
 * Pins down:
 *   1. every route is admin-only (403 for a signed-in non-admin);
 *   2. credentials are stored encrypted and never returned, by GET or PUT;
 *   3. a blank credential keeps the saved one; invalid input is a 400 and
 *      writes nothing;
 *   4. the test send goes to the signed-in admin, is logged, and is limited;
 *   5. the outgoing queue routes: admin only, never show an email's inputs,
 *      validate the pause and limit, and cancel only a waiting email.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { parseCoreReply } from '@obilabs/core';

type QueryResult = { rows: any[]; rowCount?: number };
let settings: Record<string, any> | null;
let attempts: Array<Record<string, any>>;

let auditRows: any[][];

const mockQuery = jest.fn(async (text: string, params: any[] = []): Promise<QueryResult> => {
  if (text.includes('UPDATE email_settings')) {
    if (!settings) return { rows: [] };
    const [, paused, rate] = params;
    if (paused !== null) settings.queue_paused = paused;
    if (rate !== null) settings.queue_rate_per_minute = rate;
    return { rows: [{ organization_id: settings.organization_id }] };
  }
  if (text.includes('helios_audit_write(')) {
    auditRows.push(params);
    return { rows: [] };
  }
  // settings.email.get reads core's columns; the stand fills the ones it does not keep.
  if (text.includes('AS has_config')) {
    return {
      rows: settings
        ? [{ queue_rate_per_minute: 60, updated_at: '2026-12-01T00:00:00.000Z', ...settings, has_config: Boolean(settings.config_envelope) }]
        : [],
    };
  }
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
  authenticateToken: (req: any, res: any, next: any) => {
    if (!currentUser) return res.status(401).json({ success: false, error: 'Authentication required' });
    req.user = currentUser;
    next();
  },
}));

const { default: emailSettingsRoutes, resetTestSendLimitForTests } = await import('../routes/email-settings.routes.js');
const { resetLegacyImportForTests } = await import('../services/email-delivery.service.js');
const { useEmailQueueEngineForTests } = await import('../services/email-queue.service.js');

// The queue engine (pg-boss in the app) as the routes see it: a fixed list of jobs.
let jobs: any[];
const cancelled: string[][] = [];
const stand: import('../services/email-queue.service.js').EmailQueueEngine = {
  send: async () => null,
  fetch: async () => [],
  complete: async () => undefined,
  fail: async () => undefined,
  cancel: async (ids: string[]) => {
    cancelled.push(ids);
  },
  resume: async () => undefined,
  retry: async () => undefined,
  find: async (o: { id?: string; data?: any }) =>
    jobs.filter((j) => (o.id ? j.id === o.id : true) && (o.data ? j.data.organizationId === o.data.organizationId : true)),
};

const ORG = 'org-1';
const ADMIN = { userId: 'admin-1', email: 'admin@example.com', organizationId: ORG, role: 'admin', isAdmin: true, permissions: ['admin:full'] };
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
  auditRows = [];
  jobs = [];
  cancelled.length = 0;
  useEmailQueueEngineForTests(stand);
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
    // settings.email.get: no settings yet is a 404 in core's error shape.
    const res = await request(app()).get('/api/v1/settings/email');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    const form = await request(app()).get('/api/v1/settings/email/config');
    expect(form.status).toBe(200);
    expect(form.body.data.configured).toBe(false);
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
    expect(parseCoreReply('settings.email.get', get.body).data).toMatchObject({
      provider: 'smtp',
      has_config: true,
      from_address: 'helios@example.com',
      from_name: 'Helios',
    });

    const form = await request(app()).get('/api/v1/settings/email/config');
    expect(form.status).toBe(200);
    expect(JSON.stringify(form.body)).not.toContain(SECRET);
    expect(form.body.data).toMatchObject({
      provider: 'smtp',
      configured: true,
      config: { host: '127.0.0.1', port: 1, secure: false, username: 'relay' },
      secret_fields: { password: 'set' },
    });
    expect(form.body.data.config.password).toBeUndefined();
  });

  it('keeps the saved password when the field is left blank', async () => {
    await request(app()).put('/api/v1/settings/email').send(SMTP_BODY);
    const res = await request(app())
      .put('/api/v1/settings/email')
      .send({ ...SMTP_BODY, from_name: 'Renamed', config: { ...SMTP_BODY.config, password: '' } });
    expect(res.status).toBe(200);
    expect(res.body.data.from_name).toBe('Renamed');
    const form = await request(app()).get('/api/v1/settings/email/config');
    expect(form.body.data.secret_fields).toEqual({ password: 'set' });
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
    expect(res.body.error.code).toBe('email_not_configured');
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ purpose: 'test', to_address: ADMIN.email, status: 'failed' });
  });

  it('sends to the signed-in admin through the saved provider and reports the failure honestly', async () => {
    await request(app()).put('/api/v1/settings/email').send(SMTP_BODY);
    const res = await request(app()).post('/api/v1/settings/email/test').send({ to: 'someone-else@example.org' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('send_failed');
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ provider: 'smtp', purpose: 'test', to_address: ADMIN.email, status: 'failed' });

    const list = await request(app()).get('/api/v1/settings/email/attempts');
    expect(list.status).toBe(200);
    expect(list.body.data[0]).toMatchObject({ purpose: 'test', to_address: ADMIN.email, status: 'failed' });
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

describe('outgoing queue', () => {
  const WAITING = '11111111-1111-4111-8111-111111111111';
  const SENT_ID = '22222222-2222-4222-8222-222222222222';
  const job = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: 'helios-email',
    state,
    retryCount: 0,
    retryLimit: 4,
    startedOn: null as Date | null,
    startAfter: new Date(),
    createdOn: new Date(),
    output: null as object | null,
    data: {
      organizationId: ORG,
      purpose: 'lifecycle_notification',
      to: 'person@example.org',
      subjectUserId: null as string | null,
      inputs: { kind: 'task_assigned', variables: { taskTitle: 'Collect the laptop' } },
      requestedBy: null as string | null,
    },
    ...extra,
  });

  it.each([
    ['get', '/api/v1/settings/email/queue'],
    ['put', '/api/v1/settings/email/queue'],
    ['post', `/api/v1/settings/email/queue/${WAITING}/retry`],
    ['post', `/api/v1/settings/email/queue/${WAITING}/cancel`],
    ['post', '/api/v1/settings/email/queue/cancel-waiting'],
  ])('%s %s refuses a non-admin with 403 and touches nothing', async (method, path) => {
    currentUser = NON_ADMIN;
    jobs = [job(WAITING, 'created')];
    const res = await (request(app()) as any)[method](path).send({ paused: true });
    expect(res.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(cancelled).toHaveLength(0);
  });

  it('lists counts and the emails not sent, never what an email holds', async () => {
    jobs = [job(WAITING, 'created'), job(SENT_ID, 'completed')];
    const res = await request(app()).get('/api/v1/settings/email/queue');
    expect(res.status).toBe(200);
    expect(res.body.data.counts).toMatchObject({ pending: 1, sent: 1 });
    expect(res.body.data.items).toHaveLength(1);
    expect(res.body.data.items[0]).toMatchObject({ id: WAITING, status: 'pending', to_email: 'person@example.org' });
    expect(JSON.stringify(res.body)).not.toContain('Collect the laptop');
  });

  it.each([
    [{ rate_per_minute: 0 }],
    [{ rate_per_minute: 601 }],
    [{ rate_per_minute: 2.5 }],
    [{ paused: 'yes' }],
    [{}],
  ])('refuses %j with 400 and changes nothing', async (body) => {
    await request(app()).put('/api/v1/settings/email').send(SMTP_BODY);
    mockQuery.mockClear();
    const res = await request(app()).put('/api/v1/settings/email/queue').send(body);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('asks for email to be set up before it can be paused', async () => {
    const res = await request(app()).put('/api/v1/settings/email/queue').send({ paused: true });
    expect(res.status).toBe(409);
    expect(auditRows).toHaveLength(0);
  });

  it('pauses sending, records who did it, and reports it', async () => {
    await request(app()).put('/api/v1/settings/email').send(SMTP_BODY);
    const res = await request(app()).put('/api/v1/settings/email/queue').send({ paused: true });
    expect(res.status).toBe(200);
    expect(settings!.queue_paused).toBe(true);
    expect(res.body.data.paused).toBe(true);
    expect(JSON.stringify(auditRows)).toContain('email.queue_paused');
  });

  it('cancels a waiting email, and only a waiting one', async () => {
    jobs = [job(WAITING, 'created'), job(SENT_ID, 'completed')];
    expect((await request(app()).post(`/api/v1/settings/email/queue/${SENT_ID}/cancel`)).status).toBe(404);
    expect((await request(app()).post('/api/v1/settings/email/queue/not-an-id/cancel')).status).toBe(404);
    expect(cancelled).toHaveLength(0);

    const res = await request(app()).post(`/api/v1/settings/email/queue/${WAITING}/cancel`);
    expect(res.status).toBe(200);
    expect(cancelled).toEqual([[WAITING]]);
  });

  it("will not touch an email that is not this organization's", async () => {
    jobs = [job(WAITING, 'created', { data: { ...job(WAITING, 'created').data, organizationId: 'org-2' } })];
    expect((await request(app()).post(`/api/v1/settings/email/queue/${WAITING}/cancel`)).status).toBe(404);
    expect((await request(app()).post('/api/v1/settings/email/queue/cancel-waiting')).body.data.cancelled).toBe(0);
    expect(cancelled).toHaveLength(0);
  });
});
