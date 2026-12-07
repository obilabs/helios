/**
 * GET /api/v1/login-activity: the answer's shape, and the per-person filter.
 *
 * The console's `list logins --user=<email>` sends `email`; the route did not
 * read it, so the command listed everyone's logins under a filter it said it
 * had applied.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const ORG_ID = 'org-1';
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@example.com', role: 'admin', organizationId: ORG_ID };
    next();
  },
  requireAdmin: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/login-activity-sync.service.js', () => ({ loginActivitySync: {} }));
jest.unstable_mockModule('../services/geoip.service.js', () => ({ geoipService: {} }));

const { default: loginActivityRouter } = await import('../routes/login-activity.routes.js');

const ROW = { id: 'l-1', user_email: 'pat@example.com', login_timestamp: '2026-12-05T17:34:00.000Z', is_successful: true };

function app(): Express {
  const a = express();
  a.use('/api/v1/login-activity', loginActivityRouter);
  return a;
}

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [ROW] });
});

describe('GET /api/v1/login-activity', () => {
  it('answers with the events in data.events', async () => {
    const res = await request(app()).get('/api/v1/login-activity');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { events: [ROW], total: 1 } });
  });

  it('lists everyone when no person is named', async () => {
    await request(app()).get('/api/v1/login-activity?limit=10');
    const [text, params] = mockQuery.mock.calls[0];
    expect(text).not.toContain('user_email) =');
    expect(params).toEqual([ORG_ID, 10, 0]);
  });

  it('lists one person\'s logins when email is given, whatever its letter case', async () => {
    await request(app()).get('/api/v1/login-activity?limit=10&email=Pat%40Example.com');
    const [text, params] = mockQuery.mock.calls[0];
    expect(text).toContain('AND lower(user_email) = lower($2)');
    expect(text).toContain('LIMIT $3 OFFSET $4');
    expect(params).toEqual([ORG_ID, 'Pat@Example.com', 10, 0]);
  });

  it('keeps the country filter and the person filter apart', async () => {
    await request(app()).get('/api/v1/login-activity?country=CA&email=pat%40example.com');
    const [text, params] = mockQuery.mock.calls[0];
    expect(text).toContain('AND country_code = $2');
    expect(text).toContain('AND lower(user_email) = lower($3)');
    expect(params).toEqual([ORG_ID, 'CA', 'pat@example.com', 50, 0]);
  });
});
