/**
 * Lifecycle runs (onboard, offboard), scheduled actions, logs, the action
 * summary, tasks and the dashboards answer core's reply shapes (7c-2b):
 * `{ data }`, `{ data, next_cursor }` and `{ error: { code, message, details? } }`,
 * with the statuses they had.
 *
 * The services and the target rule are mocked; the router, its guards and the
 * reply helpers are real. The status table pins every status the old bodies
 * had, so it passes before and after the move; the body assertions are the move.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { LifecycleStepStateError } from '../lib/lifecycle-step-error.js';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => Promise<any>>();
const on = { executeFromTemplate: fn(), executeOnboarding: fn() };
const off = { executeFromTemplate: fn(), executeOffboardingFromConfig: fn(), emailOfUser: fn() };
const sched = {
  scheduleAction: fn(), getActions: fn(), getActionsPendingApproval: fn(), getAction: fn(),
  updateAction: fn(), approveAction: fn(), rejectAction: fn(), cancelAction: fn(),
};
const logs = { getLogsForAction: fn(), getLogsForUser: fn(), getActivityFeed: fn(), getRecentErrors: fn(), getActionSummary: fn() };
const tasks = {
  listTasks: fn(), getMyTasks: fn(), getTaskCounts: fn(), getOverdueTasks: fn(), getTask: fn(),
  completeTask: fn(), skipTask: fn(), startTask: fn(),
};
const reqs = { getRequestCounts: fn(), listRequests: fn(), getActiveOnboardings: fn() };
const checkTarget = fn();

/** The session the next request carries: set per test, by header. */
const SESSIONS: Record<string, any> = {
  admin: { userId: 'u-admin', organizationId: 'org-1', permissions: ['admin:full'] },
  reader: { userId: 'u-reader', organizationId: 'org-1', permissions: ['lifecycle:read'] },
  member: { userId: 'u-member', organizationId: 'org-1', permissions: [] },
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
jest.unstable_mockModule('../lib/account-guard.js', () => ({ ...targetRuleAllowsAll, checkTarget }));
jest.unstable_mockModule('../services/user-onboarding.service.js', () => ({ userOnboardingService: on }));
jest.unstable_mockModule('../services/user-offboarding.service.js', () => ({ userOffboardingService: off }));
jest.unstable_mockModule('../services/scheduled-action.service.js', () => ({ scheduledActionService: sched }));
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({ lifecycleLogService: logs }));
jest.unstable_mockModule('../services/timeline-generator.service.js', () => ({ timelineGeneratorService: {} }));
jest.unstable_mockModule('../services/lifecycle-request.service.js', () => ({ lifecycleRequestService: reqs }));
jest.unstable_mockModule('../services/lifecycle-task.service.js', () => ({ lifecycleTaskService: tasks }));

const { default: lifecycleRoutes } = await import('../routes/lifecycle.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/lifecycle', lifecycleRoutes);
  return a;
}
const http = () => request(app());
const L = '/api/v1/lifecycle';

const NONE: string[] = [];
const CLEAN = { success: true, errors: NONE, stepsCompleted: ['create_account'], stepsFailed: NONE, stepsSkipped: NONE, userId: 'p1', googleUserId: 'g1', welcomeEmail: { outcome: 'skipped', message: 'Not asked for.' } };
const PARTIAL = { success: false, errors: ['Drive transfer failed'], stepsCompleted: ['suspend_account'], stepsFailed: ['transfer_drive'], stepsSkipped: NONE };
const ACTION = { id: 'a1', status: 'pending' };
const TASK = { id: 'k1', status: 'pending', assignee_id: 'u-member' };
const LOG = { id: 'l1' };

