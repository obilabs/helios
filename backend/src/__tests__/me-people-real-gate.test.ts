/**
 * My Profile, the People directory and the org chart (7c-3b) behind the REAL
 * session check (`middleware/auth.ts` authenticateToken and requireEmployee,
 * and requirePermission): no cookie is 401 everywhere; a person who must
 * change an admin-set password is refused 403 `password_change_required` with
 * the X-Helios-Password-Change-Required header everywhere; a contact (not an
 * employee) is refused 403 on /me and /people but sees the org chart, as before;
 * setting a manager needs people:write.
 *
 * me-people-on-core.test.ts stands a session in; this file does not. Only the
 * sign-in library's session lookup and the session gate's database read are
 * stubbed. None of the gates changes in 7c-3b, so this passes before and after
 * the move.
 */
import { jest, describe, it, expect } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();
const HEADER = 'x-helios-password-change-required';
const PERSON_ID = '11111111-1111-4111-8111-111111111111';

/** x-session: absent = no cookie; otherwise the person signed in. */
const getSession = async ({ headers }: { headers: any }) => {
  const who = typeof headers?.get === 'function' ? headers.get('x-session') : headers?.['x-session'];
  if (!who) return null;
  return { user: { id: `u-${who}`, email: `${who}@example.com`, organizationId: 'org-1' }, session: { token: 't' } };
};
/** admin: admin:full; member: no permission; contact: not an employee; must-change: admin-set password. */
const requestAccess = async (id?: string) => ({
  allowed: Boolean(id),
  mustChangePassword: id === 'u-must-change',
  role: id === 'u-member' || id === 'u-contact' ? 'member' : 'admin',
  permissions: id === 'u-member' || id === 'u-contact' ? [] : ['admin:full'],
  isOwner: false,
  isEmployee: id !== 'u-contact',
});

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: fn().mockResolvedValue({ rows: [] }), inTransaction: fn().mockImplementation(async (w: any) => w()) },
}));
jest.unstable_mockModule('../lib/auth.js', () => ({ auth: { api: { getSession } }, googleSignInActive: () => false }));
jest.unstable_mockModule('../lib/session-gate.js', () => ({
  requestAccess,
  forgetRequestAccess: jest.fn(),
  clearRequestAccessCacheForTests: jest.fn(),
  endOtherSessions: fn().mockResolvedValue(0),
}));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../lib/person-store.js', () => ({ updatePerson: fn().mockResolvedValue(true), PersonWriteError: class extends Error {} }));
jest.unstable_mockModule('../services/media-upload.service.js', () => ({
  mediaUploadService: {
    getMedia: fn().mockResolvedValue(null), getAllMedia: fn().mockResolvedValue({}), uploadMedia: fn(), deleteMedia: fn().mockResolvedValue(true),
    getMediaConstraints: () => ({}),
  },
  refreshProfileCompleteness: fn(),
  MediaType: {},
}));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackViewSwitch: fn() } }));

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

const send = (verb: string, path: string, session?: string) => {
  const r = (request(app()) as any)[verb](path);
  if (session) r.set('x-session', session);
  return r.send({}) as request.Test;
};

const M = '/api/v1/me';
const PE = '/api/v1/people';
const O = '/api/v1/organization';

/** The employee-only routes: every /me and /people route. */
const EMPLOYEE_ONLY: Array<[string, string]> = [
  ['get', `${M}/profile`], ['put', `${M}/profile`],
  ['post', `${M}/fun-facts`], ['put', `${M}/fun-facts/f1`], ['delete', `${M}/fun-facts/f1`], ['put', `${M}/fun-facts/reorder`],
  ['post', `${M}/interests`], ['delete', `${M}/interests/i1`],
  ['post', `${M}/expertise`], ['delete', `${M}/expertise/e1`],
  ['get', `${M}/privacy`], ['put', `${M}/privacy`],
  ['get', `${M}/team`],
  ['get', `${M}/media/constraints`], ['get', `${M}/media`], ['get', `${M}/media/voice_intro`], ['post', `${M}/media/voice_intro`], ['delete', `${M}/media/voice_intro`],
  ['get', `${M}/view-preference`], ['put', `${M}/view-preference`],
  ['get', `${M}/groups`],
  ['get', PE], ['get', `${PE}/search?q=pat`], ['get', `${PE}/new`], ['get', `${PE}/filters`], ['get', `${PE}/by-skill/postgres`],
  ['get', `${PE}/${PERSON_ID}`], ['get', `${PE}/${PERSON_ID}/media/voice_intro`],
];
/** The org chart: any signed-in account, as before. */
const ORG_CHART_READS: Array<[string, string]> = [
  ['get', `${O}/org-chart`],
  ['get', `${O}/users/${PERSON_ID}/direct-reports`],
];
const SET_MANAGER: [string, string] = ['put', `${O}/users/${PERSON_ID}/manager`];
const ALL = [...EMPLOYEE_ONLY, ...ORG_CHART_READS, SET_MANAGER];

describe('the real session check in front of the me, people and org chart routes', () => {
  it.each(ALL)('%s %s: no cookie is 401 unauthorized', async (verb, path) => {
    const res = await send(verb, path);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
    expect(res.headers[HEADER]).toBeUndefined();
  });

  it.each(ALL)('%s %s: a required password change is 403 with the header', async (verb, path) => {
    const res = await send(verb, path, 'must-change');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('password_change_required');
    expect(res.headers[HEADER]).toBe('1');
  });

  it.each(EMPLOYEE_ONLY)('%s %s: a contact (not an employee) is 403 forbidden', async (verb, path) => {
    const res = await send(verb, path, 'contact');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it.each(ORG_CHART_READS)('%s %s: any signed-in account reads it, a contact included', async (verb, path) => {
    const res = await send(verb, path, 'contact');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('data');
  });

  it('setting a manager needs people:write', async () => {
    const res = await send(...SET_MANAGER, 'member');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'forbidden', details: { permission: 'people:write' } });
  });

  it('an employee passes, without the header', async () => {
    const res = await send('get', `${M}/view-preference`, 'admin');
    expect(res.status).toBe(404); // the stubbed database has no person: past every gate
    expect(res.headers[HEADER]).toBeUndefined();
  });
});
