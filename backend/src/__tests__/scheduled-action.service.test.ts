import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { CreateScheduledActionDTO } from '../types/user-lifecycle.js';

// ---- mocks (must be registered before the dynamic imports) ----

// Mock database
const mockQuery = jest.fn<(...args: any[]) => Promise<any>>();
import { targetRuleAllowsAll } from './helpers/target-rule.js';
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    // Whoever scheduled an action may still sign in and holds everything.
    // (The check itself: db/offboarding-linked-account.db.test.ts.)
    query: async (text: string, params?: any[]) => (
      String(text).includes('helios_account_permissions')
        ? { rows: [{ account_status: 'active', person_deleted_at: null, permissions: ['admin:full'] }] }
        : mockQuery(text, params)
    ),
  },
}));

// Mock logger
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}));

// Mock lifecycle log service
const mockLogSuccess = jest.fn<(...args: any[]) => Promise<any>>();
const mockLogFailure = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({
  lifecycleLogService: {
    logSuccess: mockLogSuccess,
    logFailure: mockLogFailure,
    logSkipped: jest.fn(),
  },
}));

// Mock onboarding service
const mockGetOnboardingTemplate = jest.fn<(...args: any[]) => Promise<any>>();
const mockExecuteOnboarding = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../services/user-onboarding.service.js', () => ({
  userOnboardingService: {
    getTemplate: mockGetOnboardingTemplate,
    executeOnboarding: mockExecuteOnboarding,
  },
}));

// Mock offboarding service
const mockGetOffboardingTemplate = jest.fn<(...args: any[]) => Promise<any>>();
const mockExecuteFromTemplate = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../services/user-offboarding.service.js', () => ({
  userOffboardingService: {
    getTemplate: mockGetOffboardingTemplate,
    executeFromTemplate: mockExecuteFromTemplate,
  },
}));

// Import after mocks
const { scheduledActionService } = await import('../services/scheduled-action.service.js');

