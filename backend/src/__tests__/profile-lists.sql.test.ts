/**
 * The SQL behind the three Add actions on My Profile > Fun Facts & Interests.
 *
 * The database is a recorder here, and a recorder accepts any text: each of
 * these inserts was refused by Postgres on every call while the unit tests
 * passed. The proof that they run is
 * backend/database/tests/profile-lists.integration.test.sql, which CI runs
 * against Postgres with the seed and every migration applied. This test ties
 * the two together: every INSERT these routes send has to be in that file,
 * word for word.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const query = jest.fn<(sql: string, params?: unknown[]) => Promise<any>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.user = { userId: 'u1', organizationId: 'org-1', role: 'user' }; next(); },
  requireEmployee: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/media-upload.service.js', () => ({ mediaUploadService: {}, MediaType: {}, refreshProfileCompleteness: jest.fn() }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { track: jest.fn() } }));

const { default: meRoutes } = await import('../routes/me.routes.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const INTEGRATION_TEST = join(HERE, '..', '..', 'database', 'tests', 'profile-lists.integration.test.sql');

const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim();
const inserts = () => query.mock.calls.map(([sql]) => flat(String(sql))).filter((s) => s.startsWith('INSERT INTO'));

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/me', meRoutes);
  return a;
}

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [{ id: 'row-1', next_order: 0 }], rowCount: 1 });
});

describe('My Profile lists', () => {
  it('adds a fun fact, an interest and an expertise topic', async () => {
    const fact = await request(app()).post('/api/v1/me/fun-facts').send({ content: ' Keeps bees ' });
    const interest = await request(app()).post('/api/v1/me/interests').send({ interest: ' Cycling ' });
    const topic = await request(app()).post('/api/v1/me/expertise').send({ topic: 'Postgres' });

    expect([fact.status, interest.status, topic.status]).toEqual([201, 201, 201]);
    const params = query.mock.calls.filter(([sql]) => flat(String(sql)).startsWith('INSERT INTO')).map(([, p]) => p);
    expect(params).toEqual([
      ['u1', null, 'Keeps bees', 0],
      ['u1', 'cycling', null],
      ['u1', 'postgres', null],
    ]);
  });

  it('answers 409 when the interest or topic is already there', async () => {
    query.mockImplementation(async (sql: string) =>
      /ON CONFLICT/.test(sql) ? { rows: [], rowCount: 0 } : { rows: [{ id: 'row-1' }], rowCount: 1 });
    expect((await request(app()).post('/api/v1/me/interests').send({ interest: 'cycling' })).status).toBe(409);
    expect((await request(app()).post('/api/v1/me/expertise').send({ topic: 'postgres' })).status).toBe(409);
  });

  it('every INSERT it sends is in the integration test, word for word', async () => {
    await request(app()).post('/api/v1/me/fun-facts').send({ content: 'Keeps bees' });
    await request(app()).post('/api/v1/me/interests').send({ interest: 'cycling' });
    await request(app()).post('/api/v1/me/expertise').send({ topic: 'postgres' });

    const proven = flat(readFileSync(INTEGRATION_TEST, 'utf8'));
    const sent = inserts();
    expect(sent).toHaveLength(3);
    for (const statement of sent) expect(proven).toContain(statement);
  });
});
