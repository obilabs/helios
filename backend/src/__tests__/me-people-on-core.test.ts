/**
 * My Profile (/me), the People directory (/people) and the org chart
 * (/organization/org-chart, a person's manager, their direct reports) answer
 * core's reply shapes (7c-3b): `{ data }`, `{ data, next_cursor }` and
 * `{ error: { code, message, details? } }`, with the statuses they had.
 *
 * The database, the people and media services and the person store are
 * mocked; the routers, `requirePermission` and the reply helpers are real.
 * The session check is stood in for (self-service-real-gate.test.ts and
 * me-people-real-gate.test.ts run the real one). The status table pins every
 * status the old bodies had, so it passes before and after the move; the body
 * assertions are the move.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();

const query = fn();
const updatePerson = fn();
const refreshProfileCompleteness = fn();
const trackViewSwitch = fn();
const media = { getMedia: fn(), getAllMedia: fn(), uploadMedia: fn(), deleteMedia: fn(), getMediaConstraints: fn() };
const people = { listPeople: fn(), searchPeople: fn(), getNewJoiners: fn(), getFilterOptions: fn(), getPersonProfile: fn(), findByExpertise: fn(), canViewPersonMedia: fn() };

class PersonWriteError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

const SESSIONS: Record<string, any> = {
  admin: { userId: 'u-admin', email: 'admin@example.com', organizationId: 'org-1', permissions: ['admin:full'], isEmployee: true },
  member: { userId: 'u-member', email: 'member@example.com', organizationId: 'org-1', permissions: [], isEmployee: true },
  contact: { userId: 'u-contact', email: 'contact@example.com', organizationId: 'org-1', permissions: [], isEmployee: false },
  noorg: { userId: 'u-noorg', email: 'noorg@example.com', organizationId: undefined, permissions: ['admin:full'], isEmployee: true },
  noid: { userId: undefined, email: 'ghost@example.com', organizationId: 'org-1', permissions: [], isEmployee: true },
};

/** The session check: x-as names the session; none is 401, as the real one answers. */
const authenticate = (req: any, res: any, next: any) => {
  const who = req.headers['x-as'];
  if (!who) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  req.user = { ...SESSIONS[who as string], role: 'user' };
  next();
};
/** requireEmployee as middleware/auth.ts answers it (403 `forbidden` for a contact). */
const requireEmployee = (req: any, res: any, next: any) => {
  if (!req.user) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  if (!req.user.isEmployee) return res.status(403).json({ error: { code: 'forbidden', message: 'Employee access required.' } });
  next();
};

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: authenticate, requireAuth: authenticate, requireEmployee }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../lib/person-store.js', () => ({ updatePerson, PersonWriteError }));
jest.unstable_mockModule('../services/media-upload.service.js', () => ({ mediaUploadService: media, refreshProfileCompleteness, MediaType: {} }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackViewSwitch } }));
jest.unstable_mockModule('../services/people.service.js', () => ({ peopleService: people }));

const { default: meRoutes } = await import('../routes/me.routes.js');
const { default: peopleRoutes } = await import('../routes/people.routes.js');
const { default: orgChartRoutes } = await import('../routes/org-chart.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', orgChartRoutes);
  a.use('/api/v1/me', meRoutes);
  a.use('/api/v1/people', peopleRoutes);
  return a;
}

const DB_TEXT = 'relation "user_fun_facts" does not exist';
const STORE_TEXT = 'AccessDenied: bucket helios-uploads at 10.0.0.9';
const PERSON_ID = '11111111-1111-4111-8111-111111111111';
const MANAGER_ID = '22222222-2222-4222-8222-222222222222';