beforeEach(() => {
  for (const group of [on, off, sched, logs, tasks, reqs]) for (const f of Object.values(group)) f.mockReset();
  checkTarget.mockReset().mockImplementation(async (_actor: string, target: string) => ({ ok: true, personId: `p:${target}` }));
  on.executeFromTemplate.mockResolvedValue(CLEAN);
  on.executeOnboarding.mockResolvedValue(CLEAN);
  off.executeFromTemplate.mockResolvedValue({ ...CLEAN, stepsCompleted: ['suspend_account'] });
  off.executeOffboardingFromConfig.mockResolvedValue({ ...CLEAN, stepsCompleted: ['suspend_account'] });
  off.emailOfUser.mockResolvedValue('pat@example.com');
  sched.scheduleAction.mockResolvedValue(ACTION);
  sched.getActions.mockResolvedValue({ actions: [ACTION], total: 1 });
  sched.getActionsPendingApproval.mockResolvedValue([ACTION]);
  for (const f of [sched.getAction, sched.updateAction, sched.approveAction, sched.rejectAction, sched.cancelAction]) f.mockResolvedValue(ACTION);
  logs.getLogsForAction.mockResolvedValue([LOG]);
  logs.getLogsForUser.mockResolvedValue({ logs: [LOG], total: 1 });
  logs.getActivityFeed.mockResolvedValue({ items: [LOG], total: 1 });
  logs.getRecentErrors.mockResolvedValue([LOG]);
  logs.getActionSummary.mockResolvedValue({ action_id: 'a1', total_steps: 3 });
  tasks.listTasks.mockResolvedValue({ tasks: [TASK], total: 1 });
  tasks.getMyTasks.mockResolvedValue({ tasks: [TASK], total: 1 });
  tasks.getTaskCounts.mockResolvedValue({ pending: 1, in_progress: 0, completed: 0 });
  tasks.getOverdueTasks.mockResolvedValue([]);
  for (const f of [tasks.getTask, tasks.completeTask, tasks.skipTask, tasks.startTask]) f.mockResolvedValue(TASK);
  reqs.getRequestCounts.mockResolvedValue({ pending: 0, approved: 0, in_progress: 0, completed: 0 });
  reqs.listRequests.mockResolvedValue({ requests: [], total: 0 });
  reqs.getActiveOnboardings.mockResolvedValue([]);
});

type Call = () => request.Test;
interface Case { name: string; status: number; code?: string; call: Call }

const ONBOARD = { email: 'new@example.com', first_name: 'New', last_name: 'Person', template_id: 't1' };
const OFFBOARD = { person_id: 'u-2', template_id: 't1' };

/** [verb, path, permission ('none' = any signed-in person), body] */
const ROUTES: Array<[string, string, string, object?]> = [
  ['post', `${L}/onboard`, 'write', ONBOARD],
  ['post', `${L}/offboard`, 'write', OFFBOARD],
  ['get', `${L}/scheduled-actions`, 'lifecycle:read'],
  ['get', `${L}/scheduled-actions/pending-approval`, 'lifecycle:read'],
  ['get', `${L}/scheduled-actions/a1`, 'lifecycle:read'],
  ['put', `${L}/scheduled-actions/a1`, 'write', { scheduled_for: '2027-01-04T09:00:00Z' }],
  ['post', `${L}/scheduled-actions/a1/approve`, 'write', {}],
  ['post', `${L}/scheduled-actions/a1/reject`, 'write', { reason: 'No.' }],
  ['delete', `${L}/scheduled-actions/a1`, 'write', {}],
  ['get', `${L}/logs`, 'lifecycle:read'],
  ['get', `${L}/logs/errors`, 'lifecycle:read'],
  ['get', `${L}/actions/a1/summary`, 'lifecycle:read'],
  ['get', `${L}/tasks`, 'lifecycle:read'],
  ['get', `${L}/tasks/my`, 'none'],
  ['get', `${L}/tasks/counts`, 'lifecycle:read'],
  ['get', `${L}/tasks/overdue`, 'lifecycle:read'],
  ['get', `${L}/tasks/k1`, 'none'],
  ['post', `${L}/tasks/k1/complete`, 'none', {}],
  ['post', `${L}/tasks/k1/skip`, 'none', {}],
  ['post', `${L}/tasks/k1/start`, 'none', {}],
  ['get', `${L}/dashboard/metrics`, 'lifecycle:read'],
  ['get', `${L}/dashboard/active-onboardings`, 'lifecycle:read'],
  ['get', `${L}/dashboard/attention`, 'lifecycle:read'],
  ['get', `${L}/dashboard/manager`, 'none'],
  ['get', `${L}/dashboard/team-onboardings`, 'none'],
  ['get', `${L}/dashboard`, 'lifecycle:read'],
];

const send = (verb: string, path: string, as?: string, body?: object) => {
  const r = (http() as any)[verb](path);
  if (as) r.set('x-as', as);
  if (body) r.send(body);
  return r as request.Test;
};

/**
 * Who is refused, and with which status, on every moved route. A reader holds
 * only lifecycle:read; a member holds nothing, and reaches a task only when it
 * is assigned to them.
 */
const REFUSALS: Case[] = ROUTES.flatMap(([verb, path, perm, body]) => {
  const out: Case[] = [{ name: `${verb} ${path}: no session`, status: 401, call: () => send(verb, path, undefined, body) }];
  if (perm === 'write') out.push({ name: `${verb} ${path}: reader`, status: 403, code: 'forbidden', call: () => send(verb, path, 'reader', body) });
  if (perm === 'lifecycle:read') out.push({ name: `${verb} ${path}: member`, status: 403, code: 'forbidden', call: () => send(verb, path, 'member', body) });
  if (perm === 'none') out.push({ name: `${verb} ${path}: member`, status: 200, call: () => send(verb, path, 'member', body) });
  return out;
});

