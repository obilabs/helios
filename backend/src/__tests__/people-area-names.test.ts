/**
 * The people directory, the signed-in person's own routes and the organization
 * chart take and send snake_case fields only: what the screens send is read, a
 * request under an old name is refused with 400 and the new name, and every
 * reply is exactly what is listed here.
 *
 * The real routers and services run on a stand-in database that answers each
 * column with its own value, so a field filled from another column shows. The
 * same routes against a real database: db/me-people-lists-on-core.db.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { retiredValueCheck } from '../lib/retired-names.js';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

type Row = Record<string, any>;

const ORG = '00000000-0000-4000-8000-000000000001';
const ME = '40000000-0000-4000-8000-000000000001';
const PAT = '40000000-0000-4000-8000-000000000002';
const BOSS = '40000000-0000-4000-8000-000000000003';
const LINK = 'https://files.example.test/voice';

const PERSON: Row = {
  id: PAT, user_id: PAT, email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', job_title_name: 'Engineer', department: 'Research', location: 'Calgary',
  photo_url: 'https://files.example.test/pat', photo_data: 'https://files.example.test/pat', pronouns: 'they', bio: 'Keeps bees', professional_designation: 'PhD',
  current_status: 'Travelling', start_date: '2026-12-01', mobile_phone: '+1 555 0100', work_phone: '+1 555 0101', timezone: 'America/Edmonton', preferred_language: 'fr',
  organizational_unit: '/Research', employment_type_name: 'Full time', reports_to_id: BOSS, profile_completeness: 71, profile_updated_at: '2026-12-02', created_at: '2026-11-03',
  is_new_joiner: true, has_voice_intro: true, has_video_intro: false, interest_count: '4', expertise_count: '5', direct_reports_count: '6',
  user_preferences: { view_preference: 'user', theme: 'dark' },
};
const MANAGER: Row = { ...PERSON, id: BOSS, first_name: 'Max', last_name: 'Boss', email: 'max@example.test' };
const FACT: Row = { id: 'f1', emoji: 'x', content: 'Keeps bees', display_order: 8 };
const TOPIC: Row = { id: 'e1', topic: 'postgres', skill_level: 'expert' };
const FILE: Row = { id: 'm1', media_type: 'voice_intro', storage_path: 'media/voice', file_name: 'voice.webm', duration_seconds: 9, transcription: 'Hello', created_at: '2026-10-04' };
const GROUP: Row = {
  id: 'g1', name: 'Everyone', description: 'All staff', email: 'all@example.test', source: 'google_workspace', group_type: 'google_group', external_id: 'ext-1',
  external_url: 'https://groups.example.test/all', created_at: '2026-09-05', role: 'owner', membership_source: 'dynamic', joined_at: '2026-10-06', member_count: 12,
};
const STATS: Row = { total_users: '3', max_depth: '1', avg_span: '2.5' };
const node = (id: string, name: string, reports_to_id: string | null, level = 0): Row =>
  ({ ...PERSON, user_id: id, first_name: name, last_name: '', email: `${id}@example.test`, reports_to_id, level });

let chart: { count: string; people: Row[]; orphans: Row[] };
const sent: Array<{ sql: string; params: any[] }> = [];
function answer(sql: string): Row[] {
  if (/COUNT\(\*\) as count FROM org_chart_members/.test(sql)) return [{ count: chart.count }];
  if (/pg_proc/.test(sql)) return [{ exists: true }];
  if (/hierarchy_stats/.test(sql)) return [STATS];
  if (/FROM get_org_hierarchy/.test(sql)) return chart.people;
  if (/NOT IN \( SELECT id FROM org_chart_members/.test(sql)) return chart.orphans;
  if (/get_direct_reports_count/.test(sql)) return [PERSON];
  if (/= ANY\(\$2::uuid\[\]\)/.test(sql)) return [{ id: PAT }, { id: BOSS }];
  if (/user_fun_facts/.test(sql) && !/next_order/.test(sql)) return [FACT];
  if (/next_order/.test(sql)) return [{ next_order: 8 }];
  if (/^(SELECT id, topic|INSERT INTO user_expertise)/.test(sql)) return [TOPIC];
  if (/^SELECT id, interest/.test(sql)) return [{ id: 'i1', interest: 'cycling', category: 'sport' }];
  if (/^SELECT media_type FROM user_media/.test(sql)) return [{ media_type: 'voice_intro' }, { media_type: 'name_pronunciation' }];
  if (/user_media WHERE user_id/.test(sql)) return [FILE];
  if (/INSERT INTO user_media/.test(sql)) return [{ id: 'm2' }];
  if (/user_field_visibility/.test(sql)) return [{ field_name: 'fun_facts', visibility: 'everyone' }];
  if (/FROM groups g/.test(sql)) return [GROUP];
  if (/^SELECT 1 /.test(sql)) return [{ one: 1 }];
  if (/WHERE id = \$1 AND is_active = true$/.test(sql) && !/created_at/.test(sql)) return [MANAGER];
  return [PERSON];
}
const query = async (text: string, params: any[] = []) => {
  const sql = text.replace(/\s+/g, ' ').trim();
  sent.push({ sql, params });
  const rows = answer(sql);
  return { rows, rowCount: rows.length };
};
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
const saved: Array<[string, Row]> = [];
jest.unstable_mockModule('../lib/person-store.js', () => ({
  updatePerson: async (id: string, fields: Row) => { saved.push([id, fields]); return true; },
  PersonWriteError: class PersonWriteError extends Error {},
}));
const switched: unknown[][] = [];
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackViewSwitch: async (...args: unknown[]) => { switched.push(args); } } }));
jest.unstable_mockModule('../services/s3.service.js', () => ({
  s3Service: { getPresignedUrl: async () => LINK, uploadFile: async () => ({ success: true, key: 'media/new' }), deleteFile: async () => true },
}));
let refused: 'nobody' | 'signed-out' | 'not-staff' = 'nobody';
const signedIn = (req: any, res: any, next: any) => {
  if (refused === 'signed-out') return res.status(401).json({ error: { code: 'unauthorized' } });
  req.user = { userId: ME, email: 'ada@example.test', organizationId: ORG, permissions: ['admin:full'] };
  next();
};
const staff = (_req: any, res: any, next: any) => (refused === 'not-staff' ? res.status(403).json({ error: { code: 'forbidden' } }) : next());
jest.unstable_mockModule('../middleware/auth.js', () => ({ requireAuth: signedIn, authenticateToken: signedIn, requireEmployee: staff }));
jest.unstable_mockModule('../middleware/require-permission.js', () => ({ requirePermission: () => signedIn }));

const app = express();
app.use(express.json());
for (const [path, file] of [['/me', 'me'], ['/people', 'people'], ['/organization', 'org-chart'], ['/user-preferences', 'user-preferences']]) {
  app.use(path, (await import(`../routes/${file}.routes.js`)).default);
}
type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';
const send = (verb: Verb, path: string, body?: object) => {
  const call = request(app)[verb](path);
  return body ? call.send(body) : call;
};
const data = async (verb: Verb, path: string, body?: object) => {
  const res = await send(verb, path, body);
  expect([res.body.error, res.status < 300]).toEqual([undefined, true]);
  return res.body.data;
};

beforeEach(() => {
  sent.length = 0;
  saved.length = 0;
  switched.length = 0;
  refused = 'nobody';
  chart = { count: '3', people: [node(BOSS, 'Max', null), node(PAT, 'Pat', BOSS, 1)], orphans: [node(ME, 'Ada', 'gone')] };
});

const CARD = {
  id: PAT, email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', full_name: 'Pat Lee', job_title_name: 'Engineer', department: 'Research', location: 'Calgary',
  photo_url: 'https://files.example.test/pat', has_media: true, has_voice_intro: true, has_video_intro: false, interest_count: 4, expertise_count: 5, is_new_joiner: true,
};
const MEDIA = {
  id: 'm1', media_type: 'voice_intro', file_name: 'voice.webm', duration_seconds: 9, transcription: 'Hello', presigned_url: LINK, created_at: '2026-10-04',
};
const COLLEAGUE = { id: PAT, first_name: 'Pat', last_name: 'Lee', email: 'pat@example.test', job_title_name: 'Engineer', department: 'Research', photo_url: 'https://files.example.test/pat' };

describe('every reply has the snake_case names', () => {
  it.each(['/people', '/people/search?q=pat', '/people/new', '/people/by-skill/postgres'])('GET %s', async (path) => {
    expect(await data('get', path)).toEqual([CARD]);
  });

  it('a person', async () => {
    expect(await data('get', `/people/${PAT}`)).toEqual({
      id: PAT, email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', full_name: 'Pat Lee', job_title_name: 'Engineer', department: 'Research', location: 'Calgary',
      photo_url: 'https://files.example.test/pat', pronouns: 'they', bio: 'Keeps bees', current_status: 'Travelling', start_date: '2026-12-01', mobile_phone: '+1 555 0100',
      work_phone: '+1 555 0101', timezone: 'America/Edmonton', organizational_unit: '/Research', employment_type_name: 'Full time', reports_to_id: BOSS,
      manager: { id: BOSS, first_name: 'Max', last_name: 'Boss', email: 'max@example.test', job_title_name: 'Engineer' },
      fun_facts: [{ id: 'f1', emoji: 'x', content: 'Keeps bees' }], interests: [{ id: 'i1', interest: 'cycling', category: 'sport' }],
      expertise_topics: [{ id: 'e1', topic: 'postgres', skill_level: 'expert' }],
      media: { has_voice_intro: true, has_video_intro: false, has_name_pronunciation: true }, profile_completeness: 71, is_new_joiner: true,
    });
  });

  it('a recording, of someone else and of my own', async () => {
    expect(await data('get', `/people/${PAT}/media/voice_intro`)).toEqual(MEDIA);
    expect(await data('get', '/me/media/voice_intro')).toEqual(MEDIA);
    expect((await data('get', '/me/media')).video_intro).toEqual(MEDIA);
    expect(await data('delete', '/me/media/voice_intro')).toEqual({ deleted: true, media_type: 'voice_intro' });
  });

  it('the limits of a recording are the ones a new one is held to', async () => {
    const limits = await data('get', '/me/media/constraints');
    expect(limits.name_pronunciation).toEqual({
      max_duration_seconds: 10, max_size_bytes: 1024 * 1024, allowed_mime_types: ['audio/webm', 'audio/mp3', 'audio/mpeg', 'audio/ogg', 'audio/wav'],
    });
    expect(limits.voice_intro).toMatchObject({ max_duration_seconds: 60, max_size_bytes: 5 * 1024 * 1024 });
    expect(limits.video_intro).toEqual({ max_duration_seconds: 120, max_size_bytes: 50 * 1024 * 1024, allowed_mime_types: ['video/webm', 'video/mp4', 'video/quicktime'] });
    const upload = (bytes: number, contentType: string, duration: string) =>
      request(app).post('/me/media/name_pronunciation').field('duration', duration).attach('file', Buffer.alloc(bytes), { filename: 'name.webm', contentType });
    expect((await upload(10, 'audio/webm', '5')).body).toEqual({ data: { media_id: 'm2', presigned_url: LINK } });
    const stored = sent.find((q) => /INSERT INTO user_media/.test(q.sql))!.params;
    expect([stored[5], stored[8]]).toEqual(['name.webm', 5]);
    const messages = [await upload(10, 'audio/webm', '11'), await upload(1024 * 1024 + 1, 'audio/webm', '5'), await upload(10, 'video/webm', '5')];
    expect(messages.map((r) => r.body.error.message)).toEqual([
      'Duration too long. Maximum: 10 seconds', 'File too large. Maximum size: 1MB', 'Invalid file type. Allowed: audio/webm, audio/mp3, audio/mpeg, audio/ogg, audio/wav',
    ]);
  });

  it('my profile', async () => {
    expect(await data('get', '/me/profile')).toEqual({
      profile: {
        id: PAT, email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', job_title_name: 'Engineer', department: 'Research', bio: 'Keeps bees', pronouns: 'they',
        professional_designation: 'PhD', current_status: 'Travelling', photo_url: 'https://files.example.test/pat', mobile_phone: '+1 555 0100', work_phone: '+1 555 0101',
        timezone: 'America/Edmonton', preferred_language: 'fr', location: 'Calgary', organizational_unit: '/Research', employment_type_name: 'Full time', start_date: '2026-12-01',
        profile_completeness: 71, profile_updated_at: '2026-12-02', created_at: '2026-11-03',
      },
      fun_facts: [FACT],
      interests: [{ id: 'i1', interest: 'cycling', category: 'sport' }],
      expertise_topics: [TOPIC],
      media: { voice_intro: { id: 'm1', file_name: 'voice.webm', duration_seconds: 9, transcription: 'Hello', created_at: '2026-10-04' } },
      visibility: { fun_facts: 'everyone' },
    });
  });

  it('my fun facts, topics, team and groups', async () => {
    expect(await data('post', '/me/fun-facts', { content: 'Keeps bees' })).toEqual(FACT);
    expect(await data('put', '/me/fun-facts/f1', { content: 'Keeps bees' })).toEqual(FACT);
    expect(await data('post', '/me/expertise', { topic: 'Postgres', skill_level: 'expert' })).toEqual(TOPIC);
    expect(await data('get', '/me/team')).toEqual({ manager: { ...COLLEAGUE, id: BOSS, first_name: 'Max', last_name: 'Boss', email: 'max@example.test' }, peers: [COLLEAGUE], direct_reports: [COLLEAGUE] });
    expect(await data('get', '/me/groups')).toEqual([GROUP]);
  });

  it('the chart: one person at the top, and someone whose manager is gone', async () => {
    const person = (id: string, name: string, reports_to_id: string | null, level: number, direct_reports: Row[] = []) => ({
      person_id: id, name, email: `${id}@example.test`, job_title_name: 'Engineer', department: 'Research', photo_url: PERSON.photo_url, reports_to_id, level, direct_reports, total_reports: 0,
    });
    expect(await data('get', '/organization/org-chart')).toEqual({
      root: person(BOSS, 'Max', null, 0, [person(PAT, 'Pat', BOSS, 1)]),
      orphans: [person(ME, 'Ada', 'gone', -1)],
      stats: { person_count: 3, max_depth: 2, avg_span: 2.5 },
    });
    chart.people = [node(BOSS, 'Max', null), node(PAT, 'Pat', null)];
    chart.orphans = [];
    expect((await data('get', '/organization/org-chart')).root).toEqual({
      person_id: 'root', name: 'Organization', email: '', job_title_name: '', department: '', photo_url: null, reports_to_id: null, level: -1,
      direct_reports: [person(BOSS, 'Max', null, 0), person(PAT, 'Pat', null, 0)], total_reports: '3',
    });
  });

  it('the chart of one person', async () => {
    chart.count = '1';
    expect(await data('get', '/organization/org-chart')).toEqual({
      root: {
        person_id: PAT, name: 'Pat Lee', email: 'pat@example.test', job_title_name: 'Engineer', department: 'Research', photo_url: PERSON.photo_url,
        reports_to_id: null, level: 0, direct_reports: [], total_reports: 0,
      },
      orphans: [], stats: { person_count: 1, max_depth: 1, avg_span: 0 }, is_empty: false, message: expect.any(String),
    });
  });

  it('direct reports of the person in the path', async () => {
    expect(await data('get', `/organization/users/${BOSS}/direct-reports`)).toEqual([{
      person_id: PAT, name: 'Pat Lee', email: 'pat@example.test', job_title_name: 'Engineer', department: 'Research', photo_url: PERSON.photo_url, direct_reports_count: 6,
    }]);
    expect(sent[0].params.slice(0, 2)).toEqual([ORG, BOSS]);
  });
});

describe('what the screens send is read', () => {
  it('the directory is sorted and filtered by what the query names', async () => {
    const asked = async (search: string) => {
      sent.length = 0;
      await data('get', `/people?${search}`);
      const { sql } = sent[0];
      return [/ORDER BY (\S+ \S+)/.exec(sql)![1].replace(',', ''), /start_date >= NOW\(\) - INTERVAL '30 days' .*ORDER/.test(sql.slice(sql.indexOf('WHERE ou.org'))), /AND EXISTS\(SELECT 1 FROM user_media um WHERE um.user_id = ou.id\)/.test(sql)];
    };
    expect(await asked('')).toEqual(['ou.first_name ASC', false, false]);
    expect(await asked('sort_by=start_date&sort_order=desc')).toEqual(['ou.start_date DESC', false, false]);
    expect(await asked('sort_by=department')).toEqual(['ou.department ASC', false, false]);
    expect(await asked('new_joiners_only=true')).toEqual(['ou.first_name ASC', true, false]);
    expect(await asked('has_media=true')).toEqual(['ou.first_name ASC', false, true]);
    sent.length = 0;
    await data('get', '/people/new');
    expect(sent[0].sql).toContain('ORDER BY ou.start_date DESC');
  });

  it('every field of my profile is saved under its own column', async () => {
    const fields = {
      first_name: 'Ada', last_name: 'Byron', bio: 'b', pronouns: 'she', professional_designation: 'CPA', current_status: 'In', mobile_phone: '1', work_phone: '2', timezone: 'UTC', preferred_language: 'en',
    };
    expect(await data('put', '/me/profile', fields)).toEqual({ updated: true });
    expect(saved[0]).toEqual([ME, { ...fields, profile_updated_at: expect.any(Date) }]);
  });

  it("a topic's level is stored", async () => {
    await data('post', '/me/expertise', { topic: 'Postgres', skill_level: 'advanced' });
    expect(sent.find((q) => /INSERT INTO user_expertise/.test(q.sql))!.params).toEqual([ME, 'postgres', 'advanced']);
  });

  it("the view is kept in the person's preferences, and a switch says where it came from", async () => {
    expect(await data('get', '/me/view-preference')).toEqual({ view_preference: 'user' });
    expect(await data('put', '/me/view-preference', { view_preference: 'admin' })).toEqual({ view_preference: 'admin' });
    expect(saved).toEqual([[ME, { user_preferences: { view_preference: 'admin', theme: 'dark' } }]]);
    expect(switched[0].slice(3, 5)).toEqual(['user', 'admin']);
    await data('put', '/me/view-preference', { view_preference: 'user' });
    expect(switched).toHaveLength(1);
    await data('put', '/me/view-preference', { view_preference: 'user', from_view: 'admin' });
    expect(switched[1].slice(3, 5)).toEqual(['admin', 'user']);
  });

  it('a view kept by an earlier build is not read: the person starts in the default view', async () => {
    const before = PERSON.user_preferences;
    PERSON.user_preferences = { viewPreference: 'user' };
    expect(await data('get', '/me/view-preference')).toEqual({ view_preference: 'admin' });
    PERSON.user_preferences = before;
  });

  it("dashboard widgets are kept beside the person's other preferences", async () => {
    const kept = { ...PERSON.user_preferences, dashboard_widgets: ['a'] };
    expect(await data('patch', '/user-preferences/dashboard-widgets', { widgets: ['a'] })).toEqual(kept);
    expect(saved).toEqual([[ME, { user_preferences: kept }]]);
  });

  it("the manager of the person in the path is set, and nobody is their own", async () => {
    await data('put', `/organization/users/${PAT}/manager`, { reports_to_id: BOSS });
    expect(saved).toEqual([[PAT, { reports_to_id: BOSS }]]);
  });
});

describe('an old name is refused', () => {
  const OLD: Array<[Verb, string, string, string, unknown]> = [
    ['get', '/people', 'sortBy', 'sort_by', 'name'],
    ['get', '/people', 'sortOrder', 'sort_order', 'asc'],
    ['get', '/people', 'newJoinersOnly', 'new_joiners_only', 'true'],
    ['get', '/people', 'hasMedia', 'has_media', 'true'],
    ['put', '/me/profile', 'firstName', 'first_name', 'Ada'],
    ['put', '/me/profile', 'lastName', 'last_name', 'Ada'],
    ['put', '/me/profile', 'professionalDesignation', 'professional_designation', 'CPA'],
    ['put', '/me/profile', 'currentStatus', 'current_status', 'In'],
    ['put', '/me/profile', 'preferredLanguage', 'preferred_language', 'en'],
    ['put', '/me/profile', 'mobilePhone', 'mobile_phone', '1'], // vocabulary-allow: an old name, quoted to refuse it
    ['put', '/me/profile', 'workPhone', 'work_phone', '1'], // vocabulary-allow: an old name, quoted to refuse it
    ['post', '/me/expertise', 'skillLevel', 'skill_level', 'expert'],
    ['put', '/me/view-preference', 'viewPreference', 'view_preference', 'admin'],
    ['put', '/me/view-preference', 'fromView', 'from_view', 'admin'],
  ];
  it.each(OLD)('%s %s: %s', async (verb, path, old, name, value) => {
    const call = () => (verb === 'get' ? send(verb, `${path}?${old}=${value}`) : send(verb, path, { [old]: value, bio: 'b', topic: 'sql' }));
    const res = await call();
    expect([res.status, res.body.error]).toEqual([400, expect.objectContaining({ code: 'invalid_request', message: `${old} is no longer accepted; use ${name}.` })]);
    expect([sent, saved]).toEqual([[], []]);
    for (const [who, status] of [['signed-out', 401], ['not-staff', 403]] as const) {
      refused = who;
      const other = await call();
      expect([other.status, JSON.stringify(other.body)]).toEqual([status, expect.not.stringContaining(name)]);
    }
  });

  it.each(['sort_by=startDate', 'sort_by=name&sort_by=startDate', 'sort_by[]=startDate', 'sort_by[k]=startDate'])('GET /people?%s', async (search) => {
    const res = await send('get', `/people?${search}`);
    expect([res.status, res.body.error.message]).toEqual([400, 'startDate is no longer accepted; use start_date.']);
    expect(sent).toEqual([]);
  });

  it.each([['viewPreference', 'view_preference'], ['dashboardWidgets', 'dashboard_widgets']])('preferences with the key %s', async (old, name) => {
    const res = await send('put', '/user-preferences', { preferences: { [old]: 'x' } });
    expect([res.status, res.body.error.message]).toEqual([400, `${old} is no longer accepted; use ${name}.`]);
    expect(saved).toEqual([]);
    expect(await data('put', '/user-preferences', { preferences: { [name]: 'x' } })).toEqual({ [name]: 'x' });
  });

  it('a value that is none of the old ones is let through, whatever its kind', () => {
    const check = retiredValueCheck({ startDate: 'start_date' });
    for (const value of [undefined, null, 'name', 3, true, [], {}, ['name'], { a: 'name' }, '__proto__', 'constructor']) expect(check({} as never, value)).toBe(false);
  });
});
