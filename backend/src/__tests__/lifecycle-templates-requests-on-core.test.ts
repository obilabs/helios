/**
 * Lifecycle templates, template previews and requests answer core's reply
 * shapes (7c-2a): `{ data }`, `{ data, next_cursor }` and
 * `{ error: { code, message, details? } }`, with the statuses they had.
 *
 * The services are mocked; the router, its guards and the reply helpers are
 * real. The status table pins every status the old bodies had, so it passes
 * before and after the move; the body assertions are the move.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { LifecycleRequestStateError } from '../lib/lifecycle-request-error.js';
import { TemplateTimelineError } from '../lib/template-timeline.js';

const on = {
  getTemplates: jest.fn<(...a: any[]) => Promise<any>>(),
  getTemplate: jest.fn<(...a: any[]) => Promise<any>>(),
  createTemplate: jest.fn<(...a: any[]) => Promise<any>>(),
  updateTemplate: jest.fn<(...a: any[]) => Promise<any>>(),
  deleteTemplate: jest.fn<(...a: any[]) => Promise<any>>(),
};
const off = {
  getTemplates: jest.fn<(...a: any[]) => Promise<any>>(),
  getTemplate: jest.fn<(...a: any[]) => Promise<any>>(),
  createTemplate: jest.fn<(...a: any[]) => Promise<any>>(),
  updateTemplate: jest.fn<(...a: any[]) => Promise<any>>(),
  deleteTemplate: jest.fn<(...a: any[]) => Promise<any>>(),
};
const reqs = {
  listRequests: jest.fn<(...a: any[]) => Promise<any>>(),
  getRequestCounts: jest.fn<(...a: any[]) => Promise<any>>(),
  createRequest: jest.fn<(...a: any[]) => Promise<any>>(),
  getRequest: jest.fn<(...a: any[]) => Promise<any>>(),
  updateRequest: jest.fn<(...a: any[]) => Promise<any>>(),
  approveRequest: jest.fn<(...a: any[]) => Promise<any>>(),
  rejectRequest: jest.fn<(...a: any[]) => Promise<any>>(),
  cancelRequest: jest.fn<(...a: any[]) => Promise<any>>(),
};
const listTasks = jest.fn<(...a: any[]) => Promise<any>>();
const generateFromRequest = jest.fn<(...a: any[]) => Promise<any>>();
const previewTasks = jest.fn<(...a: any[]) => Promise<any>>();

/** The session the next request carries: set per test, by header. */
const SESSIONS: Record<string, any> = {
  admin: { userId: 'u-admin', organizationId: 'org-1', permissions: ['admin:full'] },
  reader: { userId: 'u-reader', organizationId: 'org-1', permissions: ['lifecycle:read'] },
  writer: { userId: 'u-writer', organizationId: 'org-1', permissions: ['lifecycle:read', 'lifecycle:write'] },
  noorg: { userId: 'u-noorg', organizationId: undefined, permissions: ['admin:full'] },
};

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, res: any, next: any) => {
    const who = req.headers['x-as'];
    if (!who) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
    req.user = { ...SESSIONS[who as string], role: 'user' };
    next();
  },
}));
jest.unstable_mockModule('../services/user-onboarding.service.js', () => ({ userOnboardingService: on }));
jest.unstable_mockModule('../services/user-offboarding.service.js', () => ({ userOffboardingService: off }));
jest.unstable_mockModule('../services/scheduled-action.service.js', () => ({ scheduledActionService: {} }));
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({ lifecycleLogService: {} }));
jest.unstable_mockModule('../services/timeline-generator.service.js', () => ({ timelineGeneratorService: { generateFromRequest, previewTasks } }));
jest.unstable_mockModule('../services/lifecycle-request.service.js', () => ({ lifecycleRequestService: reqs }));
jest.unstable_mockModule('../services/lifecycle-task.service.js', () => ({ lifecycleTaskService: { listTasks } }));

const { default: lifecycleRoutes } = await import('../routes/lifecycle.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/lifecycle', lifecycleRoutes);
  return a;
}
const http = () => request(app());
const L = '/api/v1/lifecycle';

const TEMPLATE = { id: 't1', name: 'Default', is_active: true };
const REQUEST = { id: 'r1', status: 'pending', email: 'new@example.com' };

