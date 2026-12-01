/**
 * A person sets their own professional designation ("PhD") on My Profile.
 *
 * Email signatures have {{professional_designation}} and
 * {{full_name_with_designation}}, but until 2026-12-01 no screen could set the
 * value, so a person who wanted "Ava Lin, PhD" could not get it.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const query = jest.fn<(sql: string, params?: unknown[]) => Promise<any>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.user = { userId: 'u1', organizationId: 'org-1', role: 'user' }; next(); },
  requireEmployee: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/media-upload.service.js', () => ({ mediaUploadService: {}, MediaType: {} }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { track: jest.fn() } }));

const { default: meRoutes } = await import('../routes/me.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/me', meRoutes);
  return a;
}

function updateCall() {
  return query.mock.calls.find(([sql]) => /UPDATE organization_users\s+SET (?!profile_completeness)/.test(String(sql)));
}

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [{ id: 'u1' }], rowCount: 1 });
});

describe('PUT /me/profile professionalDesignation', () => {
  it('saves the designation, trimmed', async () => {
    const res = await request(app()).put('/api/v1/me/profile').send({ professionalDesignation: '  PhD ' });
    expect(res.status).toBe(200);
    const [sql, params] = updateCall()!;
    expect(String(sql)).toMatch(/professional_designation = \$1/);
    expect(params).toEqual(['PhD', 'u1']);
  });

  it('clears it when emptied', async () => {
    await request(app()).put('/api/v1/me/profile').send({ professionalDesignation: '' });
    const [, params] = updateCall()!;
    expect(params).toEqual([null, 'u1']);
  });

  it('refuses more than 50 characters and writes nothing', async () => {
    const res = await request(app()).put('/api/v1/me/profile').send({ professionalDesignation: 'X'.repeat(51) });
    expect(res.status).toBe(400);
    expect(updateCall()).toBeUndefined();
  });

  it('leaves it alone when not sent', async () => {
    await request(app()).put('/api/v1/me/profile').send({ pronouns: 'They/Them' });
    const [sql] = updateCall()!;
    expect(String(sql)).not.toMatch(/professional_designation/);
  });
});

describe('GET /me/profile', () => {
  it('returns the designation', async () => {
    query.mockImplementation(async (sql: string) => {
      if (/FROM organization_users/.test(sql) && /professional_designation/.test(sql)) {
        return { rows: [{ id: 'u1', email: 'ava@example.org', first_name: 'Ava', last_name: 'Lin', professional_designation: 'PhD', pronouns: 'They/Them' }] };
      }
      return { rows: [] };
    });
    const res = await request(app()).get('/api/v1/me/profile');
    expect(res.status).toBe(200);
    expect(res.body.data.profile.professionalDesignation).toBe('PhD');
  });
});