describe('ScheduledActionService', () => {
  const testOrgId = 'test-org-id';
  const testUserId = 'test-user-id';

  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockReset();
    mockLogSuccess.mockResolvedValue({});
    mockLogFailure.mockResolvedValue({});
    mockExecuteOnboarding.mockResolvedValue({
      success: true,
      errors: [],
      stepsCompleted: [],
      stepsFailed: [],
      stepsSkipped: [],
    });
    mockExecuteFromTemplate.mockResolvedValue({
      success: true,
      errors: [],
      stepsCompleted: [],
      stepsFailed: [],
      stepsSkipped: [],
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('Action CRUD Operations', () => {
    describe('getActions', () => {
      it('should return all actions for an organization', async () => {
        const mockActions = [
          {
            id: 'action-1',
            organization_id: testOrgId,
            user_id: testUserId,
            target_email: 'newuser@obilabs.dev',
            target_first_name: 'New',
            target_last_name: 'User',
            action_type: 'onboard',
            action_config: { send_welcome_email: true },
            config_overrides: {},
            scheduled_for: new Date(),
            is_recurring: false,
            status: 'pending',
            total_steps: 10,
            completed_steps: 0,
            retry_count: 0,
            max_retries: 3,
            requires_approval: false,
            created_at: new Date(),
            updated_at: new Date(),
          },
        ];

        // Mock count query
        mockQuery.mockResolvedValueOnce({ rows: [{ count: '1' }] });
        // Mock data query
        mockQuery.mockResolvedValueOnce({ rows: mockActions });

        const result = await scheduledActionService.getActions(testOrgId);

        expect(mockQuery).toHaveBeenCalledTimes(2);
        expect(result.actions).toHaveLength(1);
        expect(result.total).toBe(1);
        expect(result.actions[0].action_type).toBe('onboard');
      });

      it('should filter by status when provided', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
        mockQuery.mockResolvedValueOnce({ rows: [] });

        await scheduledActionService.getActions(testOrgId, { status: 'pending' });

        expect(mockQuery).toHaveBeenCalledTimes(2);
        const [countQuery, countValues] = mockQuery.mock.calls[0];
        expect(countQuery).toContain('status = $2');
        expect(countValues).toContain('pending');
      });

      it('should filter by actionType when provided', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
        mockQuery.mockResolvedValueOnce({ rows: [] });

        await scheduledActionService.getActions(testOrgId, { actionType: 'offboard' });

        const [countQuery, countValues] = mockQuery.mock.calls[0];
        expect(countQuery).toContain('action_type = $2');
        expect(countValues).toContain('offboard');
      });

      it('should filter by date range when provided', async () => {
        const fromDate = new Date('2025-01-01');
        const toDate = new Date('2025-12-31');

        mockQuery.mockResolvedValueOnce({ rows: [{ count: '0' }] });
        mockQuery.mockResolvedValueOnce({ rows: [] });

        await scheduledActionService.getActions(testOrgId, { fromDate, toDate });

        const [countQuery] = mockQuery.mock.calls[0];
        expect(countQuery).toContain('scheduled_for >=');
        expect(countQuery).toContain('scheduled_for <=');
      });
    });

    describe('getAction', () => {
      it('should return a single action by ID', async () => {
        const mockAction = {
          id: 'action-1',
          organization_id: testOrgId,
          user_id: testUserId,
          action_type: 'onboard',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(),
          is_recurring: false,
          status: 'pending',
          total_steps: 10,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockAction] });

        const action = await scheduledActionService.getAction('action-1', testOrgId);

        expect(action).not.toBeNull();
        expect(action?.id).toBe('action-1');
        expect(action?.action_type).toBe('onboard');
      });

      it('should return null if action not found', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const action = await scheduledActionService.getAction('nonexistent', testOrgId);

        expect(action).toBeNull();
      });
    });

    describe('getPendingActions', () => {
      it('should return pending actions due for execution', async () => {
        const mockActions = [
          {
            id: 'action-1',
            organization_id: testOrgId,
            action_type: 'onboard',
            scheduled_for: new Date(Date.now() - 60000), // 1 minute ago
            status: 'pending',
            action_config: {},
            config_overrides: {},
            is_recurring: false,
            total_steps: 10,
            completed_steps: 0,
            retry_count: 0,
            max_retries: 3,
            requires_approval: false,
            created_at: new Date(),
            updated_at: new Date(),
          },
        ];

        mockQuery.mockResolvedValueOnce({ rows: mockActions });

        const actions = await scheduledActionService.getPendingActions();

        expect(actions).toHaveLength(1);
        expect(actions[0].status).toBe('pending');
      });

      it('should respect dependency ordering', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        await scheduledActionService.getPendingActions();

        const [query] = mockQuery.mock.calls[0];
        expect(query).toContain('depends_on_action_id IS NULL OR EXISTS');
        expect(query).toContain('dep.status = \'completed\'');
      });

      it('should filter by organization when provided', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        await scheduledActionService.getPendingActions(testOrgId);

        const [query, values] = mockQuery.mock.calls[0];
        expect(query).toContain('organization_id = $1');
        expect(values).toContain(testOrgId);
      });
    });

    describe('scheduleAction', () => {
      it('should schedule a new onboarding action', async () => {
        const dto: CreateScheduledActionDTO = {
          target_email: 'newuser@obilabs.dev',
          target_first_name: 'New',
          target_last_name: 'User',
          action_type: 'onboard',
          scheduled_for: new Date('2025-01-15'),
        };

        const createdAction = {
          id: 'new-action-id',
          organization_id: testOrgId,
          target_email: 'newuser@obilabs.dev',
          target_first_name: 'New',
          target_last_name: 'User',
          action_type: 'onboard',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date('2025-01-15'),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [createdAction] });

        const action = await scheduledActionService.scheduleAction(testOrgId, dto, testUserId);

        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(action.target_email).toBe('newuser@obilabs.dev');
        expect(action.action_type).toBe('onboard');
      });

      it("stores the template's department under the name the executor reads", async () => {
        mockGetOnboardingTemplate.mockResolvedValueOnce({
          id: 'template-1',
          department_id: 'dept-engineering',
          group_ids: ['group-1'],
        });
        mockQuery.mockResolvedValueOnce({
          rows: [{
            id: 'a1', organization_id: testOrgId, target_email: 'n@obilabs.dev', action_type: 'onboard',
            action_config: {}, config_overrides: {}, scheduled_for: new Date('2025-01-15'), status: 'pending',
            created_at: new Date(), updated_at: new Date(),
          }],
        });

        await scheduledActionService.scheduleAction(testOrgId, {
          target_email: 'n@obilabs.dev',
          target_first_name: 'New',
          target_last_name: 'Starter',
          action_type: 'onboard',
          onboarding_template_id: 'template-1',
          scheduled_for: new Date('2025-01-15'),
        } as CreateScheduledActionDTO, testUserId);

        const values = mockQuery.mock.calls[0][1] as unknown[];
        const stored = values
          .filter((v): v is string => typeof v === 'string' && v.startsWith('{'))
          .map((v) => JSON.parse(v))
          .find((c) => Array.isArray(c.group_ids));
        expect(stored).toBeDefined();
        expect(stored.department_id).toBe('dept-engineering');
        expect(stored).not.toHaveProperty('departmentId'); // vocabulary-allow: the old name, absent
      });

      it('a department chosen when scheduling wins over the template', async () => {
        mockGetOnboardingTemplate.mockResolvedValueOnce({ id: 'template-1', department_id: 'dept-engineering', group_ids: [] });
        mockQuery.mockResolvedValueOnce({
          rows: [{
            id: 'a2', organization_id: testOrgId, target_email: 'n@obilabs.dev', action_type: 'onboard',
            action_config: {}, config_overrides: {}, scheduled_for: new Date('2025-01-15'), status: 'pending',
            created_at: new Date(), updated_at: new Date(),
          }],
        });

        await scheduledActionService.scheduleAction(testOrgId, {
          target_email: 'n@obilabs.dev',
          target_first_name: 'New',
          target_last_name: 'Starter',
          action_type: 'onboard',
          onboarding_template_id: 'template-1',
          scheduled_for: new Date('2025-01-15'),
          config_overrides: { department_id: 'dept-sales' },
        } as CreateScheduledActionDTO, testUserId);

        const values = mockQuery.mock.calls[0][1] as unknown[];
        const stored = values
          .filter((v): v is string => typeof v === 'string' && v.startsWith('{'))
          .map((v) => JSON.parse(v))
          .find((c) => Array.isArray(c.group_ids));
        expect(stored.department_id).toBe('dept-sales');
      });

      it('should schedule action with template config', async () => {
        const mockTemplate = {
          id: 'template-1',
          group_ids: ['group-1', 'group-2'],
          send_welcome_email: true,
        };

        mockGetOnboardingTemplate.mockResolvedValueOnce(mockTemplate);

        const dto: CreateScheduledActionDTO = {
          target_email: 'newuser@obilabs.dev',
          target_first_name: 'New',
          target_last_name: 'User',
          action_type: 'onboard',
          onboarding_template_id: 'template-1',
          scheduled_for: new Date('2025-01-15'),
        };

        const createdAction = {
          id: 'new-action-id',
          organization_id: testOrgId,
          target_email: 'newuser@obilabs.dev',
          action_type: 'onboard',
          action_config: mockTemplate,
          config_overrides: {},
          scheduled_for: new Date('2025-01-15'),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [createdAction] });

        const action = await scheduledActionService.scheduleAction(testOrgId, dto);

        expect(mockGetOnboardingTemplate).toHaveBeenCalledWith('template-1');
      });

      it('should schedule recurring action', async () => {
        const dto: CreateScheduledActionDTO = {
          person_id: testUserId,
          action_type: 'suspend',
          scheduled_for: new Date('2025-01-01'),
          is_recurring: true,
          recurrence_interval: 'weekly',
          recurrence_until: new Date('2025-12-31'),
        };

        const createdAction = {
          id: 'recurring-action-id',
          organization_id: testOrgId,
          user_id: testUserId,
          action_type: 'suspend',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date('2025-01-01'),
          is_recurring: true,
          recurrence_interval: 'weekly',
          recurrence_until: new Date('2025-12-31'),
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        // An action given only a user id first looks up who that user is.
        mockQuery.mockResolvedValueOnce({
          rows: [{ email: 'person@corp.test', first_name: 'Pat', last_name: 'Lee' }],
        });
        mockQuery.mockResolvedValueOnce({ rows: [createdAction] });

        const action = await scheduledActionService.scheduleAction(testOrgId, dto);

        expect(action.is_recurring).toBe(true);
        expect(action.recurrence_interval).toBe('weekly');

        // ...and stores the name and address, so the list never shows a blank row.
        const insertParams = mockQuery.mock.calls[mockQuery.mock.calls.length - 1][1] as any[];
        expect(insertParams.slice(1, 5)).toEqual([testUserId, 'person@corp.test', 'Pat', 'Lee']);
      });
    });

    describe('cancelAction', () => {
      it('should cancel a pending action', async () => {
        // Mock getAction
        const mockAction = {
          id: 'action-1',
          organization_id: testOrgId,
          action_type: 'onboard',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockAction] });

        const cancelledAction = {
          ...mockAction,
          status: 'cancelled',
          cancelled_by: 'admin-user',
          cancelled_at: new Date(),
          cancellation_reason: 'No longer needed',
        };

        mockQuery.mockResolvedValueOnce({ rows: [cancelledAction] });

        const action = await scheduledActionService.cancelAction(
          'action-1',
          'admin-user',
          'No longer needed',
          testOrgId
        );

        expect(action?.status).toBe('cancelled');
        expect(action?.cancelled_by).toBe('admin-user');
      });

      it('should throw error if action is not pending', async () => {
        const mockAction = {
          id: 'action-1',
          organization_id: testOrgId,
          action_type: 'onboard',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(),
          is_recurring: false,
          status: 'completed',
          total_steps: 10,
          completed_steps: 10,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockAction] });

        await expect(
          scheduledActionService.cancelAction('action-1', 'admin-user', undefined, testOrgId)
        ).rejects.toThrow('Can only cancel pending actions');
      });
    });
  });

  describe('Approval Workflow', () => {
    describe('approveAction', () => {
      it('should approve a pending action that requires approval', async () => {
        const mockAction = {
          id: 'action-1',
          organization_id: testOrgId,
          action_type: 'offboard',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: true,
          approved_at: null as any,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockAction] });

        const approvedAction = {
          ...mockAction,
          approved_by: 'manager-user',
          approved_at: new Date(),
          approval_notes: 'Approved for offboarding',
        };

        mockQuery.mockResolvedValueOnce({ rows: [approvedAction] });

        const action = await scheduledActionService.approveAction(
          'action-1',
          'manager-user',
          'Approved for offboarding',
          testOrgId
        );

        expect(action?.approved_by).toBe('manager-user');
        expect(action?.approved_at).toBeDefined();
      });

      it('should throw error if action does not require approval', async () => {
        const mockAction = {
          id: 'action-1',
          organization_id: testOrgId,
          action_type: 'onboard',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockAction] });

        await expect(
          scheduledActionService.approveAction('action-1', 'manager-user', undefined, testOrgId)
        ).rejects.toThrow('This action does not require approval');
      });

      it('should throw error if action already approved', async () => {
        const mockAction = {
          id: 'action-1',
          organization_id: testOrgId,
          action_type: 'offboard',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: true,
          approved_at: new Date(),
          approved_by: 'other-user',
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockAction] });

        await expect(
          scheduledActionService.approveAction('action-1', 'manager-user', undefined, testOrgId)
        ).rejects.toThrow('Action has already been approved');
      });
    });

    describe('rejectAction', () => {
      it('should reject a pending action', async () => {
        const mockAction = {
          id: 'action-1',
          organization_id: testOrgId,
          action_type: 'offboard',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: true,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockAction] });

        const rejectedAction = {
          ...mockAction,
          status: 'cancelled',
          rejected_by: 'manager-user',
          rejected_at: new Date(),
          rejection_reason: 'User decided to stay',
        };

        mockQuery.mockResolvedValueOnce({ rows: [rejectedAction] });

        const action = await scheduledActionService.rejectAction(
          'action-1',
          'manager-user',
          'User decided to stay',
          testOrgId
        );

        expect(action?.status).toBe('cancelled');
        expect(action?.rejected_by).toBe('manager-user');
        expect(action?.rejection_reason).toBe('User decided to stay');
      });
    });

    describe('getActionsPendingApproval', () => {
      it('should return actions pending approval', async () => {
        const mockActions = [
          {
            id: 'action-1',
            organization_id: testOrgId,
            action_type: 'offboard',
            action_config: {},
            config_overrides: {},
            scheduled_for: new Date(),
            is_recurring: false,
            status: 'pending',
            total_steps: 0,
            completed_steps: 0,
            retry_count: 0,
            max_retries: 3,
            requires_approval: true,
            approved_at: null as any,
            rejected_at: null as any,
            created_at: new Date(),
            updated_at: new Date(),
          },
        ];

        mockQuery.mockResolvedValueOnce({ rows: mockActions });

        const actions = await scheduledActionService.getActionsPendingApproval(testOrgId);

        expect(actions).toHaveLength(1);
        expect(actions[0].requires_approval).toBe(true);
      });
    });
  });

  describe('Action Execution', () => {
    describe('processPendingActions', () => {
      it('should process pending actions and update status', async () => {
        const mockPendingAction = {
          id: 'action-1',
          organization_id: testOrgId,
          target_email: 'newuser@obilabs.dev',
          target_first_name: 'New',
          target_last_name: 'User',
          created_by: 'admin-user-id',
          action_type: 'onboard',
          action_config: { send_welcome_email: true },
          config_overrides: {},
          scheduled_for: new Date(Date.now() - 60000),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        // Mock getPendingActions
        mockQuery.mockResolvedValueOnce({ rows: [mockPendingAction] });

        // Mock updateStatus (in_progress)
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        // Mock executeOnboarding result
        mockExecuteOnboarding.mockResolvedValueOnce({
          success: true,
          userId: 'new-user-id',
          errors: [],
          stepsCompleted: ['create_helios_user', 'finalize'],
          stepsFailed: [],
          stepsSkipped: [],
        });

        // Mock update user_id
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        // Mock updateStatus (completed)
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        const result = await scheduledActionService.processPendingActions();

        expect(result.processed).toBe(1);
        expect(result.succeeded).toBe(1);
        expect(result.failed).toBe(0);
        expect(mockExecuteOnboarding).toHaveBeenCalled();
      });

      it('should handle failed actions and schedule retry', async () => {
        const mockPendingAction = {
          id: 'action-1',
          organization_id: testOrgId,
          target_email: 'newuser@obilabs.dev',
          target_first_name: 'New',
          target_last_name: 'User',
          created_by: 'admin-user-id',
          action_type: 'onboard',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(Date.now() - 60000),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        // Mock getPendingActions
        mockQuery.mockResolvedValueOnce({ rows: [mockPendingAction] });

        // Mock updateStatus (in_progress)
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        // Mock executeOnboarding failure
        mockExecuteOnboarding.mockResolvedValueOnce({
          success: false,
          errors: ['Google Workspace not configured'],
          stepsCompleted: [],
          stepsFailed: ['create_google_account'],
          stepsSkipped: [],
        });

        // Mock scheduleRetry
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        const result = await scheduledActionService.processPendingActions();

        expect(result.processed).toBe(1);
        expect(result.failed).toBe(1);
      });

      describe('an offboarding that completed with things not done', () => {
        const offboardRow = () => ({
          id: 'action-3',
          organization_id: testOrgId,
          user_id: 'departing-user-id',
          created_by: 'admin-user-id',
          action_type: 'offboard',
          offboarding_template_id: 'template-1',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(Date.now() - 60000),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        });
        const statusWrites = () => mockQuery.mock.calls
          .filter((c) => String(c[0]).startsWith('UPDATE scheduled_user_actions SET status'))
          .map((c) => ({ sql: String(c[0]), params: c[1] }));

        it('is completed, and keeps the lines it did not do on the action', async () => {
          mockQuery.mockResolvedValueOnce({ rows: [offboardRow()] });
          mockQuery.mockResolvedValue({ rowCount: 1 });
          const notDone = ['The group on a@example.net was not set to "Who can post: Anyone on the web". Google: scope', 'Snapshot not taken: x'];
          mockExecuteFromTemplate.mockResolvedValueOnce({ success: true, errors: notDone, stepsCompleted: ['release_address'], stepsFailed: [], stepsSkipped: [] });

          const result = await scheduledActionService.processPendingActions();

          expect(result.succeeded).toBe(1);
          const last = statusWrites().at(-1)!;
          expect(last.params).toEqual(['completed', notDone.join('\n'), 'action-3']);
          expect(last.sql).toContain('error_message = $2');
        });

        it('a clean run stores no message', async () => {
          mockQuery.mockResolvedValueOnce({ rows: [offboardRow()] });
          mockQuery.mockResolvedValue({ rowCount: 1 });
          mockExecuteFromTemplate.mockResolvedValueOnce({ success: true, errors: [], stepsCompleted: ['release_address'], stepsFailed: [], stepsSkipped: [] });
          await scheduledActionService.processPendingActions();
          expect(statusWrites().at(-1)!.params).toEqual(['completed', 'action-3']);
        });

        it('a real failure is reported as before: retried, then failed with the joined errors', async () => {
          mockQuery.mockResolvedValueOnce({ rows: [{ ...offboardRow(), retry_count: 3 }] });
          mockQuery.mockResolvedValue({ rowCount: 1 });
          mockExecuteFromTemplate.mockResolvedValueOnce({ success: false, errors: ['Release address failed: x', 'second'], stepsCompleted: [], stepsFailed: ['release_address'], stepsSkipped: [] });
          const result = await scheduledActionService.processPendingActions();
          expect(result.failed).toBe(1);
          expect(statusWrites().at(-1)!.params).toEqual(['failed', 'Release address failed: x; second', 'action-3']);
        });
      });

      it('should execute offboarding actions', async () => {
        const mockPendingAction = {
          id: 'action-2',
          organization_id: testOrgId,
          user_id: 'departing-user-id',
          created_by: 'admin-user-id',
          action_type: 'offboard',
          offboarding_template_id: 'template-1',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(Date.now() - 60000),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        // Mock getPendingActions
        mockQuery.mockResolvedValueOnce({ rows: [mockPendingAction] });

        // Mock updateStatus (in_progress)
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        // Mock executeFromTemplate
        mockExecuteFromTemplate.mockResolvedValueOnce({
          success: true,
          errors: [],
          stepsCompleted: ['validate_config', 'finalize'],
          stepsFailed: [],
          stepsSkipped: [],
        });

        // Mock updateStatus (completed)
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        const result = await scheduledActionService.processPendingActions();

        expect(result.succeeded).toBe(1);
        expect(mockExecuteFromTemplate).toHaveBeenCalledWith(
          testOrgId,
          'template-1',
          'departing-user-id',
          expect.objectContaining({
            actionId: 'action-2',
            triggeredBy: 'system',
          })
        );
      });

      it('should execute suspend action', async () => {
        const mockPendingAction = {
          id: 'action-3',
          organization_id: testOrgId,
          user_id: 'user-to-suspend',
          created_by: 'admin-user-id',
          action_type: 'suspend',
          action_config: {},
          config_overrides: {},
          scheduled_for: new Date(Date.now() - 60000),
          is_recurring: false,
          status: 'pending',
          total_steps: 0,
          completed_steps: 0,
          retry_count: 0,
          max_retries: 3,
          requires_approval: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        // Mock getPendingActions
        mockQuery.mockResolvedValueOnce({ rows: [mockPendingAction] });

        // Mock updateStatus (in_progress)
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        // Mock user lookup
        mockQuery.mockResolvedValueOnce({
          rows: [{ email: 'user@obilabs.dev' }],
        });

        // Mock the account suspension, then ending its sessions
        mockQuery.mockResolvedValueOnce({ rows: [{ done: true }], rowCount: 1 });
        mockQuery.mockResolvedValueOnce({ rows: [] });

        // Mock updateStatus (completed)
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        const result = await scheduledActionService.processPendingActions();

        expect(result.succeeded).toBe(1);
        expect(mockQuery).toHaveBeenCalledWith(
          expect.stringContaining('helios_suspend_account'),
          ['user-to-suspend', 'deactivated', 'scheduled_suspension', 'admin-user-id']
        );
        expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('core_end_sessions'), ['user-to-suspend']);
        expect(mockLogSuccess).toHaveBeenCalledWith(
          testOrgId,
          'suspend',
          'suspend_account',
          expect.any(Object)
        );
      });
    });
  });

  describe('Recurring Actions', () => {
    it('should schedule next recurrence after completion', async () => {
      const mockRecurringAction = {
        id: 'recurring-action',
        organization_id: testOrgId,
        user_id: 'user-id',
          created_by: 'admin-user-id',
        action_type: 'suspend',
        action_config: {},
        config_overrides: {},
        scheduled_for: new Date('2025-01-01'),
        is_recurring: true,
        recurrence_interval: 'weekly',
        recurrence_until: new Date('2025-12-31'),
        status: 'pending',
        total_steps: 0,
        completed_steps: 0,
        retry_count: 0,
        max_retries: 3,
        requires_approval: false,
        created_at: new Date(),
        updated_at: new Date(),
      };

      // Mock getPendingActions
      mockQuery.mockResolvedValueOnce({ rows: [mockRecurringAction] });

      // Mock updateStatus (in_progress)
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });

      // Mock user lookup
      mockQuery.mockResolvedValueOnce({
        rows: [{ email: 'user@obilabs.dev' }],
      });

      // Mock the account suspension, then ending its sessions
      mockQuery.mockResolvedValueOnce({ rows: [{ done: true }], rowCount: 1 });
      mockQuery.mockResolvedValueOnce({ rows: [] });

      // Mock updateStatus (completed)
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });

      // Mock schedule next recurrence
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });

      const result = await scheduledActionService.processPendingActions();

      expect(result.succeeded).toBe(1);
      // Should have called query to update scheduled_for for next recurrence
      const lastCall = mockQuery.mock.calls[mockQuery.mock.calls.length - 1];
      expect(lastCall[0]).toContain('scheduled_for');
    });
  });

  describe('Error Handling', () => {
    it('should handle database errors gracefully', async () => {
      const mockPendingAction = {
        id: 'action-1',
        organization_id: testOrgId,
        target_email: 'newuser@obilabs.dev',
        target_first_name: 'New',
        target_last_name: 'User',
        action_type: 'onboard',
        action_config: {},
        config_overrides: {},
        scheduled_for: new Date(Date.now() - 60000),
        is_recurring: false,
        status: 'pending',
        total_steps: 0,
        completed_steps: 0,
        retry_count: 0,
        max_retries: 3,
        requires_approval: false,
        created_at: new Date(),
        updated_at: new Date(),
      };

      // Mock getPendingActions
      mockQuery.mockResolvedValueOnce({ rows: [mockPendingAction] });

      // Mock updateStatus (in_progress)
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });

      // Mock executeOnboarding throws
      mockExecuteOnboarding.mockRejectedValueOnce(new Error('Database connection lost'));

      // Mock scheduleRetry
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });

      const result = await scheduledActionService.processPendingActions();

      expect(result.failed).toBe(1);
    });

    it('should fail action after max retries exceeded', async () => {
      const mockPendingAction = {
        id: 'action-1',
        organization_id: testOrgId,
        target_email: 'newuser@obilabs.dev',
        target_first_name: 'New',
        target_last_name: 'User',
        action_type: 'onboard',
        action_config: {},
        config_overrides: {},
        scheduled_for: new Date(Date.now() - 60000),
        is_recurring: false,
        status: 'pending',
        total_steps: 0,
        completed_steps: 0,
        retry_count: 3, // Already at max
        max_retries: 3,
        requires_approval: false,
        created_at: new Date(),
        updated_at: new Date(),
      };

      // Mock getPendingActions
      mockQuery.mockResolvedValueOnce({ rows: [mockPendingAction] });

      // Mock updateStatus (in_progress)
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });

      // Mock executeOnboarding failure
      mockExecuteOnboarding.mockResolvedValueOnce({
        success: false,
        errors: ['Configuration error'],
        stepsCompleted: [],
        stepsFailed: ['validate_config'],
        stepsSkipped: [],
      });

      // Mock updateStatus (failed - no more retries)
      mockQuery.mockResolvedValueOnce({ rowCount: 1 });

      const result = await scheduledActionService.processPendingActions();

      expect(result.failed).toBe(1);
      // Should have called updateStatus with 'failed', not scheduleRetry
      const lastCall = mockQuery.mock.calls[mockQuery.mock.calls.length - 1];
      expect(lastCall[1][0]).toBe('failed');
    });
  });

  describe('Update Action', () => {
    it('should update scheduled_for for pending action', async () => {
      const mockAction = {
        id: 'action-1',
        organization_id: testOrgId,
        action_type: 'onboard',
        action_config: { send_welcome_email: true },
        config_overrides: {},
        scheduled_for: new Date('2025-01-15'),
        is_recurring: false,
        status: 'pending',
        total_steps: 0,
        completed_steps: 0,
        retry_count: 0,
        max_retries: 3,
        requires_approval: false,
        created_at: new Date(),
        updated_at: new Date(),
      };

      mockQuery.mockResolvedValueOnce({ rows: [mockAction] });

      const updatedAction = {
        ...mockAction,
        scheduled_for: new Date('2025-01-20'),
      };

      mockQuery.mockResolvedValueOnce({ rows: [updatedAction] });

      const action = await scheduledActionService.updateAction('action-1', {
        scheduled_for: new Date('2025-01-20'),
      }, testOrgId);

      expect(action?.scheduled_for.toISOString()).toBe(new Date('2025-01-20').toISOString());
    });

    it('should throw error when updating non-pending action', async () => {
      const mockAction = {
        id: 'action-1',
        organization_id: testOrgId,
        action_type: 'onboard',
        action_config: {},
        config_overrides: {},
        scheduled_for: new Date(),
        is_recurring: false,
        status: 'in_progress',
        total_steps: 0,
        completed_steps: 0,
        retry_count: 0,
        max_retries: 3,
        requires_approval: false,
        created_at: new Date(),
        updated_at: new Date(),
      };

      mockQuery.mockResolvedValueOnce({ rows: [mockAction] });

      await expect(
        scheduledActionService.updateAction('action-1', {
          scheduled_for: new Date('2025-01-20'),
        }, testOrgId)
      ).rejects.toThrow('Can only update pending actions');
    });
  });
});