beforeEach(() => {
  for (const f of [...Object.values(on), ...Object.values(off), ...Object.values(reqs), listTasks, generateFromRequest, previewTasks]) f.mockReset();
  on.getTemplates.mockResolvedValue([TEMPLATE, { ...TEMPLATE, id: 't2' }, { ...TEMPLATE, id: 't3' }]);
  off.getTemplates.mockResolvedValue([TEMPLATE]);
  on.getTemplate.mockResolvedValue(TEMPLATE);
  off.getTemplate.mockResolvedValue(TEMPLATE);
  on.createTemplate.mockResolvedValue(TEMPLATE);
  off.createTemplate.mockResolvedValue(TEMPLATE);
  on.updateTemplate.mockResolvedValue(TEMPLATE);
  off.updateTemplate.mockResolvedValue(TEMPLATE);
  on.deleteTemplate.mockResolvedValue(true);
  off.deleteTemplate.mockResolvedValue(true);
  reqs.listRequests.mockResolvedValue({ requests: [REQUEST], total: 1 });
  reqs.getRequestCounts.mockResolvedValue({ pending: 1 });
  reqs.createRequest.mockResolvedValue(REQUEST);
  reqs.getRequest.mockResolvedValue(REQUEST);
  reqs.updateRequest.mockResolvedValue(REQUEST);
  reqs.approveRequest.mockResolvedValue({ ...REQUEST, status: 'approved' });
  reqs.rejectRequest.mockResolvedValue({ ...REQUEST, status: 'rejected' });
  reqs.cancelRequest.mockResolvedValue({ ...REQUEST, status: 'cancelled' });
  listTasks.mockResolvedValue({ tasks: [], total: 0 });
  generateFromRequest.mockResolvedValue(undefined);
  previewTasks.mockResolvedValue([]);
});

type Call = () => request.Test;
interface Case { name: string; status: number; code?: string; call: Call }

const ROUTES: Array<[string, string, string]> = [
  ['get', `${L}/onboarding-templates`, 'lifecycle:read'],
  ['get', `${L}/onboarding-templates/t1`, 'lifecycle:read'],
  ['post', `${L}/onboarding-templates`, 'admin:full'],
  ['put', `${L}/onboarding-templates/t1`, 'admin:full'],
  ['delete', `${L}/onboarding-templates/t1`, 'admin:full'],
  ['get', `${L}/offboarding-templates`, 'lifecycle:read'],
  ['get', `${L}/offboarding-templates/t1`, 'lifecycle:read'],
  ['post', `${L}/offboarding-templates`, 'admin:full'],
  ['put', `${L}/offboarding-templates/t1`, 'admin:full'],
  ['delete', `${L}/offboarding-templates/t1`, 'admin:full'],
  ['get', `${L}/requests`, 'lifecycle:read'],
  ['get', `${L}/requests/counts`, 'lifecycle:read'],
  ['post', `${L}/requests`, 'lifecycle:write'],
  ['get', `${L}/requests/r1`, 'lifecycle:read'],
  ['patch', `${L}/requests/r1`, 'admin:full'],
  ['post', `${L}/requests/r1/approve`, 'admin:full'],
  ['post', `${L}/requests/r1/reject`, 'admin:full'],
  ['delete', `${L}/requests/r1`, 'admin:full'],
  ['get', `${L}/templates/t1/preview-tasks?start_date=2027-01-04`, 'lifecycle:read'],
];

const send = (verb: string, path: string, as?: string) => {
  const r = (http() as any)[verb](path);
  if (as) r.set('x-as', as);
  // An update takes only updatable fields (request_type is set at creation).
  if (verb === 'patch') r.send({ email: 'a@b.c', first_name: 'A', last_name: 'B' });
  else if (verb === 'post' || verb === 'put') r.send({ request_type: 'onboard', email: 'a@b.c', first_name: 'A', last_name: 'B' });
  return r as request.Test;
};

/**
 * Who is refused, and with which status, on every moved route. A reader
 * holds only lifecycle:read; refusals of writes come from requirePermission.
 */
const REFUSALS: Case[] = ROUTES.flatMap(([verb, path, perm]) => {
  const out: Case[] = [{ name: `${verb} ${path}: no session`, status: 401, call: () => send(verb, path) }];
  if (perm !== 'lifecycle:read') out.push({ name: `${verb} ${path}: reader`, status: 403, code: 'forbidden', call: () => send(verb, path, 'reader') });
  if (perm === 'lifecycle:write') out.push({ name: `${verb} ${path}: writer passes`, status: 201, call: () => send(verb, path, 'writer') });
  return out;
});

