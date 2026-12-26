/**
 * The offboarding route names the person, by address, for its audit record,
 * and keeps its answer for a run the server refused: 207 with
 * `data.succeeded: false` and the reasons in `data.errors`.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const executeFromTemplate = jest.fn<(...a: any[]) => Promise<any>>();
const executeOffboardingFromConfig = jest.fn<(...a: any[]) => Promise<any>>();
const emailOfUser = jest.fn<(...a: any[]) => Promise<string | null>>();
const scheduleAction = jest.fn<(...a: any[]) => Promise<any>>();

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'admin-1', organizationId: 'org-1', role: 'admin', permissions: ['admin:full'] }; next(); },
}));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../services/user-onboarding.service.js', () => ({ userOnboardingService: {} }));
jest.unstable_mockModule('../services/user-offboarding.service.js', () => ({
  userOffboardingService: { executeFromTemplate, executeOffboardingFromConfig, emailOfUser },
}));
jest.unstable_mockModule('../services/scheduled-action.service.js', () => ({ scheduledActionService: { scheduleAction } }));
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({ lifecycleLogService: {} }));
jest.unstable_mockModule('../services/timeline-generator.service.js', () => ({ timelineGeneratorService: {} }));
jest.unstable_mockModule('../services/lifecycle-request.service.js', () => ({ lifecycleRequestService: {} }));
jest.unstable_mockModule('../services/lifecycle-task.service.js', () => ({ lifecycleTaskService: {} }));

const { default: lifecycleRoutes } = await import('../routes/lifecycle.routes.js');
const { auditEnrichment } = await import('../lib/audit-enrichment.js');

/** What the route told the audit record about each request, in order. */
let named: Array<string | undefined> = [];

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use((req, res, next) => {
    res.on('finish', () => named.push(auditEnrichment(req).targetIdentifier));
    next();
  });
  a.use('/api/v1/lifecycle', lifecycleRoutes);
  return a;
}

const REASON = 'pat@example.com has no reporting manager, but the template sends calendar transfer to the manager. Set a manager first or pick a template with a named target.';
type Run = { success: boolean; errors: string[]; stepsCompleted: string[]; stepsFailed: string[]; stepsSkipped: string[] };
const REFUSED: Run = { success: false, errors: [REASON], stepsCompleted: [], stepsFailed: [], stepsSkipped: [] };
const CLEAN: Run = { success: true, errors: [], stepsCompleted: ['suspend_account'], stepsFailed: [], stepsSkipped: [] };

beforeEach(() => {
  named = [];
  executeFromTemplate.mockReset().mockResolvedValue(CLEAN);
  executeOffboardingFromConfig.mockReset().mockResolvedValue(CLEAN);
  emailOfUser.mockReset().mockResolvedValue('pat@example.com');
  scheduleAction.mockReset().mockResolvedValue({ id: 'a1' });
});

describe('POST /lifecycle/offboard', () => {
  it('a refused run answers 207 with the reasons, and the record names the person', async () => {
    executeFromTemplate.mockResolvedValue(REFUSED);
    const res = await request(app()).post('/api/v1/lifecycle/offboard').send({ person_id: 'u-1', template_id: 't-1' });

    expect(res.status).toBe(207);
    expect(res.body).toEqual({
      data: { succeeded: false, steps_completed: [], steps_failed: [], steps_skipped: [], errors: [REASON] },
    });
    expect(emailOfUser).toHaveBeenCalledWith('org-1', 'u-1');
    expect(named).toEqual(['pat@example.com']);
  });

  it('a clean template run names the person too', async () => {
    const res = await request(app()).post('/api/v1/lifecycle/offboard').send({ person_id: 'u-1', template_id: 't-1' });
    expect(res.status).toBe(200);
    expect(named).toEqual(['pat@example.com']);
  });

  it('a scheduled offboarding names the person', async () => {
    const res = await request(app())
      .post('/api/v1/lifecycle/offboard')
      .send({ person_id: 'u-1', template_id: 't-1', scheduled_for: '2027-01-04T09:00:00Z' });
    expect(res.status).toBe(201);
    expect(named).toEqual(['pat@example.com']);
  });

  it('the console path names the address it was given, without a lookup', async () => {
    const res = await request(app())
      .post('/api/v1/lifecycle/offboard')
      .send({ config: { person_email: 'sam@example.com', drive_action: 'keep' } });
    expect(res.status).toBe(200);
    expect(emailOfUser).not.toHaveBeenCalled();
    expect(named).toEqual(['sam@example.com']);
  });

  it('an unknown person is still handled by the run itself', async () => {
    emailOfUser.mockResolvedValue(null);
    executeFromTemplate.mockResolvedValue({ success: false, errors: ['User not found'], stepsCompleted: [], stepsFailed: ['validate_config'], stepsSkipped: [] });
    const res = await request(app()).post('/api/v1/lifecycle/offboard').send({ person_id: 'nobody', template_id: 't-1' });
    expect(res.status).toBe(207);
    expect(res.body.data.errors).toEqual(['User not found']);
    expect(named).toEqual([undefined]);
  });
});
