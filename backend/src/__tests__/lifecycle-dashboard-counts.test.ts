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
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'u1', organizationId: 'org-1', role: 'admin' }; next(); },
  requireAdmin: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/user-onboarding.service.js', () => ({ userOnboardingService: {} }));
jest.unstable_mockModule('../services/user-offboarding.service.js', () => ({ userOffboardingService: {} }));
jest.unstable_mockModule('../services/scheduled-action.service.js', () => ({ scheduledActionService: {} }));
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({ lifecycleLogService: {} }));
jest.unstable_mockModule('../services/timeline-generator.service.js', () => ({ timelineGeneratorService: {} }));
jest.unstable_mockModule('../services/lifecycle-request.service.js', () => ({ lifecycleRequestService: { getRequestCounts, listRequests } }));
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
    expect(res.body.data.activeOnboardings).toBe(3);
  });

  it('sends no average until one is measured', async () => {
    const res = await request(app()).get('/api/v1/lifecycle/dashboard/metrics');
    expect(res.body.data.avgOnboardingDays).toBeNull();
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
    expect(res.body.data.teamOnboardings.items[0].progress_percentage).toBe(33);
  });
});