/** The statuses each route answered on main, for the same calls. */
const OUTCOMES: Case[] = [
  { name: 'list onboarding templates', status: 200, call: () => send('get', `${L}/onboarding-templates`, 'admin') },
  { name: 'list onboarding templates, no organization', status: 401, code: 'unauthorized', call: () => send('get', `${L}/onboarding-templates`, 'noorg') },
  { name: 'onboarding template, missing', status: 404, code: 'not_found', call: () => { on.getTemplate.mockResolvedValue(null); return send('get', `${L}/onboarding-templates/zz`, 'admin'); } },
  { name: 'onboarding template, read fails', status: 500, code: 'internal_error', call: () => { on.getTemplate.mockRejectedValue(new Error('relation "x" does not exist')); return send('get', `${L}/onboarding-templates/t1`, 'admin'); } },
  { name: 'create onboarding template', status: 201, call: () => send('post', `${L}/onboarding-templates`, 'admin') },
  { name: 'create onboarding template, bad timeline', status: 400, code: 'invalid_timeline', call: () => { on.createTemplate.mockRejectedValue(new TemplateTimelineError('Timeline entry 1 is not a trigger point.')); return send('post', `${L}/onboarding-templates`, 'admin'); } },
  { name: 'create onboarding template, no organization', status: 401, code: 'unauthorized', call: () => send('post', `${L}/onboarding-templates`, 'noorg') },
  { name: 'create onboarding template fails', status: 500, code: 'internal_error', call: () => { on.createTemplate.mockRejectedValue(new Error('duplicate key value')); return send('post', `${L}/onboarding-templates`, 'admin'); } },
  { name: 'update onboarding template', status: 200, call: () => send('put', `${L}/onboarding-templates/t1`, 'admin') },
  { name: 'update onboarding template, missing', status: 404, code: 'not_found', call: () => { on.updateTemplate.mockResolvedValue(null); return send('put', `${L}/onboarding-templates/zz`, 'admin'); } },
  { name: 'update onboarding template, bad timeline', status: 400, code: 'invalid_timeline', call: () => { on.updateTemplate.mockRejectedValue(new TemplateTimelineError('The timeline must be a list of trigger points.')); return send('put', `${L}/onboarding-templates/t1`, 'admin'); } },
  { name: 'delete onboarding template, missing', status: 404, code: 'not_found', call: () => { on.deleteTemplate.mockResolvedValue(false); return send('delete', `${L}/onboarding-templates/zz`, 'admin'); } },
  { name: 'list offboarding templates', status: 200, call: () => send('get', `${L}/offboarding-templates`, 'reader') },
  { name: 'offboarding template, missing', status: 404, code: 'not_found', call: () => { off.getTemplate.mockResolvedValue(null); return send('get', `${L}/offboarding-templates/zz`, 'admin'); } },
  { name: 'create offboarding template', status: 201, call: () => send('post', `${L}/offboarding-templates`, 'admin') },
  { name: 'create offboarding template, bad timeline', status: 400, code: 'invalid_timeline', call: () => { off.createTemplate.mockRejectedValue(new TemplateTimelineError('Timeline entry 2 has no list of actions.')); return send('post', `${L}/offboarding-templates`, 'admin'); } },
  { name: 'update offboarding template, missing', status: 404, code: 'not_found', call: () => { off.updateTemplate.mockResolvedValue(null); return send('put', `${L}/offboarding-templates/zz`, 'admin'); } },
  { name: 'delete offboarding template, missing', status: 404, code: 'not_found', call: () => { off.deleteTemplate.mockResolvedValue(false); return send('delete', `${L}/offboarding-templates/zz`, 'admin'); } },
  { name: 'list requests', status: 200, call: () => send('get', `${L}/requests`, 'reader') },
  { name: 'request counts', status: 200, call: () => send('get', `${L}/requests/counts`, 'reader') },
  { name: 'create request, fields missing', status: 400, code: 'invalid_request', call: () => http().post(`${L}/requests`).set('x-as', 'writer').send({ email: 'a@b.c' }) },
  { name: 'create request fails', status: 500, code: 'internal_error', call: () => { reqs.createRequest.mockRejectedValue(new Error('insert or update violates foreign key')); return send('post', `${L}/requests`, 'writer'); } },
  { name: 'request', status: 200, call: () => send('get', `${L}/requests/r1`, 'reader') },
  { name: 'request, missing', status: 404, code: 'not_found', call: () => { reqs.getRequest.mockResolvedValue(null); return send('get', `${L}/requests/zz`, 'reader'); } },
  { name: 'update request', status: 200, call: () => send('patch', `${L}/requests/r1`, 'admin') },
  { name: 'update request, missing', status: 404, code: 'not_found', call: () => { reqs.updateRequest.mockResolvedValue(null); return send('patch', `${L}/requests/zz`, 'admin'); } },
  { name: 'approve request', status: 200, call: () => send('post', `${L}/requests/r1/approve`, 'admin') },
  { name: 'approve request, missing', status: 400, code: 'request_not_found', call: () => { reqs.approveRequest.mockRejectedValue(new LifecycleRequestStateError('request_not_found', 'Request not found.')); return send('post', `${L}/requests/zz/approve`, 'admin'); } },
  { name: 'approve request, not pending', status: 400, code: 'invalid_state', call: () => { reqs.approveRequest.mockRejectedValue(new LifecycleRequestStateError('invalid_state', 'Cannot approve request with status: approved', 'approved')); return send('post', `${L}/requests/r1/approve`, 'admin'); } },
  { name: 'approve request, tasks fail', status: 400, code: 'request_step_failed', call: () => { generateFromRequest.mockRejectedValue(new Error('connection terminated')); return send('post', `${L}/requests/r1/approve`, 'admin'); } },
  { name: 'reject request', status: 200, call: () => send('post', `${L}/requests/r1/reject`, 'admin') },
  { name: 'reject request, not pending', status: 400, code: 'invalid_state', call: () => { reqs.rejectRequest.mockRejectedValue(new LifecycleRequestStateError('invalid_state', 'Cannot reject request with status: rejected', 'rejected')); return send('post', `${L}/requests/r1/reject`, 'admin'); } },
  { name: 'cancel request', status: 200, call: () => send('delete', `${L}/requests/r1`, 'admin') },
  { name: 'cancel request, finished', status: 400, code: 'invalid_state', call: () => { reqs.cancelRequest.mockRejectedValue(new LifecycleRequestStateError('invalid_state', 'Cannot cancel request with status: completed', 'completed')); return send('delete', `${L}/requests/r1`, 'admin'); } },
  { name: 'preview tasks, no start date', status: 400, code: 'invalid_request', call: () => send('get', `${L}/templates/t1/preview-tasks`, 'reader') },
  { name: 'preview tasks', status: 200, call: () => send('get', `${L}/templates/t1/preview-tasks?start_date=2027-01-04`, 'reader') },
];

