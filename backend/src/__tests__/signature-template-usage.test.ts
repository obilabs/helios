/**
 * A template's "users" figure and its in-use delete check read what the sync
 * deployed (`user_signature_status`), not `user_signatures`, which nothing
 * writes: the figure was always 0 and the check never refused.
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
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/signature-template.service.js', () => ({ signatureTemplateService: {} }));

const { default: router } = await import('../routes/signatures.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/signatures', router);
  return a;
}

const texts = (): string[] => query.mock.calls.map(([text]) => text);

beforeEach(() => {
  query.mockReset();
});

describe('template usage', () => {
  it('the list counts users from the table the sync writes', async () => {
    query.mockResolvedValue({ rows: [] });
    await request(app()).get('/signatures/templates');

    const list = texts().find((t) => /as usage_count/.test(t));
    expect(list).toBeDefined();
    expect(list).toMatch(/FROM user_signature_status us WHERE us\.current_template_id = st\.id/);
    expect(list).not.toMatch(/FROM user_signatures\b/);
  });

  it('refuses to delete a template that is someone\'s signature, and says what to do', async () => {
    query.mockImplementation(async (text: string) => {
      if (/FROM signature_templates WHERE id/.test(text)) return { rows: [{ id: 't-1' }] };
      if (/FROM user_signature_status WHERE current_template_id/.test(text)) return { rows: [{ count: '2' }] };
      return { rows: [{ count: '0' }] };
    });
    const res = await request(app()).delete('/signatures/templates/00000000-0000-4000-8000-0000000000a1');

    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({
      code: 'template_in_use',
      message: 'This template is the signature of 2 people right now. Remove its assignments, run a sync so their signatures are cleared, then delete it.',
      details: { usage_count: 2 },
    });
    expect(texts().some((t) => /^\s*UPDATE signature_templates/.test(t))).toBe(false);
    expect(texts().some((t) => /FROM user_signatures\b/.test(t))).toBe(false);
  });

  it('deletes a template nobody has', async () => {
    query.mockImplementation(async (text: string) => {
      if (/FROM signature_templates WHERE id/.test(text)) return { rows: [{ id: 't-1' }] };
      return { rows: [{ count: '0' }] };
    });
    const res = await request(app()).delete('/signatures/templates/00000000-0000-4000-8000-0000000000a1');

    expect(res.status).toBe(200);
    expect(texts().some((t) => /UPDATE signature_templates SET status = 'archived', is_active = false/.test(t))).toBe(true);
  });
});

describe('deleted templates leave the list', () => {
  it('the list leaves out archived (deleted) templates by default', async () => {
    query.mockResolvedValue({ rows: [{ count: '0' }] });
    await request(app()).get('/signatures/templates');

    const list = texts().find((t) => /as usage_count/.test(t));
    expect(list).toMatch(/st\.status <> 'archived'/);
  });

  it('can still list archived templates when asked by status', async () => {
    query.mockResolvedValue({ rows: [{ count: '0' }] });
    await request(app()).get('/signatures/templates?status=archived');

    const call = query.mock.calls.find(([t]) => /as usage_count/.test(t))!;
    expect(call[0]).not.toMatch(/<> 'archived'/);
    expect(call[0]).toMatch(/st\.status = \$2/);
    expect(call[1]).toContain('archived');
  });
});
