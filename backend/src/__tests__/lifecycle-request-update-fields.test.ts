/**
 * Updating a lifecycle request sets only known columns. A body key that is
 * not an updatable field is refused 400 `invalid_field` and never reaches
 * SQL; known fields are written as before.
 *
 * The services are mocked here; lifecycle-request-update-sql.test.ts reads
 * the SQL the service builds.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';

const updateRequest = jest.fn<(...a: any[]) => Promise<any>>();

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'u-admin', organizationId: 'org-1', role: 'admin', permissions: ['admin:full'] };
    next();
  },
}));
jest.unstable_mockModule('../services/user-onboarding.service.js', () => ({ userOnboardingService: {} }));
jest.unstable_mockModule('../services/user-offboarding.service.js', () => ({ userOffboardingService: {} }));
jest.unstable_mockModule('../services/scheduled-action.service.js', () => ({ scheduledActionService: {} }));
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({ lifecycleLogService: {} }));
jest.unstable_mockModule('../services/timeline-generator.service.js', () => ({ timelineGeneratorService: {} }));
jest.unstable_mockModule('../services/lifecycle-request.service.js', () => ({ lifecycleRequestService: { updateRequest } }));
jest.unstable_mockModule('../services/lifecycle-task.service.js', () => ({ lifecycleTaskService: {} }));

const { default: lifecycleRoutes } = await import('../routes/lifecycle.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/lifecycle', lifecycleRoutes);
  return a;
}

beforeEach(() => {
  updateRequest.mockReset().mockResolvedValue({ id: 'r1', job_title_name: 'Engineer' });
});

describe('PATCH /lifecycle/requests/:id takes only updatable fields', () => {
  it.each([
    ['a status', { status: 'approved' }],
    ['a column the request has but an update may not set', { organization_id: 'org-2' }],
    ['a key that is not a column', { 'job_title_name = job_title_name, status': 'x' }],
    ['a known field beside an unknown one', { job_title_name: 'Engineer', approved_by: 'u-admin' }],
    ['the retired job title name', { job_title: 'Engineer' }], // vocabulary-allow: the retired name, sent to be refused
  ])('refuses %s with 400 invalid_field and does not update', async (_n, body) => {
    const res = await request(app()).patch('/api/v1/lifecycle/requests/r1').send(body);
    expect(res.status).toBe(400);
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(res.body.error.code).toBe('invalid_field');
    expect(updateRequest).not.toHaveBeenCalled();
  });

  it('updates known fields as before', async () => {
    const res = await request(app()).patch('/api/v1/lifecycle/requests/r1').send({ job_title_name: 'Engineer', metadata: { a: 1 } });
    expect(res.status).toBe(200);
    expect(updateRequest).toHaveBeenCalledWith('r1', 'org-1', { job_title_name: 'Engineer', metadata: { a: 1 } });
  });
});