const ALL = [...REFUSALS, ...OUTCOMES];

describe('lifecycle templates and requests: statuses (the same before and after the move)', () => {
  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });
});

describe('lifecycle templates and requests: core reply shapes', () => {
  it.each(ALL.filter((c) => c.status >= 400).map((c) => [c.name, c] as const))('%s: core error body', async (_n, c) => {
    const res = await c.call();
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(Object.keys(res.body)).toEqual(['error']);
    if (c.code) expect(res.body.error.code).toBe(c.code);
  });

  it('no 500 or step failure carries the caught error text', async () => {
    const texts = ['relation "x" does not exist', 'duplicate key value', 'insert or update violates foreign key', 'connection terminated'];
    for (const c of OUTCOMES.filter((o) => o.code === 'internal_error' || o.code === 'request_step_failed')) {
      const body = JSON.stringify((await c.call()).body);
      for (const t of texts) expect(body).not.toContain(t);
    }
  });

  it('a template list is a page: { data, next_cursor }, limit 1..500, cursor validated', async () => {
    const first = await http().get(`${L}/onboarding-templates?limit=2`).set('x-as', 'admin');
    expect(Object.keys(first.body).sort()).toEqual(['data', 'next_cursor']);
    expect(first.body.data.map((t: any) => t.id)).toEqual(['t1', 't2']);
    const second = await http().get(`${L}/onboarding-templates?limit=2&cursor=${first.body.next_cursor}`).set('x-as', 'admin');
    expect(second.body).toEqual({ data: [{ ...TEMPLATE, id: 't3' }], next_cursor: null });
    for (const bad of ['limit=0', 'limit=501', 'limit=x', 'cursor=bogus']) {
      const res = await http().get(`${L}/offboarding-templates?${bad}`).set('x-as', 'admin');
      expect([bad, res.status, res.body.error?.code]).toEqual([bad, 400, 'invalid_request']);
    }
  });

  it('the request list pages in the database: asks for one row more than the limit', async () => {
    reqs.listRequests.mockResolvedValue({ requests: [REQUEST, { ...REQUEST, id: 'r2' }], total: 9 });
    const res = await http().get(`${L}/requests?limit=1&status=pending`).set('x-as', 'reader');
    expect(reqs.listRequests).toHaveBeenCalledWith('org-1', expect.objectContaining({ limit: 2, offset: 0, status: ['pending'] }));
    expect(res.body.data).toEqual([REQUEST]);
    expect(typeof res.body.next_cursor).toBe('string');
    expect(res.body).not.toHaveProperty('total');
    await http().get(`${L}/requests?limit=1&cursor=${res.body.next_cursor}`).set('x-as', 'reader');
    expect(reqs.listRequests).toHaveBeenLastCalledWith('org-1', expect.objectContaining({ limit: 2, offset: 1 }));
    expect((await http().get(`${L}/requests?limit=600`).set('x-as', 'reader')).status).toBe(400);
  });

  it('the request list takes several statuses, comma-joined or repeated (the Active and Completed tabs)', async () => {
    await http().get(`${L}/requests?status=approved,in_progress`).set('x-as', 'reader');
    expect(reqs.listRequests).toHaveBeenLastCalledWith('org-1', expect.objectContaining({ status: ['approved', 'in_progress'] }));
    await http().get(`${L}/requests?status=completed&status=cancelled`).set('x-as', 'reader');
    expect(reqs.listRequests).toHaveBeenLastCalledWith('org-1', expect.objectContaining({ status: ['completed', 'cancelled'] }));
    await http().get(`${L}/requests?status=pending`).set('x-as', 'reader');
    expect(reqs.listRequests).toHaveBeenLastCalledWith('org-1', expect.objectContaining({ status: ['pending'] }));
    await http().get(`${L}/requests`).set('x-as', 'reader');
    expect(reqs.listRequests).toHaveBeenLastCalledWith('org-1', expect.objectContaining({ status: undefined }));
  });

  it('a status that is not a request status is 400 invalid_status, before the database is asked', async () => {
    reqs.listRequests.mockClear();
    for (const q of ['status=bogus', 'status=approved,bogus', 'status[a]=b']) {
      const res = await http().get(`${L}/requests?${q}`).set('x-as', 'reader');
      expect([q, res.status, res.body.error?.code]).toEqual([q, 400, 'invalid_status']);
    }
    expect(reqs.listRequests).not.toHaveBeenCalled();
  });

  it('a single item, a write and a step answer { data } alone', async () => {
    for (const [verb, path, as] of [
      ['get', `${L}/onboarding-templates/t1`, 'admin'],
      ['post', `${L}/offboarding-templates`, 'admin'],
      ['put', `${L}/onboarding-templates/t1`, 'admin'],
      ['get', `${L}/requests/counts`, 'reader'],
      ['post', `${L}/requests`, 'writer'],
      ['get', `${L}/requests/r1`, 'reader'],
      ['post', `${L}/requests/r1/approve`, 'admin'],
      ['post', `${L}/requests/r1/reject`, 'admin'],
      ['delete', `${L}/requests/r1`, 'admin'],
      ['get', `${L}/templates/t1/preview-tasks?start_date=2027-01-04`, 'reader'],
    ] as const) {
      const res = await send(verb, path, as);
      expect([verb, path, Object.keys(res.body)]).toEqual([verb, path, ['data']]);
    }
    const one = await send('get', `${L}/requests/r1`, 'reader');
    expect(one.body.data).toEqual({ ...REQUEST, tasks: [] });
  });

  it('deleting a template answers 204 with no body', async () => {
    for (const kind of ['onboarding', 'offboarding']) {
      const res = await send('delete', `${L}/${kind}-templates/t1`, 'admin');
      expect([kind, res.status, res.text]).toEqual([kind, 204, '']);
    }
  });

  it('a request in the wrong state names its status in details', async () => {
    reqs.approveRequest.mockRejectedValue(new LifecycleRequestStateError('invalid_state', 'Cannot approve request with status: approved', 'approved'));
    const res = await send('post', `${L}/requests/r1/approve`, 'admin');
    expect(res.body.error).toEqual({ code: 'invalid_state', message: 'Cannot approve request with status: approved', details: { status: 'approved' } });
  });
});
