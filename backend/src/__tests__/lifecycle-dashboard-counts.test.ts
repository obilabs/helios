/**
 * The HR dashboard counts approved requests as active onboardings, and does
 * not show an invented average.
 *
 * On a real tenant (2026-12-01) Requests showed two approved onboardings with
 * tasks while the HR dashboard said 0 active, because it counted only
 * `in_progress`; and "14 avg. days to complete" was a fixed placeholder.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const getRequestCounts = jest.fn<(org: string) => Promise<any>>();
const listRequests = jest.fn<(org: string, opts: any) => Promise<any>>();
const getTaskCounts = jest.fn<(...a: any[]) => Promise<any>>();
const getOverdueTasks = jest.fn<(...a: any[]) => Promise<any[]>>();
const listTasks = jest.fn<(...a: any[]) => Promise<any>>();
const getMyTasks = jest.fn<(...a: any[]) => Promise<any>>();

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'u1', organizationId: 'org-1', role: 'admin', permissions: ['admin:full'] }; next(); },
}));
jest.unstable_mockModule('../services/user-onboarding.service.js', () => ({ userOnboardingService: {} }));
jest.unstable_mockModule('../services/user-offboarding.service.js', () => ({ userOffboardingService: {} }));
jest.unstable_mockModule('../services/scheduled-action.service.js', () => ({ scheduledActionService: {} }));
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({ lifecycleLogService: {} }));
jest.unstable_mockModule('../services/timeline-generator.service.js', () => ({ timelineGeneratorService: {} }));
jest.unstable_mockModule('../services/lifecycle-request.service.js', () => ({ lifecycleRequestService: { getRequestCounts, listRequests, getActiveOnboardings: async () => [{ id: 'r1' }] } }));
jest.unstable_mockModule('../services/lifecycle-task.service.js', () => ({ lifecycleTaskService: { getTaskCounts, getOverdueTasks, listTasks, getTasksForRequest: listTasks, getMyTasks } }));

const { default: lifecycleRoutes } = await import('../routes/lifecycle.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/lifecycle', lifecycleRoutes);
  return a;
}

beforeEach(() => {
  getRequestCounts.mockReset().mockImplementation(async (_org: string, type?: string) =>
    type === 'onboard'
      ? { pending: 0, approved: 2, in_progress: 1, completed: 0 }
      : { pending: 0, approved: 3, in_progress: 1, completed: 0 } // includes an approved offboarding
  );
  getTaskCounts.mockReset().mockResolvedValue({ pending: 1, in_progress: 0 });
  getOverdueTasks.mockReset().mockResolvedValue([]);
  listRequests.mockReset().mockResolvedValue({ requests: [], total: 0 });
  listTasks.mockReset().mockResolvedValue({ tasks: [], total: 0 });
  getMyTasks.mockReset().mockResolvedValue({ tasks: [], total: 0 });
});

describe('HR dashboard', () => {
  it('counts approved and in-progress onboardings (not offboardings) as active', async () => {
    const res = await request(app()).get('/api/v1/lifecycle/dashboard/metrics');
    expect(res.status).toBe(200);
    expect(res.body.data.active_onboardings).toBe(3);
  });

  it('sends no average until one is measured', async () => {
    const res = await request(app()).get('/api/v1/lifecycle/dashboard/metrics');
    expect(res.body.data.avg_onboarding_days).toBeNull();
  });

  it('lists approved and in-progress onboardings as active', async () => {
    await request(app()).get('/api/v1/lifecycle/dashboard/active-onboardings');
    expect(listRequests).toHaveBeenCalledWith('org-1', expect.objectContaining({ status: ['approved', 'in_progress'], request_type: 'onboard' }));
  });
});

describe('Manager dashboard', () => {
  it('shows progress counted from the tasks, as the HR dashboard does (it showed 0% for 1 of 3 done)', async () => {
    listRequests.mockResolvedValue({ requests: [{ id: 'r1', first_name: 'Zoe', last_name: 'Park', progress_percentage: 0 }], total: 1 });
    listTasks.mockResolvedValue({ tasks: [{ status: 'completed' }, { status: 'pending' }, { status: 'pending' }], total: 3 });
    const res = await request(app()).get('/api/v1/lifecycle/dashboard/manager');
    expect(res.status).toBe(200);
    expect(res.body.data.team_onboardings.items[0].progress_percentage).toBe(33);
  });
});

describe('the fields each dashboard sends', () => {
  const read = async (path: string) => (await request(app()).get(`/api/v1/lifecycle/dashboard${path}`)).body.data;
  beforeEach(() => {
    getRequestCounts.mockReset().mockResolvedValue({ pending: 7, approved: 2, in_progress: 1 });
    getTaskCounts.mockReset().mockResolvedValue({ pending: 3, in_progress: 1 });
    getOverdueTasks.mockReset().mockResolvedValue([{ id: 'k0' }, { id: 'k1' }]);
    listRequests.mockReset().mockResolvedValue({ requests: [{ id: 'r1', first_name: 'Zoe', last_name: 'Park', start_date: '2099-01-01' }], total: 1 });
    listTasks.mockReset().mockResolvedValue({ tasks: [{ status: 'completed' }, { status: 'pending', due_date: '2020-01-01' }], total: 2 });
    getMyTasks.mockReset().mockResolvedValue({ tasks: [{ id: 'k2', status: 'pending', due_date: '2020-01-01' }, { id: 'k3', status: 'in_progress' }], total: 2 });
  });

  it('/dashboard', async () => {
    expect(await read('')).toEqual({ requests: { pending: 7, approved: 2, in_progress: 1 }, active_onboardings: [{ id: 'r1' }], tasks: { pending: 3, in_progress: 1 }, overdue_tasks: [{ id: 'k0' }, { id: 'k1' }] });
  });

  it('/dashboard/metrics', async () => {
    expect(await read('/metrics')).toEqual({ pending_requests: 7, active_onboardings: 3, overdue_tasks_count: 2, my_tasks_count: 4, completed_this_month: expect.any(Number), avg_onboarding_days: null });
  });

  it('/dashboard/active-onboardings', async () => {
    expect((await read('/active-onboardings')).onboardings[0]).toMatchObject({ total_tasks: 2, completed_tasks: 1, overdue_tasks: 1, progress_percentage: 50, status: 'overdue' });
  });

  it('/dashboard/manager', async () => {
    const data = await read('/manager');
    expect(Object.keys(data).sort()).toEqual(['metrics', 'my_tasks', 'team_onboardings', 'upcoming_starts']);
    expect(data.metrics).toEqual({ team_onboardings_count: 1, my_pending_tasks_count: 1, my_in_progress_tasks_count: 1, overdue_tasks_count: expect.any(Number), upcoming_starts_count: expect.any(Number) });
  });
});