const PROFILE_ROW: Record<string, any> = {
  id: 'u-member', email: 'member@example.com', first_name: 'Mem', last_name: 'Ber', job_title_name: 'Engineer', department: 'Eng',
  bio: null, pronouns: null, professional_designation: 'PhD', current_status: null, photo_url: null, mobile_phone: null,
  work_phone: null, timezone: null, preferred_language: null, location: null, organizational_unit: null, employment_type_name: null,
  start_date: null, profile_completeness: 40, profile_updated_at: null, created_at: '2026-01-01T00:00:00.000Z',
};
const GROUP_ROW: Record<string, any> = {
  id: 'g1', name: 'Engineering', description: null, email: 'eng@example.com', source: 'helios', group_type: 'helios', external_id: null,
  external_url: null, created_at: '2026-01-01', role: 'member', membership_source: 'assigned', joined_at: '2026-01-02', member_count: 3,
};
const CARD: Record<string, any> = { id: PERSON_ID, email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', full_name: 'Pat Lee', has_media: false, has_voice_intro: false, has_video_intro: false, interest_count: 0, expertise_count: 0, is_new_joiner: false };
const REPORT_ROW: Record<string, any> = { user_id: PERSON_ID, email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', job_title_name: 'Engineer', department: 'Eng', photo_data: null, direct_reports_count: '0' };
const MEDIA: Record<string, any> = { id: 'm1', media_type: 'voice_intro', file_name: 'v.webm', duration_seconds: 5, transcription: null, presigned_url: 'https://files.example.com/v', created_at: '2026-01-01' };

/** The default answer of each query, by SQL substring. */
function answer(sql: string): { rows: any[]; rowCount?: number } {
  if (sql.includes('profile_completeness, profile_updated_at')) return { rows: [PROFILE_ROW] };
  if (sql.includes('next_order')) return { rows: [{ next_order: 0 }] };
  if (sql.includes('user_fun_facts') && /INSERT|UPDATE/.test(sql)) return { rows: [{ id: 'f1', emoji: null, content: 'Keeps bees', display_order: 0 }], rowCount: 1 };
  if (sql.includes('INSERT INTO user_interests')) return { rows: [{ id: 'i1', interest: 'cycling', category: null }], rowCount: 1 };
  if (sql.includes('INSERT INTO user_expertise_topics')) return { rows: [{ id: 'e1', topic: 'postgres', skill_level: null }], rowCount: 1 };
  if (sql.startsWith('DELETE')) return { rows: [{ id: 'x1' }], rowCount: 1 };
  if (sql.includes('FROM user_field_visibility')) return { rows: [{ field_name: 'bio', visibility: 'team' }] };
  if (sql.includes('SELECT reports_to_id FROM person_directory WHERE id = $1')) return { rows: [{ reports_to_id: MANAGER_ID }] };
  if (sql.includes('SELECT user_preferences')) return { rows: [{ user_preferences: { view_preference: 'user' } }] };
  if (sql.includes('FROM groups g')) return { rows: [GROUP_ROW] };
  if (/department, photo_url\s*\n\s*FROM person_directory/.test(sql)) {
    return { rows: [{ id: MANAGER_ID, first_name: 'Max', last_name: 'Boss', email: 'max@example.com', job_title_name: 'Lead', department: 'Eng', photo_url: null }] };
  }
  if (sql.includes('COUNT(*) as count FROM org_chart_members')) return { rows: [{ count: '0' }] };
  if (sql.includes('id = ANY($2::uuid[])')) return { rows: [{ id: PERSON_ID }, { id: MANAGER_ID }] };
  if (sql.includes('FROM person_directory') && sql.includes('organization_id = $2')) {
    return { rows: [{ id: PERSON_ID, email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', reports_to_id: MANAGER_ID }] };
  }
  if (sql.includes('get_direct_reports_count')) return { rows: [REPORT_ROW] };
  return { rows: [] };
}

beforeEach(() => {
  for (const f of [query, updatePerson, refreshProfileCompleteness, trackViewSwitch, ...Object.values(media), ...Object.values(people)]) f.mockReset();
  query.mockImplementation(async (sql: string) => answer(sql));
  updatePerson.mockResolvedValue(true);
  refreshProfileCompleteness.mockResolvedValue(undefined);
  trackViewSwitch.mockResolvedValue(undefined);
  media.getMedia.mockResolvedValue(MEDIA);
  media.getAllMedia.mockResolvedValue({ voice_intro: MEDIA, video_intro: null, name_pronunciation: null });
  media.uploadMedia.mockResolvedValue({ success: true, mediaId: 'm1', presignedUrl: 'https://files.example.com/v' });
  media.deleteMedia.mockResolvedValue(true);
  media.getMediaConstraints.mockReturnValue({ voice_intro: { max_duration_seconds: 30 } });
  people.listPeople.mockResolvedValue({ people: [CARD], total: 1 });
  people.searchPeople.mockResolvedValue([CARD]);
  people.getNewJoiners.mockResolvedValue([CARD]);
  people.getFilterOptions.mockResolvedValue({ departments: ['Eng'], locations: [] });
  people.getPersonProfile.mockResolvedValue({ ...CARD, fun_facts: [], interests: [], expertise_topics: [] });
  people.findByExpertise.mockResolvedValue([CARD]);
  people.canViewPersonMedia.mockResolvedValue(true);
});

const send = (verb: string, path: string, as?: string, body?: object, file?: boolean) => {
  let r = (request(app()) as any)[verb](path);
  if (as) r = r.set('x-as', as);
  if (file) r = r.attach('file', Buffer.from('RIFF0000'), { filename: 'v.webm', contentType: 'audio/webm' });
  else if (body) r = r.send(body);
  return r as request.Test;
};

interface Case { name: string; status: number; code?: string; call: () => request.Test }

const M = '/api/v1/me';
const PE = '/api/v1/people';
const O = '/api/v1/organization';

/** [verb, path, who may use it ('employee', 'signed-in' or a permission), body, file]. */
const ROUTES: Array<[string, string, string, object?, boolean?]> = [
  ['get', `${M}/profile`, 'employee'],
  ['put', `${M}/profile`, 'employee', { first_name: 'Mem' }],
  ['post', `${M}/fun-facts`, 'employee', { content: 'Keeps bees' }],
  ['put', `${M}/fun-facts/f1`, 'employee', { content: 'Keeps wasps' }],
  ['delete', `${M}/fun-facts/f1`, 'employee'],
  ['post', `${M}/interests`, 'employee', { interest: 'Cycling' }],
  ['delete', `${M}/interests/i1`, 'employee'],
  ['post', `${M}/expertise`, 'employee', { topic: 'Postgres' }],
  ['delete', `${M}/expertise/e1`, 'employee'],
  ['get', `${M}/privacy`, 'employee'],
  ['put', `${M}/privacy`, 'employee', { settings: { bio: 'team' } }],
  ['get', `${M}/team`, 'employee'],
  ['get', `${M}/media/constraints`, 'employee'],
  ['get', `${M}/media`, 'employee'],
  ['get', `${M}/media/voice_intro`, 'employee'],
  ['post', `${M}/media/voice_intro`, 'employee', undefined, true],
  ['delete', `${M}/media/voice_intro`, 'employee'],
  ['get', `${M}/view-preference`, 'employee'],
  ['put', `${M}/view-preference`, 'employee', { view_preference: 'admin' }],
  ['get', `${M}/groups`, 'employee'],
  ['get', PE, 'employee'],
  ['get', `${PE}/search?q=pat`, 'employee'],
  ['get', `${PE}/new`, 'employee'],
  ['get', `${PE}/filters`, 'employee'],
  ['get', `${PE}/by-skill/postgres`, 'employee'],
  ['get', `${PE}/${PERSON_ID}`, 'employee'],
  ['get', `${PE}/${PERSON_ID}/media/voice_intro`, 'employee'],
  ['get', `${O}/org-chart`, 'signed-in'],
  ['put', `${O}/users/${PERSON_ID}/manager`, 'people:write', { reports_to_id: MANAGER_ID }],
  ['get', `${O}/users/${PERSON_ID}/direct-reports`, 'signed-in'],
];

/** Who is refused, and with which status, on every moved route. */
const REFUSALS: Case[] = ROUTES.flatMap(([verb, path, who, body, file]) => {
  const out: Case[] = [{ name: `${verb} ${path}: no session`, status: 401, call: () => send(verb, path, undefined, body, file) }];
  if (who === 'employee') {
    out.push({ name: `${verb} ${path}: member`, status: verb === 'post' ? 201 : 200, call: () => send(verb, path, 'member', body, file) });
    out.push({ name: `${verb} ${path}: contact`, status: 403, code: 'forbidden', call: () => send(verb, path, 'contact', body, file) });
  } else if (who === 'signed-in') {
    out.push({ name: `${verb} ${path}: contact`, status: 200, call: () => send(verb, path, 'contact', body, file) });
  } else {
    out.push({ name: `${verb} ${path}: member`, status: 403, code: 'forbidden', call: () => send(verb, path, 'member', body, file) });
    out.push({ name: `${verb} ${path}: admin`, status: 200, call: () => send(verb, path, 'admin', body, file) });
  }
  return out;
});

const loop = () => { throw new PersonWriteError('reports_to_loop', 'loop'); };

/** The statuses each route answered on main, for the same calls. */
const OUTCOMES: Case[] = [
  // Profile
  { name: 'profile, no person id', status: 401, code: 'unauthorized', call: () => send('get', `${M}/profile`, 'noid') },
  { name: 'profile, person gone', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('get', `${M}/profile`, 'member'); } },
  { name: 'profile fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${M}/profile`, 'member'); } },
  { name: 'save profile, no organization', status: 401, code: 'unauthorized', call: () => send('put', `${M}/profile`, 'noorg', { first_name: 'X' }) },
  { name: 'save profile, nothing to save', status: 400, code: 'no_fields', call: () => send('put', `${M}/profile`, 'member', { role: 'owner' }) },
  { name: 'save profile, designation too long', status: 400, code: 'validation_failed', call: () => send('put', `${M}/profile`, 'member', { professional_designation: 'x'.repeat(51) }) },
  { name: 'save profile, store refuses a loop', status: 400, code: 'reports_to_loop', call: () => { updatePerson.mockImplementation(loop); return send('put', `${M}/profile`, 'member', { first_name: 'X' }); } },
  { name: 'save profile fails', status: 500, code: 'internal_error', call: () => { updatePerson.mockRejectedValue(new Error(DB_TEXT)); return send('put', `${M}/profile`, 'member', { first_name: 'X' }); } },
  // Fun facts, interests, topics
  { name: 'fun fact, no content', status: 400, code: 'fields_required', call: () => send('post', `${M}/fun-facts`, 'member', { content: '  ' }) },
  { name: 'fun fact fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('post', `${M}/fun-facts`, 'member', { content: 'x' }); } },
  { name: 'edit fun fact, not mine', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('put', `${M}/fun-facts/f9`, 'member', { content: 'x' }); } },
  { name: 'edit fun fact fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('put', `${M}/fun-facts/f1`, 'member', { content: 'x' }); } },
  { name: 'delete fun fact, not mine', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('delete', `${M}/fun-facts/f9`, 'member'); } },
  { name: 'interest, none given', status: 400, code: 'fields_required', call: () => send('post', `${M}/interests`, 'member', {}) },
  { name: 'interest, already there', status: 409, code: 'already_exists', call: () => { query.mockResolvedValueOnce({ rows: [], rowCount: 0 }); return send('post', `${M}/interests`, 'member', { interest: 'cycling' }); } },
  { name: 'delete interest, not mine', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('delete', `${M}/interests/i9`, 'member'); } },
  { name: 'topic, none given', status: 400, code: 'fields_required', call: () => send('post', `${M}/expertise`, 'member', { topic: '' }) },
  { name: 'topic, already there', status: 409, code: 'already_exists', call: () => { query.mockResolvedValueOnce({ rows: [], rowCount: 0 }); return send('post', `${M}/expertise`, 'member', { topic: 'postgres' }); } },
  { name: 'delete topic, not mine', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('delete', `${M}/expertise/e9`, 'member'); } },
  { name: 'delete topic fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('delete', `${M}/expertise/e1`, 'member'); } },
  // Privacy
  { name: 'privacy fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${M}/privacy`, 'member'); } },
  { name: 'save privacy, not an object', status: 400, code: 'invalid_settings', call: () => send('put', `${M}/privacy`, 'member', { settings: 'team' }) },
  // Team
  { name: 'team, no organization', status: 401, code: 'unauthorized', call: () => send('get', `${M}/team`, 'noorg') },
  { name: 'team fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${M}/team`, 'member'); } },
  // Media
  { name: 'media fails', status: 500, code: 'internal_error', call: () => { media.getAllMedia.mockRejectedValue(new Error(DB_TEXT)); return send('get', `${M}/media`, 'member'); } },
  { name: 'media, unknown type', status: 400, code: 'invalid_media_type', call: () => send('get', `${M}/media/selfie`, 'member') },
  { name: 'media, none', status: 404, code: 'not_found', call: () => { media.getMedia.mockResolvedValue(null); return send('get', `${M}/media/voice_intro`, 'member'); } },
  { name: 'upload, unknown type', status: 400, code: 'invalid_media_type', call: () => send('post', `${M}/media/selfie`, 'member', undefined, true) },
  { name: 'upload, no file', status: 400, code: 'file_required', call: () => send('post', `${M}/media/voice_intro`, 'member', {}) },
  { name: 'upload, file refused', status: 400, code: 'invalid_media', call: () => { media.uploadMedia.mockResolvedValue({ success: false, invalid: true, error: 'File too large. Maximum size: 5MB' }); return send('post', `${M}/media/voice_intro`, 'member', undefined, true); } },
  { name: 'upload, storage failed', status: 400, code: 'upload_failed', call: () => { media.uploadMedia.mockResolvedValue({ success: false, error: STORE_TEXT }); return send('post', `${M}/media/voice_intro`, 'member', undefined, true); } },
  { name: 'upload, no organization', status: 401, code: 'unauthorized', call: () => send('post', `${M}/media/voice_intro`, 'noorg', undefined, true) },
  { name: 'upload throws', status: 500, code: 'internal_error', call: () => { media.uploadMedia.mockRejectedValue(new Error(DB_TEXT)); return send('post', `${M}/media/voice_intro`, 'member', undefined, true); } },
  { name: 'delete media, unknown type', status: 400, code: 'invalid_media_type', call: () => send('delete', `${M}/media/selfie`, 'member') },
  { name: 'delete media fails', status: 500, code: 'internal_error', call: () => { media.deleteMedia.mockResolvedValue(false); return send('delete', `${M}/media/voice_intro`, 'member'); } },
  // View preference
  { name: 'view preference, person gone', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [] }); return send('get', `${M}/view-preference`, 'member'); } },
  { name: 'set view preference, unknown view', status: 400, code: 'invalid_view_preference', call: () => send('put', `${M}/view-preference`, 'member', { view_preference: 'owner' }) },
  { name: 'set view preference, no organization', status: 401, code: 'unauthorized', call: () => send('put', `${M}/view-preference`, 'noorg', { view_preference: 'user' }) },
  { name: 'set view preference fails', status: 500, code: 'internal_error', call: () => { updatePerson.mockRejectedValue(new Error(DB_TEXT)); return send('put', `${M}/view-preference`, 'member', { view_preference: 'admin' }); } },
  // Groups
  { name: 'my groups, no organization', status: 401, code: 'unauthorized', call: () => send('get', `${M}/groups`, 'noorg') },
  { name: 'my groups fail', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${M}/groups`, 'member'); } },
  // People directory
  { name: 'directory, no organization', status: 401, code: 'unauthorized', call: () => send('get', PE, 'noorg') },
  { name: 'directory fails', status: 500, code: 'internal_error', call: () => { people.listPeople.mockRejectedValue(new Error(DB_TEXT)); return send('get', PE, 'member'); } },
  { name: 'search, too short', status: 400, code: 'query_too_short', call: () => send('get', `${PE}/search?q=p`, 'member') },
  { name: 'search fails', status: 500, code: 'internal_error', call: () => { people.searchPeople.mockRejectedValue(new Error(DB_TEXT)); return send('get', `${PE}/search?q=pat`, 'member'); } },
  { name: 'new joiners fail', status: 500, code: 'internal_error', call: () => { people.getNewJoiners.mockRejectedValue(new Error(DB_TEXT)); return send('get', `${PE}/new`, 'member'); } },
  { name: 'filters fail', status: 500, code: 'internal_error', call: () => { people.getFilterOptions.mockRejectedValue(new Error(DB_TEXT)); return send('get', `${PE}/filters`, 'member'); } },
  { name: 'by skill, too short', status: 400, code: 'topic_too_short', call: () => send('get', `${PE}/by-skill/p`, 'member') },
  { name: 'person, not an id', status: 400, code: 'invalid_id', call: () => send('get', `${PE}/not-an-id`, 'member') },
  { name: 'person, not found', status: 404, code: 'not_found', call: () => { people.getPersonProfile.mockResolvedValue(null); return send('get', `${PE}/${PERSON_ID}`, 'member'); } },
  { name: 'person, no person id', status: 401, code: 'unauthorized', call: () => send('get', `${PE}/${PERSON_ID}`, 'noid') },
  { name: 'person fails', status: 500, code: 'internal_error', call: () => { people.getPersonProfile.mockRejectedValue(new Error(DB_TEXT)); return send('get', `${PE}/${PERSON_ID}`, 'member'); } },
  { name: 'person media, unknown type', status: 400, code: 'invalid_media_type', call: () => send('get', `${PE}/${PERSON_ID}/media/selfie`, 'member') },
  { name: 'person media, none', status: 404, code: 'not_found', call: () => { media.getMedia.mockResolvedValue(null); return send('get', `${PE}/${PERSON_ID}/media/voice_intro`, 'member'); } },
  // Org chart
  { name: 'org chart, one person', status: 200, call: () => {
    query.mockImplementation(async (sql: string) => sql.includes('COUNT(*) as count') ? { rows: [{ count: '1' }] }
      : sql.includes('LIMIT 1') ? { rows: [{ id: PERSON_ID, email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', job_title_name: null, department: null, photo_data: null }] }
      : answer(sql));
    return send('get', `${O}/org-chart`, 'member');
  } },
  { name: 'org chart, a tree', status: 200, call: () => { treeAnswers(); return send('get', `${O}/org-chart`, 'member'); } },
  { name: 'org chart, no organization', status: 400, code: 'no_organization', call: () => send('get', `${O}/org-chart`, 'noorg') },
  { name: 'org chart fails', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${O}/org-chart`, 'member'); } },
  { name: 'set manager, no organization', status: 400, code: 'no_organization', call: () => send('put', `${O}/users/${PERSON_ID}/manager`, 'noorg', { reports_to_id: MANAGER_ID }) },
  { name: 'set manager, unknown person', status: 400, code: 'invalid_person', call: () => { query.mockResolvedValueOnce({ rows: [{ id: PERSON_ID }] }); return send('put', `${O}/users/${PERSON_ID}/manager`, 'admin', { reports_to_id: MANAGER_ID }); } },
  { name: 'set manager, a loop', status: 400, code: 'reports_to_loop', call: () => { updatePerson.mockImplementation(loop); return send('put', `${O}/users/${PERSON_ID}/manager`, 'admin', { reports_to_id: MANAGER_ID }); } },
  { name: 'set manager, own manager', status: 400, code: 'own_manager', call: () => { updatePerson.mockImplementation(loop); return send('put', `${O}/users/${PERSON_ID}/manager`, 'admin', { reports_to_id: PERSON_ID }); } },
  { name: 'set manager, person gone', status: 404, code: 'not_found', call: () => { query.mockResolvedValueOnce({ rows: [{ id: PERSON_ID }] }); updatePerson.mockResolvedValue(false); return send('put', `${O}/users/${PERSON_ID}/manager`, 'admin', { reports_to_id: null }); } },
  { name: 'set manager fails', status: 500, code: 'internal_error', call: () => { updatePerson.mockRejectedValue(new Error(DB_TEXT)); return send('put', `${O}/users/${PERSON_ID}/manager`, 'admin', { reports_to_id: MANAGER_ID }); } },
  { name: 'direct reports, no organization', status: 400, code: 'no_organization', call: () => send('get', `${O}/users/${PERSON_ID}/direct-reports`, 'noorg') },
  { name: 'direct reports fail', status: 500, code: 'internal_error', call: () => { query.mockRejectedValueOnce(new Error(DB_TEXT)); return send('get', `${O}/users/${PERSON_ID}/direct-reports`, 'member'); } },
];

/** A three-person chart: Max manages Pat and Sam. */
function treeAnswers() {
  const node = (id: string, first: string, manager: string | null, level: number): Record<string, any> =>
    ({ user_id: id, email: `${first.toLowerCase()}@example.com`, first_name: first, last_name: 'X', job_title_name: null, department: null, photo_data: null, reports_to_id: manager, level });
  query.mockImplementation(async (sql: string) => {
    if (sql.includes('COUNT(*) as count')) return { rows: [{ count: '3' }] };
    if (sql.includes('pg_proc')) return { rows: [{ exists: true }] };
    if (sql.includes('FROM get_org_hierarchy(NULL)') && sql.includes('ORDER BY level')) {
      return { rows: [node(MANAGER_ID, 'Max', null, 0), node(PERSON_ID, 'Pat', MANAGER_ID, 1), node('p3', 'Sam', MANAGER_ID, 1)] };
    }
    if (sql.includes('NOT IN')) return { rows: [] };
    if (sql.includes('hierarchy_stats')) return { rows: [{ total_users: '3', max_depth: 1, avg_span: '2' }] };
    return answer(sql);
  });
}

const ALL = [...REFUSALS, ...OUTCOMES];

describe('me, people and org chart routes: statuses (the same before and after the move)', () => {
  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });
});