const stateError = (code: 'task_not_found' | 'invalid_state', message: string, status?: string) =>
  new LifecycleStepStateError(code, message, status);

/** The statuses each route answered on main, for the same calls. */
const OUTCOMES: Case[] = [
  // Runs
  { name: 'onboard from a template', status: 201, call: () => send('post', `${L}/onboard`, 'admin', ONBOARD) },
  { name: 'onboard without a template', status: 201, call: () => send('post', `${L}/onboard`, 'admin', { ...ONBOARD, template_id: undefined }) },
  { name: 'onboard, a step failed', status: 207, call: () => { on.executeFromTemplate.mockResolvedValue(PARTIAL); return send('post', `${L}/onboard`, 'admin', ONBOARD); } },
  { name: 'onboard, fields missing', status: 400, code: 'invalid_request', call: () => send('post', `${L}/onboard`, 'admin', { email: 'x@example.com' }) },
  { name: 'onboard, bad date', status: 400, code: 'invalid_request', call: () => send('post', `${L}/onboard`, 'admin', { ...ONBOARD, scheduled_for: 'soon' }) },
  { name: 'onboard, scheduled', status: 201, call: () => send('post', `${L}/onboard`, 'admin', { ...ONBOARD, scheduled_for: '2027-01-04T09:00:00Z' }) },
  { name: 'onboard, no organization', status: 401, code: 'unauthorized', call: () => send('post', `${L}/onboard`, 'noorg', ONBOARD) },
  { name: 'onboard fails', status: 500, code: 'internal_error', call: () => { on.executeFromTemplate.mockRejectedValue(new Error('relation "x" does not exist')); return send('post', `${L}/onboard`, 'admin', ONBOARD); } },
  { name: 'offboard from a template', status: 200, call: () => send('post', `${L}/offboard`, 'admin', OFFBOARD) },
  { name: 'offboard, a step failed', status: 207, call: () => { off.executeFromTemplate.mockResolvedValue(PARTIAL); return send('post', `${L}/offboard`, 'admin', OFFBOARD); } },
  { name: 'offboard, raw config', status: 200, call: () => send('post', `${L}/offboard`, 'admin', { config: { person_email: 'pat@example.com' } }) },
  { name: 'offboard, raw config without an address', status: 400, code: 'invalid_request', call: () => send('post', `${L}/offboard`, 'admin', { config: { drive_action: 'keep' } }) },
  { name: 'offboard, no user', status: 400, code: 'invalid_request', call: () => send('post', `${L}/offboard`, 'admin', { template_id: 't1' }) },
  { name: 'offboard, no template', status: 400, code: 'invalid_request', call: () => send('post', `${L}/offboard`, 'admin', { person_id: 'u-2' }) },
  { name: 'offboard, bad date', status: 400, code: 'invalid_request', call: () => send('post', `${L}/offboard`, 'admin', { ...OFFBOARD, scheduled_for: 'soon' }) },
  { name: 'offboard, scheduled', status: 201, call: () => send('post', `${L}/offboard`, 'admin', { ...OFFBOARD, scheduled_for: '2027-01-04T09:00:00Z' }) },
  { name: 'offboard, two different people named', status: 400, code: 'target_mismatch', call: () => send('post', `${L}/offboard`, 'admin', { person_id: 'u-2', config: { person_email: 'sam@example.com' } }) },
  { name: 'offboard, target rule: owner only', status: 403, code: 'owner_only', call: () => { checkTarget.mockResolvedValue({ ok: false, status: 403, code: 'owner_only', error: 'Only an owner can do this to an owner.' }); return send('post', `${L}/offboard`, 'admin', OFFBOARD); } },
  { name: 'offboard, target rule: last admin', status: 409, code: 'last_admin', call: () => { checkTarget.mockResolvedValue({ ok: false, status: 409, code: 'last_admin', error: 'This is the last administrator.' }); return send('post', `${L}/offboard`, 'admin', OFFBOARD); } },
  { name: 'offboard, target rule: not found', status: 404, code: 'not_found', call: () => { checkTarget.mockResolvedValue({ ok: false, status: 404, code: 'not_found', error: 'No such person.' }); return send('post', `${L}/offboard`, 'admin', OFFBOARD); } },
  { name: 'offboard, no organization', status: 401, code: 'unauthorized', call: () => send('post', `${L}/offboard`, 'noorg', OFFBOARD) },
  { name: 'offboard fails', status: 500, code: 'internal_error', call: () => { off.executeFromTemplate.mockRejectedValue(new Error('connection terminated')); return send('post', `${L}/offboard`, 'admin', OFFBOARD); } },
  // Scheduled actions
  { name: 'scheduled actions', status: 200, call: () => send('get', `${L}/scheduled-actions`, 'reader') },
  { name: 'scheduled actions, no organization', status: 401, code: 'unauthorized', call: () => send('get', `${L}/scheduled-actions`, 'noorg') },
  { name: 'scheduled actions fail', status: 500, code: 'internal_error', call: () => { sched.getActions.mockRejectedValue(new Error('relation "x" does not exist')); return send('get', `${L}/scheduled-actions`, 'reader'); } },
  { name: 'pending approval', status: 200, call: () => send('get', `${L}/scheduled-actions/pending-approval`, 'reader') },
  { name: 'scheduled action', status: 200, call: () => send('get', `${L}/scheduled-actions/a1`, 'reader') },
  { name: 'scheduled action, missing', status: 404, code: 'not_found', call: () => { sched.getAction.mockResolvedValue(null); return send('get', `${L}/scheduled-actions/zz`, 'reader'); } },
  { name: 'change scheduled action', status: 200, call: () => send('put', `${L}/scheduled-actions/a1`, 'admin', {}) },
  { name: 'change scheduled action, missing', status: 404, code: 'not_found', call: () => { sched.updateAction.mockResolvedValue(null); return send('put', `${L}/scheduled-actions/zz`, 'admin', {}); } },
  { name: 'change scheduled action, not pending', status: 500, code: 'invalid_state', call: () => { sched.updateAction.mockRejectedValue(stateError('invalid_state', 'Can only update pending actions', 'completed')); return send('put', `${L}/scheduled-actions/a1`, 'admin', {}); } },
  { name: 'change scheduled action fails', status: 500, code: 'internal_error', call: () => { sched.updateAction.mockRejectedValue(new Error('duplicate key value')); return send('put', `${L}/scheduled-actions/a1`, 'admin', {}); } },
  { name: 'approve scheduled action', status: 200, call: () => send('post', `${L}/scheduled-actions/a1/approve`, 'admin', {}) },
  { name: 'approve scheduled action, missing', status: 404, code: 'not_found', call: () => { sched.approveAction.mockResolvedValue(null); return send('post', `${L}/scheduled-actions/zz/approve`, 'admin', {}); } },
  { name: 'approve scheduled action, not pending', status: 400, code: 'invalid_state', call: () => { sched.approveAction.mockRejectedValue(stateError('invalid_state', 'Can only approve pending actions', 'cancelled')); return send('post', `${L}/scheduled-actions/a1/approve`, 'admin', {}); } },
  { name: 'approve scheduled action fails', status: 400, code: 'step_failed', call: () => { sched.approveAction.mockRejectedValue(new Error('connection terminated')); return send('post', `${L}/scheduled-actions/a1/approve`, 'admin', {}); } },
  { name: 'reject scheduled action', status: 200, call: () => send('post', `${L}/scheduled-actions/a1/reject`, 'admin', { reason: 'No.' }) },
  { name: 'reject scheduled action, no reason', status: 400, code: 'invalid_request', call: () => send('post', `${L}/scheduled-actions/a1/reject`, 'admin', {}) },
  { name: 'reject scheduled action, missing', status: 404, code: 'not_found', call: () => { sched.rejectAction.mockResolvedValue(null); return send('post', `${L}/scheduled-actions/zz/reject`, 'admin', { reason: 'No.' }); } },
  { name: 'reject scheduled action, not pending', status: 400, code: 'invalid_state', call: () => { sched.rejectAction.mockRejectedValue(stateError('invalid_state', 'Can only reject pending actions', 'completed')); return send('post', `${L}/scheduled-actions/a1/reject`, 'admin', { reason: 'No.' }); } },
  { name: 'cancel scheduled action', status: 200, call: () => send('delete', `${L}/scheduled-actions/a1`, 'admin', {}) },
  { name: 'cancel scheduled action, missing', status: 404, code: 'not_found', call: () => { sched.cancelAction.mockResolvedValue(null); return send('delete', `${L}/scheduled-actions/zz`, 'admin', {}); } },
  { name: 'cancel scheduled action, not pending', status: 400, code: 'invalid_state', call: () => { sched.cancelAction.mockRejectedValue(stateError('invalid_state', 'Can only cancel pending actions', 'completed')); return send('delete', `${L}/scheduled-actions/a1`, 'admin', {}); } },
  // Logs and the summary
  { name: 'activity feed', status: 200, call: () => send('get', `${L}/logs`, 'reader') },
  { name: 'logs of an action', status: 200, call: () => send('get', `${L}/logs?action_id=a1`, 'reader') },
  { name: 'logs of a person', status: 200, call: () => send('get', `${L}/logs?person_id=u-2`, 'reader') },
  { name: 'logs, no organization', status: 401, code: 'unauthorized', call: () => send('get', `${L}/logs`, 'noorg') },
  { name: 'logs fail', status: 500, code: 'internal_error', call: () => { logs.getActivityFeed.mockRejectedValue(new Error('relation "x" does not exist')); return send('get', `${L}/logs`, 'reader'); } },
  { name: 'recent errors', status: 200, call: () => send('get', `${L}/logs/errors`, 'reader') },
  { name: 'action summary', status: 200, call: () => send('get', `${L}/actions/a1/summary`, 'reader') },
  { name: 'action summary, missing', status: 404, code: 'not_found', call: () => { logs.getActionSummary.mockResolvedValue(null); return send('get', `${L}/actions/zz/summary`, 'reader'); } },
  // Tasks
  { name: 'tasks', status: 200, call: () => send('get', `${L}/tasks?request_id=r1`, 'reader') },
  { name: 'tasks fail', status: 500, code: 'internal_error', call: () => { tasks.listTasks.mockRejectedValue(new Error('duplicate key value')); return send('get', `${L}/tasks`, 'reader'); } },
  { name: 'my tasks', status: 200, call: () => send('get', `${L}/tasks/my?status=pending,in_progress`, 'member') },
  { name: 'my tasks, no organization', status: 401, code: 'unauthorized', call: () => send('get', `${L}/tasks/my`, 'noorg') },
  { name: 'task counts', status: 200, call: () => send('get', `${L}/tasks/counts`, 'reader') },
  { name: 'overdue tasks', status: 200, call: () => send('get', `${L}/tasks/overdue`, 'reader') },
  { name: 'task, assigned to someone else', status: 404, code: 'not_found', call: () => { tasks.getTask.mockResolvedValue({ ...TASK, assignee_id: 'u-other' }); return send('get', `${L}/tasks/k1`, 'member'); } },
  { name: 'task, missing', status: 404, code: 'not_found', call: () => { tasks.getTask.mockResolvedValue(null); return send('get', `${L}/tasks/zz`, 'reader'); } },
  { name: 'task, no organization', status: 401, code: 'unauthorized', call: () => send('get', `${L}/tasks/k1`, 'noorg') },
  { name: 'complete task as an admin', status: 200, call: () => send('post', `${L}/tasks/k1/complete`, 'admin', {}) },
  { name: 'complete task, reader not assigned', status: 404, code: 'not_found', call: () => { tasks.getTask.mockResolvedValue({ ...TASK, assignee_id: 'u-other' }); return send('post', `${L}/tasks/k1/complete`, 'reader', {}); } },
  { name: 'complete task, already done', status: 400, code: 'invalid_state', call: () => { tasks.completeTask.mockRejectedValue(stateError('invalid_state', 'Task is already completed', 'completed')); return send('post', `${L}/tasks/k1/complete`, 'admin', {}); } },
  { name: 'complete task, gone meanwhile', status: 400, code: 'task_not_found', call: () => { tasks.completeTask.mockRejectedValue(stateError('task_not_found', 'Task not found')); return send('post', `${L}/tasks/k1/complete`, 'admin', {}); } },
  { name: 'complete task fails', status: 400, code: 'step_failed', call: () => { tasks.completeTask.mockRejectedValue(new Error('connection terminated')); return send('post', `${L}/tasks/k1/complete`, 'admin', {}); } },
  { name: 'skip task', status: 200, call: () => send('post', `${L}/tasks/k1/skip`, 'admin', {}) },
  { name: 'skip task, finished', status: 400, code: 'invalid_state', call: () => { tasks.skipTask.mockRejectedValue(stateError('invalid_state', 'Cannot skip task with status: skipped', 'skipped')); return send('post', `${L}/tasks/k1/skip`, 'admin', {}); } },
  { name: 'start task', status: 200, call: () => send('post', `${L}/tasks/k1/start`, 'admin', {}) },
  { name: 'start task, not pending', status: 404, code: 'not_found', call: () => { tasks.startTask.mockResolvedValue(null); return send('post', `${L}/tasks/k1/start`, 'admin', {}); } },
  // Dashboards
  { name: 'dashboard metrics', status: 200, call: () => send('get', `${L}/dashboard/metrics`, 'reader') },
  { name: 'dashboard metrics, no organization', status: 401, code: 'unauthorized', call: () => send('get', `${L}/dashboard/metrics`, 'noorg') },
  { name: 'dashboard metrics fail', status: 500, code: 'internal_error', call: () => { reqs.getRequestCounts.mockRejectedValue(new Error('relation "x" does not exist')); return send('get', `${L}/dashboard/metrics`, 'reader'); } },
  { name: 'active onboardings', status: 200, call: () => send('get', `${L}/dashboard/active-onboardings`, 'reader') },
  { name: 'attention', status: 200, call: () => send('get', `${L}/dashboard/attention`, 'reader') },
  { name: 'manager dashboard', status: 200, call: () => send('get', `${L}/dashboard/manager`, 'member') },
  { name: 'manager dashboard, no organization', status: 401, code: 'unauthorized', call: () => send('get', `${L}/dashboard/manager`, 'noorg') },
  { name: 'team onboardings', status: 200, call: () => send('get', `${L}/dashboard/team-onboardings`, 'member') },
  { name: 'lifecycle dashboard', status: 200, call: () => send('get', `${L}/dashboard`, 'reader') },
  { name: 'lifecycle dashboard fails', status: 500, code: 'internal_error', call: () => { reqs.getActiveOnboardings.mockRejectedValue(new Error('connection terminated')); return send('get', `${L}/dashboard`, 'reader'); } },
];

