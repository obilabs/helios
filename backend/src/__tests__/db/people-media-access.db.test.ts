/**
 * A person's media through the real people router, people service and media
 * service against a real database (CI "Seed Schema Contract" job). Skipped
 * unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * GET /api/v1/people/:id/media/:type answers only for an active person in
 * the session's organization, and a voice or video intro only when that
 * person's visibility setting lets the viewer see it (owner always). Only the
 * session and the file store's link signing are stood in for; the SQL is real.
 *
 * Also: a direct-reports id that is not a UUID is 400, not a database error.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const orgA = randomUUID();
const orgB = randomUUID();
const tag = orgA.slice(0, 8);
const boss = randomUUID();
const owner = randomUUID(); // reports to boss; has all three media
const teammate = randomUUID(); // reports to boss
const viewer = randomUUID(); // reports to no one: not on the owner's team
const outsider = randomUUID(); // organization B, has a voice intro

/** x-as names the person; x-org picks the organization (A unless B). */
const session = (req: any, _res: any, next: any) => {
  req.user = {
    userId: req.headers['x-as'],
    email: `media-${tag}@media.example`,
    organizationId: req.headers['x-org'] === 'B' ? orgB : orgA,
    role: 'member',
    permissions: [],
    isEmployee: true,
  };
  next();
};
jest.unstable_mockModule('../../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session, requireEmployee: (_q: any, _s: any, n: any) => n() }));
// Link signing needs the file store, which this job does not run: echo the key.
jest.unstable_mockModule('../../services/s3.service.js', () => ({
  s3Service: { getPresignedUrl: async (key: string) => `https://files.example.com/${key}`, uploadFile: jest.fn(), deleteFile: jest.fn() },
}));

const { db } = await import('../../database/connection.js');
const { default: peopleRoutes } = await import('../../routes/people.routes.js');
const { default: orgChartRoutes } = await import('../../routes/org-chart.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/people', peopleRoutes);
  a.use('/api/v1/organization', orgChartRoutes);
  return a;
}
const play = (as: string, id: string, type: string, org: 'A' | 'B' = 'A') =>
  request(app()).get(`/api/v1/people/${id}/media/${type}`).set('x-as', as).set('x-org', org);

run('People media: organization and visibility (real database)', () => {
  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Media A ${tag}`], [orgB, `Media B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }
    const person = (id: string, org: string, first: string, reportsTo: string | null = null) =>
      db.query(
        `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email, reports_to_id, start_date)
         VALUES ($1, $2, 'staff', $3, 'Media', $4, $5, '2020-01-01')`,
        [id, org, first, `${first.toLowerCase()}-${id.slice(0, 8)}@media.example`, reportsTo],
      );
    await person(boss, orgA, 'Bea');
    await person(owner, orgA, 'Olu', boss);
    await person(teammate, orgA, 'Tam', boss);
    await person(viewer, orgA, 'Vic');
    await person(outsider, orgB, 'Oz');

    const media = (userId: string, org: string, type: string) =>
      db.query(
        `INSERT INTO user_media (user_id, organization_id, media_type, storage_path, file_name)
         VALUES ($1, $2, $3, $4, $5)`,
        [userId, org, type, `media/${userId}/${type}`, `${type}.webm`],
      );
    for (const type of ['voice_intro', 'video_intro', 'name_pronunciation']) await media(owner, orgA, type);
    await media(outsider, orgB, 'voice_intro');

    // The owner shows the voice intro to the team only and the video to no one.
    for (const [field, visibility] of [['voice_intro', 'team'], ['video_intro', 'none'], ['name_pronunciation', 'none']]) {
      await db.query('INSERT INTO user_field_visibility (user_id, field_name, visibility) VALUES ($1, $2, $3)', [owner, field, visibility]);
    }
  });

  afterAll(async () => {
    for (const org of [orgA, orgB]) {
      await db.query('DELETE FROM user_media WHERE organization_id = $1', [org]);
      await db.query('DELETE FROM user_field_visibility WHERE user_id IN (SELECT id FROM people WHERE organization_id = $1)', [org]);
    }
    // The organizations and people stay, as in the other database tests.
    await db.close();
  });

  it('the owner plays all of their own media, whatever the settings', async () => {
    for (const type of ['voice_intro', 'video_intro', 'name_pronunciation']) {
      const res = await play(owner, owner, type);
      expect(res.status).toBe(200);
      expect(res.body.data.presigned_url).toBe(`https://files.example.com/media/${owner}/${type}`);
    }
  });

  it('team: a teammate and the manager play the voice intro; someone off the team gets 404', async () => {
    expect((await play(teammate, owner, 'voice_intro')).status).toBe(200);
    expect((await play(boss, owner, 'voice_intro')).status).toBe(200);
    const res = await play(viewer, owner, 'voice_intro');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'not_found', message: 'Media not found' } });
  });

  it('none: nobody but the owner plays the video intro', async () => {
    for (const who of [teammate, boss, viewer]) {
      const res = await play(who, owner, 'video_intro');
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('files.example.com');
    }
  });

  it('name pronunciation has no setting the profile applies: every colleague plays it', async () => {
    expect((await play(viewer, owner, 'name_pronunciation')).status).toBe(200);
  });

  it('another organization\'s person is 404 from A, and plays in their own organization', async () => {
    expect((await play(viewer, outsider, 'voice_intro')).status).toBe(404);
    expect((await play(viewer, outsider, 'voice_intro', 'B')).status).toBe(200);
    // And A's owner is not reachable from a B session.
    expect((await play(viewer, owner, 'name_pronunciation', 'B')).status).toBe(404);
  });

  it('an id that is not a UUID is 400 invalid_id, on media and on direct reports', async () => {
    const media = await play(viewer, 'not-an-id', 'voice_intro');
    expect(media.status).toBe(400);
    expect(media.body.error.code).toBe('invalid_id');
    const reports = await request(app()).get('/api/v1/organization/users/not-an-id/direct-reports').set('x-as', viewer);
    expect(reports.status).toBe(400);
    expect(reports.body.error.code).toBe('invalid_id');
  });
});