describe('me, people and org chart routes: core reply shapes', () => {
  it.each(ALL.filter((c) => c.status >= 400).map((c) => [c.name, c] as const))('%s: core error body', async (_n, c) => {
    const res = await c.call();
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(res.body.success).toBeUndefined();
    if (c.code) expect(res.body.error.code).toBe(c.code);
  });

  it.each(ALL.filter((c) => c.status < 400).map((c) => [c.name, c] as const))('%s: `{ data }` body', async (_n, c) => {
    const res = await c.call();
    expect(res.body).toHaveProperty('data');
    expect(res.body.success).toBeUndefined();
    expect(res.body.message).toBeUndefined();
    expect(res.body.pagination).toBeUndefined();
  });

  it('a server error or a storage failure never sends the caught text', async () => {
    for (const c of OUTCOMES.filter((o) => o.status === 500 || o.code === 'upload_failed')) {
      const text = JSON.stringify((await c.call()).body);
      expect(text).not.toContain('does not exist');
      expect(text).not.toContain('AccessDenied');
      expect(text).not.toContain('10.0.0.9');
    }
  });

  it('a file the rules refuse names the rule', async () => {
    media.uploadMedia.mockResolvedValue({ success: false, invalid: true, error: 'File too large. Maximum size: 5MB' });
    const res = await send('post', `${M}/media/voice_intro`, 'member', undefined, true);
    expect(res.body).toEqual({ error: { code: 'invalid_media', message: 'File too large. Maximum size: 5MB' } });
  });

  it('profile: the person, their lists, media and visibility', async () => {
    const res = await send('get', `${M}/profile`, 'member');
    expect(Object.keys(res.body)).toEqual(['data']);
    expect(Object.keys(res.body.data).sort()).toEqual(['expertise_topics', 'fun_facts', 'interests', 'media', 'profile', 'visibility']);
    expect(res.body.data.profile).toMatchObject({ id: 'u-member', email: 'member@example.com', professional_designation: 'PhD' });
  });

  it('saving the profile writes only the profile fields of the session\'s own person', async () => {
    const res = await send('put', `${M}/profile`, 'member', {
      first_name: 'Mem', userId: 'u-admin', id: 'u-admin', role: 'owner', status: 'suspended', isActive: false, is_active: false,
      organizationId: 'org-2', organization_id: 'org-2', reportsToId: 'u-admin', reports_to_id: 'u-admin', // vocabulary-allow: an old name, must not be written either
      job_title_name: 'CEO', department: 'Board', permissions: ['admin:full'],
    });
    expect(res.body).toEqual({ data: { updated: true } });
    expect(updatePerson).toHaveBeenCalledTimes(1);
    const [who, fields] = updatePerson.mock.calls[0] as [string, Record<string, unknown>];
    expect(who).toBe('u-member');
    expect(Object.keys(fields).sort()).toEqual(['first_name', 'profile_updated_at']);
  });

  it('an own email address is refused with the reason, and nothing is written', async () => {
    const res = await send('put', `${M}/profile`, 'member', { first_name: 'Mem', email: 'new@example.com' });
    expect([res.status, res.body.error?.code]).toEqual([400, 'email_not_editable']);
    expect(updatePerson).not.toHaveBeenCalled();
  });

  it('a designation that is too long names the field, never the value', async () => {
    const value = 'Q'.repeat(51);
    const res = await send('put', `${M}/profile`, 'member', { professional_designation: value });
    expect(res.body.error.details).toEqual({ fields: [{ field: 'professional_designation', message: 'Must be 50 characters or fewer' }] });
    expect(JSON.stringify(res.body)).not.toContain(value);
  });

  it('the view preference writes only user_preferences, keeping the rest', async () => {
    const res = await send('put', `${M}/view-preference`, 'member', { view_preference: 'admin', role: 'owner', organizationId: 'org-2' });
    expect(res.body).toEqual({ data: { view_preference: 'admin' } });
    expect(updatePerson).toHaveBeenCalledWith('u-member', { user_preferences: { view_preference: 'admin' } });
    expect((await send('get', `${M}/view-preference`, 'member')).body).toEqual({ data: { view_preference: 'user' } });
  });

  it('fun facts, interests and topics answer the item; a delete answers what went', async () => {
    expect((await send('post', `${M}/fun-facts`, 'member', { content: 'Keeps bees' })).body).toEqual({ data: { id: 'f1', emoji: null, content: 'Keeps bees', display_order: 0 } });
    expect((await send('post', `${M}/interests`, 'member', { interest: 'Cycling' })).body).toEqual({ data: { id: 'i1', interest: 'cycling', category: null } });
    expect((await send('post', `${M}/expertise`, 'member', { topic: 'Postgres' })).body).toEqual({ data: { id: 'e1', topic: 'postgres', skill_level: null } });
    expect((await send('delete', `${M}/fun-facts/f1`, 'member')).body).toEqual({ data: { deleted: true, id: 'f1' } });
    expect((await send('delete', `${M}/interests/i1`, 'member')).body).toEqual({ data: { deleted: true, id: 'i1' } });
    expect((await send('delete', `${M}/expertise/e1`, 'member')).body).toEqual({ data: { deleted: true, id: 'e1' } });
    // Every write is bound to the session's person.
    for (const [sql, params] of query.mock.calls as Array<[string, unknown[]]>) {
      if (/INSERT|DELETE/.test(sql)) expect(params).toContain('u-member');
    }
  });

  it('privacy, team, media and constraints keep their objects', async () => {
    expect((await send('get', `${M}/privacy`, 'member')).body).toEqual({ data: { bio: 'team' } });
    expect((await send('put', `${M}/privacy`, 'member', { settings: { bio: 'team' } })).body).toEqual({ data: { updated: true } });
    const team = await send('get', `${M}/team`, 'member');
    expect(Object.keys(team.body.data).sort()).toEqual(['direct_reports', 'manager', 'peers']);
    expect((await send('get', `${M}/media`, 'member')).body).toEqual({ data: { voice_intro: MEDIA, video_intro: null, name_pronunciation: null } });
    expect((await send('get', `${M}/media/constraints`, 'member')).body).toEqual({ data: { voice_intro: { max_duration_seconds: 30 } } });
    expect((await send('post', `${M}/media/voice_intro`, 'member', undefined, true)).body).toEqual({ data: { media_id: 'm1', presigned_url: 'https://files.example.com/v' } });
    expect((await send('delete', `${M}/media/voice_intro`, 'member')).body).toEqual({ data: { deleted: true, media_type: 'voice_intro' } });
  });

  it('my groups: a core list paged in SQL, bound to the session', async () => {
    query.mockImplementationOnce(async () => ({ rows: [GROUP_ROW, { ...GROUP_ROW, id: 'g2' }] }));
    const res = await send('get', `${M}/groups?limit=1`, 'member');
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ id: 'g1', name: 'Engineering', member_count: 3 });
    expect(typeof res.body.next_cursor).toBe('string');
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/ORDER BY g\.name ASC, g\.id ASC\s+LIMIT \$3 OFFSET \$4/);
    expect(params).toEqual(['u-member', 'org-1', 2, 0]);
    expect((await send('get', `${M}/groups?limit=0`, 'member')).status).toBe(400);
  });

  it('directory: a core list, the session\'s organization, one row more than the page', async () => {
    people.listPeople.mockResolvedValue({ people: [CARD, { ...CARD, id: 'p2' }] });
    const res = await send('get', `${PE}?limit=1&department=Eng&offset=40`, 'member');
    expect(res.body).toEqual({ data: [CARD], next_cursor: expect.any(String) });
    expect(people.listPeople).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org-1', department: 'Eng', limit: 2, offset: 0 }));
    await send('get', `${PE}?limit=1&cursor=${res.body.next_cursor}`, 'member');
    expect(people.listPeople).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 2, offset: 1 }));
    for (const bad of ['limit=abc', 'limit=501', 'cursor=zz']) expect((await send('get', `${PE}?${bad}`, 'member')).status).toBe(400);
  });

  it('search, new joiners and by skill are core lists, default 10', async () => {
    expect((await send('get', `${PE}/search?q=pat`, 'member')).body).toEqual({ data: [CARD], next_cursor: null });
    expect(people.searchPeople).toHaveBeenCalledWith('org-1', 'pat', expect.objectContaining({ limit: 11, offset: 0 }));
    expect((await send('get', `${PE}/new?limit=6`, 'member')).body).toEqual({ data: [CARD], next_cursor: null });
    expect(people.getNewJoiners).toHaveBeenCalledWith('org-1', 7, 0);
    expect((await send('get', `${PE}/by-skill/postgres`, 'member')).body).toEqual({ data: [CARD], next_cursor: null });
    expect(people.findByExpertise).toHaveBeenCalledWith('org-1', 'postgres', 11, 0);
  });

  it('a person\'s profile is read for the viewer, in the session\'s organization', async () => {
    const res = await send('get', `${PE}/${PERSON_ID}`, 'member');
    expect(res.body).toEqual({ data: { ...CARD, fun_facts: [], interests: [], expertise_topics: [] } });
    expect(people.getPersonProfile).toHaveBeenCalledWith(PERSON_ID, 'u-member', 'org-1');
    expect((await send('get', `${PE}/filters`, 'member')).body).toEqual({ data: { departments: ['Eng'], locations: [] } });
    expect((await send('get', `${PE}/${PERSON_ID}/media/voice_intro`, 'member')).body).toEqual({ data: MEDIA });
  });

  it('org chart: the same tree, stats and node fields as before', async () => {
    treeAnswers();
    const res = await send('get', `${O}/org-chart`, 'member');
    expect(Object.keys(res.body)).toEqual(['data']);
    expect(res.body.data.stats).toEqual({ person_count: 3, max_depth: 2, avg_span: 2 });
    expect(res.body.data.root.name).toBe('Max X');
    expect(res.body.data.root.direct_reports.map((n: any) => n.name)).toEqual(['Pat X', 'Sam X']);
    expect(Object.keys(res.body.data.root).sort()).toEqual(['department', 'direct_reports', 'email', 'job_title_name', 'level', 'name', 'person_id', 'photo_url', 'reports_to_id', 'total_reports']);
    query.mockImplementation(async (sql: string) => answer(sql));
    const empty = await send('get', `${O}/org-chart`, 'member');
    expect(empty.body.data).toMatchObject({ root: null, is_empty: true });
  });

  it('set manager: the changed row', async () => {
    const res = await send('put', `${O}/users/${PERSON_ID}/manager`, 'admin', { reports_to_id: MANAGER_ID });
    expect(res.body).toEqual({ data: { id: PERSON_ID, email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', reports_to_id: MANAGER_ID } });
    expect(updatePerson).toHaveBeenCalledWith(PERSON_ID, { reports_to_id: MANAGER_ID });
  });

  it('direct reports: a core list paged in SQL, in the session\'s organization', async () => {
    query.mockImplementationOnce(async () => ({ rows: [REPORT_ROW, { ...REPORT_ROW, user_id: 'p2' }] }));
    const res = await send('get', `${O}/users/${PERSON_ID}/direct-reports?limit=1`, 'member');
    expect(res.body).toEqual({
      data: [{ person_id: PERSON_ID, name: 'Pat Lee', email: 'pat@example.com', job_title_name: 'Engineer', department: 'Eng', photo_url: null, direct_reports_count: 0 }],
      next_cursor: expect.any(String),
    });
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/ORDER BY last_name, first_name, id\s+LIMIT \$3 OFFSET \$4/);
    expect(params).toEqual(['org-1', PERSON_ID, 2, 0]);
  });
});