const ALL = [...REFUSALS, ...OUTCOMES];

describe('lifecycle runs, scheduled actions, logs, tasks and dashboards: statuses (the same before and after the move)', () => {
  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });
});

describe('lifecycle runs, scheduled actions, logs, tasks and dashboards: core reply shapes', () => {
  it.each(ALL.filter((c) => c.status >= 400).map((c) => [c.name, c] as const))('%s: core error body', async (_n, c) => {
    const res = await c.call();
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(Object.keys(res.body)).toEqual(['error']);
    if (c.code) expect(res.body.error.code).toBe(c.code);
  });

  it('no 500 or step failure carries the caught error text', async () => {
    const texts = ['relation "x" does not exist', 'duplicate key value', 'connection terminated'];
    for (const c of OUTCOMES.filter((o) => o.code === 'internal_error' || o.code === 'step_failed')) {
      const body = JSON.stringify((await c.call()).body);
      for (const t of texts) expect([c.name, body.includes(t)]).toEqual([c.name, false]);
    }
  });

  it('a run answers { data } with succeeded, the steps and the reasons; 207 when not clean', async () => {
    const clean = await send('post', `${L}/onboard`, 'admin', ONBOARD);
    expect(clean.body).toEqual({
      data: {
        succeeded: true, person_id: 'p1', google_workspace_id: 'g1', welcome_email: CLEAN.welcomeEmail,
        steps_completed: ['create_account'], steps_failed: [], steps_skipped: [], errors: [],
      },
    });
    off.executeFromTemplate.mockResolvedValue(PARTIAL);
    const partial = await send('post', `${L}/offboard`, 'admin', OFFBOARD);
    expect([partial.status, partial.body]).toEqual([207, {
      data: { succeeded: false, steps_completed: ['suspend_account'], steps_failed: ['transfer_drive'], steps_skipped: [], errors: ['Drive transfer failed'] },
    }]);
    const scheduled = await send('post', `${L}/offboard`, 'admin', { ...OFFBOARD, scheduled_for: '2027-01-04T09:00:00Z' });
    expect(scheduled.body).toEqual({ data: ACTION });
  });

  it('the offboard target rule is asked of every person named, and its refusal is the shared one', async () => {
    checkTarget.mockResolvedValue({ ok: false, status: 403, code: 'owner_only', error: 'Only an owner can do this to an owner.' });
    const res = await send('post', `${L}/offboard`, 'admin', OFFBOARD);
    expect(res.body).toEqual({ error: { code: 'owner_only', message: 'Only an owner can do this to an owner.' } });
    expect(off.executeFromTemplate).not.toHaveBeenCalled();

    checkTarget.mockReset().mockImplementation(async (_a: string, t: string) => ({ ok: true, personId: `p:${t}` }));
    await send('post', `${L}/offboard`, 'admin', { person_id: 'u-2', config: { person_email: 'sam@example.com' } });
    expect(checkTarget.mock.calls.map((c) => c[1])).toEqual(['u-2', 'sam@example.com']);
    expect(off.executeOffboardingFromConfig).not.toHaveBeenCalled();
  });

  it('lists are pages: { data, next_cursor }, one row more asked of the database, cursor followed', async () => {
    const paged: Array<[string, any, string, (rows: any[]) => void, number]> = [
      [`${L}/scheduled-actions`, sched.getActions, 'reader', (r) => sched.getActions.mockResolvedValue({ actions: r, total: 99 }), 50],
      [`${L}/logs?person_id=u-2`, logs.getLogsForUser, 'reader', (r) => logs.getLogsForUser.mockResolvedValue({ logs: r, total: 99 }), 50],
      [`${L}/logs`, logs.getActivityFeed, 'reader', (r) => logs.getActivityFeed.mockResolvedValue({ items: r, total: 99 }), 50],
      [`${L}/tasks`, tasks.listTasks, 'reader', (r) => tasks.listTasks.mockResolvedValue({ tasks: r, total: 99 }), 50],
      [`${L}/tasks/my`, tasks.getMyTasks, 'member', (r) => tasks.getMyTasks.mockResolvedValue({ tasks: r, total: 99 }), 50],
      [`${L}/dashboard/team-onboardings`, reqs.listRequests, 'member', (r) => reqs.listRequests.mockResolvedValue({ requests: r, total: 99 }), 20],
    ];
    for (const [path, mock, as, give, defaultLimit] of paged) {
      give([{ id: 'x1' }, { id: 'x2' }]);
      const sep = path.includes('?') ? '&' : '?';
      const first = await send('get', `${path}${sep}limit=1`, as);
      expect([path, Object.keys(first.body).sort()]).toEqual([path, ['data', 'next_cursor']]);
      expect([path, first.body.data.length]).toEqual([path, 1]);
      expect(typeof first.body.next_cursor).toBe('string');
      expect(JSON.stringify(mock.mock.lastCall)).toContain('"limit":2');
      await send('get', `${path}${sep}limit=1&cursor=${first.body.next_cursor}`, as);
      expect([path, JSON.stringify(mock.mock.lastCall)]).toEqual([path, expect.stringContaining('"offset":1')]);
      await send('get', path, as);
      expect([path, JSON.stringify(mock.mock.lastCall)]).toEqual([path, expect.stringContaining(`"limit":${defaultLimit + 1}`)]);
      for (const bad of ['limit=0', 'limit=501', 'limit=x', 'cursor=bogus']) {
        const res = await send('get', `${path}${sep}${bad}`, as);
        expect([path, bad, res.status, res.body.error?.code]).toEqual([path, bad, 400, 'invalid_request']);
      }
    }
    logs.getRecentErrors.mockResolvedValue([LOG, LOG]);
    const errors = await send('get', `${L}/logs/errors?limit=1`, 'reader');
    expect(logs.getRecentErrors).toHaveBeenLastCalledWith('org-1', 2, 0);
    expect(errors.body.data).toHaveLength(1);
    await send('get', `${L}/logs/errors`, 'reader');
    expect(logs.getRecentErrors).toHaveBeenLastCalledWith('org-1', 11, 0);
  });

  it('lists held in memory page too: pending approval, overdue tasks, the logs of one action', async () => {
    sched.getActionsPendingApproval.mockResolvedValue([ACTION, { ...ACTION, id: 'a2' }]);
    tasks.getOverdueTasks.mockResolvedValue([TASK, { ...TASK, id: 'k2' }]);
    logs.getLogsForAction.mockResolvedValue([LOG, { id: 'l2' }]);
    for (const path of [`${L}/scheduled-actions/pending-approval?limit=1`, `${L}/tasks/overdue?limit=1`, `${L}/logs?action_id=a1&limit=1`]) {
      const first = await send('get', path, 'reader');
      expect([path, first.body.data.length, typeof first.body.next_cursor]).toEqual([path, 1, 'string']);
      const second = await send('get', `${path}&cursor=${first.body.next_cursor}`, 'reader');
      expect([path, second.body.data.length, second.body.next_cursor]).toEqual([path, 1, null]);
    }
  });

  it('a single item, a step and a dashboard answer { data } alone', async () => {
    for (const [verb, path, as, body] of [
      ['get', `${L}/scheduled-actions/a1`, 'reader'],
      ['put', `${L}/scheduled-actions/a1`, 'admin', {}],
      ['post', `${L}/scheduled-actions/a1/approve`, 'admin', {}],
      ['post', `${L}/scheduled-actions/a1/reject`, 'admin', { reason: 'No.' }],
      ['delete', `${L}/scheduled-actions/a1`, 'admin', {}],
      ['get', `${L}/actions/a1/summary`, 'reader'],
      ['get', `${L}/tasks/counts`, 'reader'],
      ['get', `${L}/tasks/k1`, 'member'],
      ['post', `${L}/tasks/k1/complete`, 'member', {}],
      ['post', `${L}/tasks/k1/skip`, 'member', {}],
      ['post', `${L}/tasks/k1/start`, 'member', {}],
      ['get', `${L}/dashboard/metrics`, 'reader'],
      ['get', `${L}/dashboard/active-onboardings`, 'reader'],
      ['get', `${L}/dashboard/attention`, 'reader'],
      ['get', `${L}/dashboard/manager`, 'member'],
      ['get', `${L}/dashboard`, 'reader'],
    ] as const) {
      const res = await send(verb, path, as, body as object | undefined);
      expect([verb, path, Object.keys(res.body)]).toEqual([verb, path, ['data']]);
    }
    expect((await send('get', `${L}/dashboard/active-onboardings`, 'reader')).body).toEqual({ data: { onboardings: [] } });
    expect((await send('get', `${L}/dashboard/attention`, 'reader')).body).toEqual({ data: { items: [] } });
  });

  it('a step in the wrong state names the status in details', async () => {
    sched.approveAction.mockRejectedValue(stateError('invalid_state', 'Can only approve pending actions', 'cancelled'));
    const res = await send('post', `${L}/scheduled-actions/a1/approve`, 'admin', {});
    expect(res.body.error).toEqual({ code: 'invalid_state', message: 'Can only approve pending actions', details: { status: 'cancelled' } });
  });

  it('my tasks take a comma list of statuses, and one status is a list too (the service compares with = ANY)', async () => {
    await send('get', `${L}/tasks/my?status=pending,in_progress`, 'member');
    expect(tasks.getMyTasks).toHaveBeenLastCalledWith('org-1', 'u-member', expect.objectContaining({ status: ['pending', 'in_progress'] }));
    await send('get', `${L}/tasks/my?status=completed`, 'member');
    expect(tasks.getMyTasks).toHaveBeenLastCalledWith('org-1', 'u-member', expect.objectContaining({ status: ['completed'] }));
    await send('get', `${L}/tasks/my`, 'member');
    expect(tasks.getMyTasks).toHaveBeenLastCalledWith('org-1', 'u-member', expect.objectContaining({ status: undefined }));
  });

  it('a status that is not a task status is 400 invalid_status, before the database is asked', async () => {
    tasks.getMyTasks.mockClear();
    for (const q of ['status=finished', 'status=pending,%7Bpending,completed%7D', 'status[a]=b']) {
      const res = await send('get', `${L}/tasks/my?${q}`, 'member');
      expect([q, res.status, res.body.error?.code]).toEqual([q, 400, 'invalid_status']);
    }
    expect(tasks.getMyTasks).not.toHaveBeenCalled();
  });

  it('by-id reads of scheduled actions, logs and summaries are asked within the session organization', async () => {
    await send('get', `${L}/scheduled-actions/a1`, 'reader');
    expect(sched.getAction).toHaveBeenLastCalledWith('a1', 'org-1');
    await send('put', `${L}/scheduled-actions/a1`, 'admin', {});
    expect(sched.updateAction).toHaveBeenLastCalledWith('a1', {}, 'org-1');
    await send('post', `${L}/scheduled-actions/a1/approve`, 'admin', { notes: 'ok' });
    expect(sched.approveAction).toHaveBeenLastCalledWith('a1', 'u-admin', 'ok', 'org-1');
    await send('post', `${L}/scheduled-actions/a1/reject`, 'admin', { reason: 'No.' });
    expect(sched.rejectAction).toHaveBeenLastCalledWith('a1', 'u-admin', 'No.', 'org-1');
    await send('delete', `${L}/scheduled-actions/a1`, 'admin', {});
    expect(sched.cancelAction).toHaveBeenLastCalledWith('a1', 'u-admin', undefined, 'org-1');
    await send('get', `${L}/logs?action_id=a1`, 'reader');
    expect(logs.getLogsForAction).toHaveBeenLastCalledWith('a1', 'org-1');
    await send('get', `${L}/actions/a1/summary`, 'reader');
    expect(logs.getActionSummary).toHaveBeenLastCalledWith('a1', 'org-1');
  });

  it('a session with no organization is refused 401 on the by-id scheduled-action routes and the summary (they read without one)', async () => {
    for (const [verb, path, body] of [
      ['get', `${L}/scheduled-actions/a1`],
      ['put', `${L}/scheduled-actions/a1`, {}],
      ['post', `${L}/scheduled-actions/a1/approve`, {}],
      ['post', `${L}/scheduled-actions/a1/reject`, { reason: 'No.' }],
      ['delete', `${L}/scheduled-actions/a1`, {}],
      ['get', `${L}/actions/a1/summary`],
    ] as const) {
      const res = await send(verb, path, 'noorg', body as object | undefined);
      expect([verb, path, res.status, res.body.error?.code]).toEqual([verb, path, 401, 'unauthorized']);
    }
    for (const f of [sched.getAction, sched.updateAction, sched.approveAction, sched.rejectAction, sched.cancelAction, logs.getActionSummary]) {
      expect(f).not.toHaveBeenCalled();
    }
  });
});
