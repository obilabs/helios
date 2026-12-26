/**
 * GET /api/v1/people/:id/media/:type answers only for an active person in
 * the caller's organization, and only when that person's visibility setting
 * for the media lets the caller see it (the rule the profile applies to
 * has_voice_intro / has_video_intro). Otherwise 404, the same as no media, and
 * no playback link is made.
 *
 * The real people router and people service run; the database is a stand-in
 * that answers by SQL, and the media service is a stub, so these tests show
 * the decision and that getMedia is never reached when it says no.
 *
 * Also here: PUT /me/fun-facts/reorder no longer exists (it was shadowed by
 * PUT /me/fun-facts/:id and could never be reached).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const fn = () => jest.fn<(...a: any[]) => any>();

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const viewer = randomUUID();
const owner = randomUUID();
const outsider = randomUUID();
const boss = randomUUID();

/** Who is in which organization, who reports to whom, and the owner's settings. */
let members: Record<string, { org: string; reportsTo: string | null }>;
let settings: Record<string, string>;

const query = fn();
function answer(sql: string, params: any[]): { rows: any[] } {
  if (sql.includes('FROM person_directory WHERE id = $1 AND organization_id = $2 AND is_active = true')) {
    const m = members[params[0]];
    return { rows: m && m.org === params[1] ? [{ '?column?': 1 }] : [] };
  }
  if (sql.includes('FROM user_field_visibility WHERE user_id = $1 AND field_name = $2')) {
    const v = params[0] === owner ? settings[params[1]] : undefined;
    return { rows: v ? [{ visibility: v }] : [] };
  }
  // getRelationship: is the viewer the target's manager?
  if (sql.includes('WHERE id = $1 AND reports_to_id = $2')) {
    return { rows: members[params[0]]?.reportsTo === params[1] ? [{ '?column?': 1 }] : [] };
  }
  // getRelationship: do they share a manager?
  if (sql.includes('JOIN person_directory ou2 ON ou1.reports_to_id = ou2.reports_to_id')) {
    const a = members[params[0]]?.reportsTo;
    const b = members[params[1]]?.reportsTo;
    return { rows: a && a === b ? [{ '?column?': 1 }] : [] };
  }
  return { rows: [] };
}

const getMedia = fn();
const LINK = `https://files.example.com/${randomUUID()}`;

let session: { userId: string; organizationId: string };
const signIn = (req: any, _res: any, next: any) => {
  req.user = { ...session, email: 'viewer@example.com', role: 'member', permissions: [], isEmployee: true };
  next();
};

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: signIn, requireAuth: signIn, requireEmployee: (_q: any, _s: any, n: any) => n() }));
jest.unstable_mockModule('../services/media-upload.service.js', () => ({
  mediaUploadService: { getMedia, getAllMedia: fn(), uploadMedia: fn(), deleteMedia: fn(), getMediaConstraints: fn() },
  refreshProfileCompleteness: fn(),
  MediaType: {},
}));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackViewSwitch: fn() } }));

const { default: peopleRoutes } = await import('../routes/people.routes.js');
const { default: meRoutes } = await import('../routes/me.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/people', peopleRoutes);
  a.use('/api/v1/me', meRoutes);
  return a;
}
const play = (id: string, type = 'voice_intro') => request(app()).get(`/api/v1/people/${id}/media/${type}`);

beforeEach(() => {
  members = {
    [viewer]: { org: ORG, reportsTo: null },
    [owner]: { org: ORG, reportsTo: null },
    [boss]: { org: ORG, reportsTo: null },
    [outsider]: { org: OTHER_ORG, reportsTo: null },
  };
  settings = {};
  session = { userId: viewer, organizationId: ORG };
  query.mockReset();
  query.mockImplementation(async (sql: string, params: any[] = []) => answer(sql, params));
  getMedia.mockReset();
  getMedia.mockImplementation(async (userId: string, mediaType: string) => ({ id: 'm1', media_type: mediaType, file_name: 'v.webm', presigned_url: LINK, userId }));
});

describe('GET /people/:id/media/:type: organization', () => {
  it('plays an active colleague\'s media with no setting (everyone)', async () => {
    const res = await play(owner);
    expect(res.status).toBe(200);
    expect(res.body.data.presigned_url).toBe(LINK);
    expect(getMedia).toHaveBeenCalledWith(owner, 'voice_intro');
  });

  it('404s for a person in another organization, and makes no link', async () => {
    const res = await play(outsider);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect(getMedia).not.toHaveBeenCalled();
  });

  it('404s for a person who does not exist', async () => {
    const res = await play(randomUUID(), 'name_pronunciation');
    expect(res.status).toBe(404);
    expect(getMedia).not.toHaveBeenCalled();
  });

  it('checks the organization of the session, not one the caller names', async () => {
    session = { userId: viewer, organizationId: OTHER_ORG };
    expect((await play(owner)).status).toBe(404);
    expect((await play(outsider)).status).toBe(200);
  });

  it('400s invalid_id for an id that is not a UUID, before any query', async () => {
    const res = await play('not-an-id');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: 'invalid_id', message: 'Invalid person ID' } });
    expect(query).not.toHaveBeenCalled();
    expect(getMedia).not.toHaveBeenCalled();
  });
});

describe('GET /people/:id/media/:type: the person\'s visibility setting', () => {
  it.each(['voice_intro', 'video_intro'])('%s set to none: 404 for a colleague, and no link', async (type) => {
    settings[type] = 'none';
    const res = await play(owner, type);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
    expect(getMedia).not.toHaveBeenCalled();
  });

  it('none: the owner still plays their own', async () => {
    settings.voice_intro = 'none';
    session = { userId: owner, organizationId: ORG };
    expect((await play(owner)).status).toBe(200);
  });

  it('team: a teammate plays it, someone outside the team does not', async () => {
    settings.voice_intro = 'team';
    expect((await play(owner)).status).toBe(404);
    members[owner].reportsTo = boss;
    members[viewer].reportsTo = boss;
    expect((await play(owner)).status).toBe(200);
  });

  it('manager: only their manager plays it', async () => {
    settings.video_intro = 'manager';
    members[owner].reportsTo = boss;
    members[viewer].reportsTo = boss; // a teammate is not enough
    expect((await play(owner, 'video_intro')).status).toBe(404);
    session = { userId: boss, organizationId: ORG };
    expect((await play(owner, 'video_intro')).status).toBe(200);
  });

  it('a setting on one media does not hide the other', async () => {
    settings.voice_intro = 'none';
    expect((await play(owner, 'video_intro')).status).toBe(200);
  });

  it('name pronunciation has no setting: any colleague plays it', async () => {
    settings.name_pronunciation = 'none';
    expect((await play(owner, 'name_pronunciation')).status).toBe(200);
  });
});

describe('PUT /me/fun-facts/reorder', () => {
  it('is no longer a route of its own', () => {
    const paths = (meRoutes as any).stack
      .filter((layer: any) => layer.route)
      .map((layer: any) => `${Object.keys(layer.route.methods).join(',')} ${layer.route.path}`);
    expect(paths).toContain('put /fun-facts/:id');
    expect(paths).not.toContain('put /fun-facts/reorder');
  });
});
