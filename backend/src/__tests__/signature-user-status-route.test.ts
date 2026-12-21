/**
 * The person panel's signature status comes from the table the sync writes.
 *
 * GET /signatures/users/:userId read `user_signatures`, which nothing writes,
 * so it answered 404 for everyone and the panel showed "Pending / Never" after
 * a successful deploy. The sync records its work in `user_signature_status`.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const query = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@example.com', role: 'admin', permissions: ['admin:full'], organizationId: 'org-1' };
    next();
  },
}));
jest.unstable_mockModule('../middleware/require-permission.js', () => ({
  requirePermission: () => (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@example.com', role: 'admin', permissions: ['admin:full'], organizationId: 'org-1' };
    next();
  },
}));
jest.unstable_mockModule('../services/signature-template.service.js', () => ({ signatureTemplateService: {} }));

const { default: router } = await import('../routes/signatures.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/signatures', router);
  return a;
}

beforeEach(() => {
  query.mockReset();
});

describe('GET /signatures/users/:userId', () => {
  it('reads the status the sync wrote, for this organization', async () => {
    query.mockResolvedValue({
      rows: [{
        id: 's-1',
        user_id: 'u-1',
        current_template_id: 't-1',
        assignment_source: 'user',
        sync_status: 'synced',
        last_synced_at: '2026-12-07T15:04:00.000Z',
        sync_attempts: 0,
        rendered_html: '<p>Pat Lee</p>',
        template_name: 'Standard',
        user_email: 'pat@example.com',
      }],
    });
    const res = await request(app()).get('/signatures/users/00000000-0000-4000-8000-0000000000b1');

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ sync_status: 'synced', last_synced_at: '2026-12-07T15:04:00.000Z', template_name: 'Standard' });
    const [text, params] = query.mock.calls[0];
    expect(text).toMatch(/FROM user_signature_status us\b/);
    expect(text).not.toMatch(/FROM user_signatures\b/);
    expect(params).toEqual(['00000000-0000-4000-8000-0000000000b1', 'org-1']);
  });

  it('answers 404 for a person the sync has no record of', async () => {
    query.mockResolvedValue({ rows: [] });
    const res = await request(app()).get('/signatures/users/00000000-0000-4000-8000-0000000000b2');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'not_found', message: 'User signature not found' } });
  });
});
