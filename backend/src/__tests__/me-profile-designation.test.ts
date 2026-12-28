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
const refreshProfileCompleteness = jest.fn(async (_id: string, _touched?: boolean) => undefined);
jest.unstable_mockModule('../services/media-upload.service.js', () => ({
  mediaUploadService: {},
  MediaType: {},
  refreshProfileCompleteness,
}));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { track: jest.fn() } }));
const updatePerson = jest.fn<(id: string, fields: Record<string, unknown>) => Promise<boolean>>();
class PersonWriteError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}
jest.unstable_mockModule('../lib/person-store.js', () => ({ updatePerson, PersonWriteError }));

const { default: meRoutes } = await import('../routes/me.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/me', meRoutes);
  return a;
}

function updateCall() {
  return updatePerson.mock.calls[0];
}

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [{ id: 'u1' }], rowCount: 1 });
  updatePerson.mockReset().mockResolvedValue(true);
  refreshProfileCompleteness.mockClear();
});

describe('PUT /me/profile professional_designation', () => {
  it('saves the designation, trimmed', async () => {
    const res = await request(app()).put('/api/v1/me/profile').send({ professional_designation: '  PhD ' });
    expect(res.status).toBe(200);
    const [id, fields] = updateCall()!;
    expect(id).toBe('u1');
    expect(fields.professional_designation).toBe('PhD');
    expect(refreshProfileCompleteness).toHaveBeenCalledWith('u1', false);
  });

  it('clears it when emptied', async () => {
    await request(app()).put('/api/v1/me/profile').send({ professional_designation: '' });
    const [, fields] = updateCall()!;
    expect(fields.professional_designation).toBeNull();
  });

  it('refuses more than 50 characters and writes nothing', async () => {
    const res = await request(app()).put('/api/v1/me/profile').send({ professional_designation: 'X'.repeat(51) });
    expect(res.status).toBe(400);
    expect(updateCall()).toBeUndefined();
  });

  it('leaves it alone when not sent', async () => {
    await request(app()).put('/api/v1/me/profile').send({ pronouns: 'They/Them' });
    const [, fields] = updateCall()!;
    expect(fields).not.toHaveProperty('professional_designation');
    expect(fields.pronouns).toBe('They/Them');
  });

  it('answers 400 when the store refuses a looping reports-to', async () => {
    updatePerson.mockRejectedValueOnce(new PersonWriteError('reports_to_loop', 'loop'));
    const res = await request(app()).put('/api/v1/me/profile').send({ pronouns: 'She/Her' });
    expect(res.status).toBe(400);
  });
});

describe('GET /me/profile', () => {
  it('returns the designation', async () => {
    query.mockImplementation(async (sql: string) => {
      if (/FROM person_directory/.test(sql) && /professional_designation/.test(sql)) {
        return { rows: [{ id: 'u1', email: 'ava@example.org', first_name: 'Ava', last_name: 'Lin', professional_designation: 'PhD', pronouns: 'They/Them' }] };
      }
      return { rows: [] };
    });
    const res = await request(app()).get('/api/v1/me/profile');
    expect(res.status).toBe(200);
    expect(res.body.data.profile.professional_designation).toBe('PhD');
  });
});
