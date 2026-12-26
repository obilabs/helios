import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

// Mock database
const mockQuery = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    query: mockQuery,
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
const mockLogSkipped = jest.fn<(...args: any[]) => Promise<any>>();
const mockResolveLocalUser = jest.fn<(...args: any[]) => Promise<any>>(async () => null);
jest.unstable_mockModule('../services/org-policy.service.js', () => ({
  orgPolicyService: {
    resolveLocalUser: mockResolveLocalUser,
    checkNoOrphans: jest.fn(async () => ({ ok: true, reports: [] })),
    describeOrphans: jest.fn(() => ''),
  },
}));
jest.unstable_mockModule('../services/user-snapshot.service.js', () => ({
  userSnapshotService: { capture: jest.fn(async () => ({ success: true, snapshot: { id: 'snap', snapshot: { partial: [] } } })) },
}));
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({
  lifecycleLogService: {
    logSuccess: mockLogSuccess,
    logFailure: mockLogFailure,
    logSkipped: mockLogSkipped,
    createLog: jest.fn(),
  },
}));

// Mock Google APIs
const mockGroupsList = jest.fn<(...args: any[]) => Promise<any>>();
const mockMembersDelete = jest.fn<(...args: any[]) => Promise<any>>();
const mockTokensList = jest.fn<(...args: any[]) => Promise<any>>();
const mockTokensDelete = jest.fn<(...args: any[]) => Promise<any>>();
const mockUsersUpdate = jest.fn<(...args: any[]) => Promise<any>>();
const mockUsersSignOut = jest.fn<(...args: any[]) => Promise<any>>();
// Data Transfer + directory-lookup mocks (drive/calendar transfer step).
const mockUsersGet = jest.fn<(...args: any[]) => Promise<any>>();
const mockTransfersInsert = jest.fn<(...args: any[]) => Promise<any>>();
// Completion polling: default to an immediately-completed transfer so the
// existing insert-focused tests keep their meaning; specific tests override.
const mockTransfersGet = jest.fn<(...args: any[]) => Promise<any>>();
// Gmail forwarding + delegation mocks.
const mockForwardingAddressesCreate = jest.fn<(...args: any[]) => Promise<any>>();
const mockUpdateAutoForwarding = jest.fn<(...args: any[]) => Promise<any>>();
const mockDelegatesCreate = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('googleapis', () => ({
  google: {
    // `google.admin(...)` returns the same shape for every version (directory_v1
    // and datatransfer_v1 in this service); expose every method both clients use.
    admin: jest.fn(() => ({
      groups: {
        list: mockGroupsList,
      },
      members: {
        delete: mockMembersDelete,
      },
      tokens: {
        list: mockTokensList,
        delete: mockTokensDelete,
      },
      users: {
        update: mockUsersUpdate,
        signOut: mockUsersSignOut,
        get: mockUsersGet,
      },
      transfers: {
        insert: mockTransfersInsert,
        get: mockTransfersGet,
      },
    })),
    gmail: jest.fn(() => ({
      users: {
        settings: {
          forwardingAddresses: {
            create: mockForwardingAddressesCreate,
          },
          updateAutoForwarding: mockUpdateAutoForwarding,
          delegates: {
            create: mockDelegatesCreate,
          },
          sendAs: {
            update: jest.fn(),
          },
        },
      },
    })),
  },
}));

// Mock google-auth-library
jest.unstable_mockModule('google-auth-library', () => ({
  JWT: jest.fn().mockImplementation(() => ({
    authorize: jest.fn(async () => ({})),
  })),
}));

// Mock the Google Workspace service the orchestrator delegates the newly-wired
// primitives to (auto-reply / cancel-future-events / add-to-group / move-to-OU /
// delete). These are separate methods on googleWorkspaceService; the existing
// inline-client steps (drive transfer, forwarding, delegation, groups, tokens,
// signout, password, suspend) don't touch this service, so mocking it here does
// not affect them.
const mockSetVacationResponder = jest.fn<(...args: any[]) => Promise<any>>();
const mockCancelFutureEvents = jest.fn<(...args: any[]) => Promise<any>>();
const mockAddUserToGroup = jest.fn<(...args: any[]) => Promise<any>>();
const mockSetOrgUnit = jest.fn<(...args: any[]) => Promise<any>>();
const mockDeleteUser = jest.fn<(...args: any[]) => Promise<any>>();
const mockPreserveUserWithVault = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: {
    setVacationResponder: mockSetVacationResponder,
    cancelFutureEvents: mockCancelFutureEvents,
    addUserToGroup: mockAddUserToGroup,
    setOrgUnit: mockSetOrgUnit,
    deleteUser: mockDeleteUser,
    preserveUserWithVault: mockPreserveUserWithVault,
  },
}));

// Import after mocks
import type { OffboardingConfig, CreateOffboardingTemplateDTO } from '../types/user-lifecycle.js';
const { userOffboardingService } = await import('../services/user-offboarding.service.js');
const { JWT: MockJWT } = await import('google-auth-library');
const { googleScopesForPath } = await import('../config/google-scopes.js');

describe('UserOffboardingService', () => {
  const testOrgId = 'test-org-id';
  const testUserId = 'test-user-id';

  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockReset();
    mockTransfersGet.mockReset();
    mockTransfersGet.mockResolvedValue({ data: { overallTransferStatusCode: 'completed', applicationDataTransfers: [{ applicationId: '55656082996', applicationTransferStatus: 'completed' }] } });
    process.env.HELIOS_TRANSFER_POLL_INTERVAL_MS = '0';
    process.env.HELIOS_TRANSFER_POLL_WINDOW_MS = '50';
    // Real pg never resolves undefined — an unmocked read is an EMPTY result.
    // (The M365 offboard step reads ms_synced_users before deciding to skip.)
    mockQuery.mockResolvedValue({ rows: [] });
    mockLogSuccess.mockResolvedValue({});
    mockLogFailure.mockResolvedValue({});
    mockLogSkipped.mockResolvedValue({});
    // Delegated Google Workspace primitives default to success; individual tests
    // override to assert failure handling.
    mockSetVacationResponder.mockResolvedValue({ success: true });
    mockCancelFutureEvents.mockResolvedValue({ success: true, cancelledCount: 0, declinedCount: 0 });
    mockAddUserToGroup.mockResolvedValue({ success: true });
    mockSetOrgUnit.mockResolvedValue({ success: true });
    mockDeleteUser.mockResolvedValue({ success: true });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('Template CRUD Operations', () => {
    describe('getTemplates', () => {
      it('should return all offboarding templates for an organization', async () => {
        const mockTemplates = [
          {
            id: 'template-1',
            organization_id: testOrgId,
            name: 'Standard Offboarding',
            description: 'Default offboarding process',
            drive_action: 'transfer_manager',
            drive_delete_after_days: 90,
            email_action: 'forward_manager',
            email_forward_duration_days: 30,
            email_auto_reply_message: '',
            email_auto_reply_subject: '',
            calendar_decline_future_meetings: true,
            calendar_transfer_meeting_ownership: true,
            calendar_transfer_to_manager: true,
            remove_from_all_groups: true,
            remove_from_shared_drives: true,
            revoke_oauth_tokens: true,
            revoke_app_passwords: true,
            sign_out_all_devices: true,
            reset_password: true,
            remove_signature: true,
            set_offboarding_signature: false,
            offboarding_signature_text: '',
            wipe_mobile_devices: false,
            wipe_requires_confirmation: true,
            account_action: 'suspend_immediately',
            delete_account: false,
            delete_after_days: 90,
            license_action: 'remove_on_suspension',
            notify_manager: true,
            notify_it_admin: true,
            notify_hr: false,
            notification_email_addresses: [] as any,
            is_active: true,
            is_default: true,
            created_at: new Date(),
            updated_at: new Date(),
          },
        ];

        mockQuery.mockResolvedValueOnce({ rows: mockTemplates });

        const templates = await userOffboardingService.getTemplates(testOrgId);

        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(templates).toHaveLength(1);
        expect(templates[0].name).toBe('Standard Offboarding');
        expect(templates[0].drive_action).toBe('transfer_manager');
        expect(templates[0].is_default).toBe(true);
      });

      it('should filter by isActive when provided', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        await userOffboardingService.getTemplates(testOrgId, { isActive: true });

        expect(mockQuery).toHaveBeenCalledTimes(1);
        const [query, values] = mockQuery.mock.calls[0];
        expect(query).toContain('is_active = $2');
        expect(values).toContain(true);
      });
    });

    describe('getTemplate', () => {
      it('should return a single template by ID', async () => {
        const mockTemplate = {
          id: 'template-1',
          organization_id: testOrgId,
          name: 'Quick Offboarding',
          drive_action: 'keep',
          drive_delete_after_days: 90,
          email_action: 'keep',
          email_forward_duration_days: 30,
          calendar_decline_future_meetings: true,
          calendar_transfer_meeting_ownership: true,
          calendar_transfer_to_manager: true,
          remove_from_all_groups: true,
          remove_from_shared_drives: true,
          revoke_oauth_tokens: true,
          revoke_app_passwords: true,
          sign_out_all_devices: true,
          reset_password: true,
          remove_signature: true,
          set_offboarding_signature: false,
          wipe_mobile_devices: false,
          wipe_requires_confirmation: true,
          account_action: 'suspend_immediately',
          delete_account: false,
          delete_after_days: 90,
          license_action: 'remove_on_suspension',
          notify_manager: true,
          notify_it_admin: true,
          notify_hr: false,
          notification_email_addresses: [] as any,
          is_active: true,
          is_default: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockTemplate] });

        const template = await userOffboardingService.getTemplate('template-1');

        expect(template).not.toBeNull();
        expect(template?.name).toBe('Quick Offboarding');
        expect(template?.drive_action).toBe('keep');
      });

      it('should return null if template not found', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const template = await userOffboardingService.getTemplate('nonexistent');

        expect(template).toBeNull();
      });
    });

    describe('createTemplate', () => {
      it('should create a new template with default values', async () => {
        const dto: CreateOffboardingTemplateDTO = {
          name: 'New Offboarding Template',
          description: 'A template for standard offboarding',
        };

        const createdTemplate = {
          id: 'new-template-id',
          organization_id: testOrgId,
          name: 'New Offboarding Template',
          description: 'A template for standard offboarding',
          drive_action: 'transfer_manager',
          drive_delete_after_days: 90,
          email_action: 'forward_manager',
          email_forward_duration_days: 30,
          calendar_decline_future_meetings: true,
          calendar_transfer_meeting_ownership: true,
          calendar_transfer_to_manager: true,
          remove_from_all_groups: true,
          remove_from_shared_drives: true,
          revoke_oauth_tokens: true,
          revoke_app_passwords: true,
          sign_out_all_devices: true,
          reset_password: true,
          remove_signature: true,
          set_offboarding_signature: false,
          wipe_mobile_devices: false,
          wipe_requires_confirmation: true,
          account_action: 'suspend_on_last_day',
          delete_account: false,
          delete_after_days: 90,
          license_action: 'remove_on_suspension',
          notify_manager: true,
          notify_it_admin: true,
          notify_hr: false,
          notification_email_addresses: [] as any,
          is_active: true,
          is_default: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [createdTemplate] });

        const template = await userOffboardingService.createTemplate(testOrgId, dto, testUserId);

        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(template.name).toBe('New Offboarding Template');
        expect(template.organization_id).toBe(testOrgId);
        expect(template.remove_from_all_groups).toBe(true);
      });

      it('should create a template with custom notification settings', async () => {
        const dto: CreateOffboardingTemplateDTO = {
          name: 'HR Notified Template',
          notify_manager: true,
          notify_it_admin: true,
          notify_hr: true,
          notification_email_addresses: ['hr@obilabs.dev', 'security@obilabs.dev'],
        };

        const createdTemplate = {
          id: 'new-template-id',
          organization_id: testOrgId,
          name: 'HR Notified Template',
          drive_action: 'transfer_manager',
          drive_delete_after_days: 90,
          email_action: 'forward_manager',
          email_forward_duration_days: 30,
          calendar_decline_future_meetings: true,
          calendar_transfer_meeting_ownership: true,
          calendar_transfer_to_manager: true,
          remove_from_all_groups: true,
          remove_from_shared_drives: true,
          revoke_oauth_tokens: true,
          revoke_app_passwords: true,
          sign_out_all_devices: true,
          reset_password: true,
          remove_signature: true,
          set_offboarding_signature: false,
          wipe_mobile_devices: false,
          wipe_requires_confirmation: true,
          account_action: 'suspend_on_last_day',
          delete_account: false,
          delete_after_days: 90,
          license_action: 'remove_on_suspension',
          notify_manager: true,
          notify_it_admin: true,
          notify_hr: true,
          notification_email_addresses: ['hr@obilabs.dev', 'security@obilabs.dev'],
          is_active: true,
          is_default: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [createdTemplate] });

        const template = await userOffboardingService.createTemplate(testOrgId, dto);

        expect(template.notify_hr).toBe(true);
        expect(template.notification_email_addresses).toHaveLength(2);
      });
    });

    describe('deleteTemplate', () => {
      it('should delete a template and return true', async () => {
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        const result = await userOffboardingService.deleteTemplate('template-1');

        expect(result).toBe(true);
        expect(mockQuery).toHaveBeenCalledWith(
          expect.stringContaining('DELETE FROM offboarding_templates'),
          ['template-1']
        );
      });

      it('should return false if template not found', async () => {
        mockQuery.mockResolvedValueOnce({ rowCount: 0 });

        const result = await userOffboardingService.deleteTemplate('nonexistent');

        expect(result).toBe(false);
      });
    });
  });

  describe('Offboarding Execution', () => {
    const baseConfig: OffboardingConfig = {
      person_id: 'user-to-offboard',
      person_email: 'departing@obilabs.dev',
      reports_to_id: 'manager-id',
      manager_email: 'manager@obilabs.dev',
      drive_action: 'keep',
      email_action: 'keep',
      email_forward_duration_days: 30,
      calendar_decline_future_meetings: false,
      calendar_transfer_meeting_ownership: false,
      remove_from_all_groups: false,
      remove_from_shared_drives: false,
      revoke_oauth_tokens: false,
      revoke_app_passwords: false,
      sign_out_all_devices: false,
      reset_password: false,
      remove_signature: false,
      set_offboarding_signature: false,
      wipe_mobile_devices: false,
      account_action: 'keep_active',
      delete_account: false,
      delete_after_days: 90,
      license_action: 'keep',
      notify_manager: false,
      notify_it_admin: false,
      notify_hr: false,
      notification_email_addresses: [],
    };

    describe('validateConfig', () => {
      it('should fail validation when userId is missing', async () => {
        const config = { ...baseConfig, person_id: '' };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.success).toBe(false);
        expect(result.errors).toContain('User ID is required');
        expect(mockLogFailure).toHaveBeenCalledWith(
          testOrgId,
          'offboard',
          'validate_config',
          expect.any(String),
          expect.any(Object)
        );
      });

      it('should fail validation when userEmail is missing', async () => {
        const config = { ...baseConfig, person_email: '' };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.success).toBe(false);
        expect(result.errors).toContain('User email is required');
      });

      it('should pass validation with valid config', async () => {
        const result = await userOffboardingService.executeOffboarding(testOrgId, baseConfig);

        expect(result.success).toBe(true);
        expect(result.stepsCompleted).toContain('validate_config');
      });
    });

    describe('admin self-lockout guard', () => {
      it('refuses to offboard the Google Workspace admin Helios impersonates, before any step runs', async () => {
        const config: OffboardingConfig = {
          ...baseConfig,
          person_email: 'admin@obilabs.dev', // same as the impersonation admin below
          account_action: 'suspend_immediately',
          remove_from_all_groups: true,
        };

        // The guard reads the admin email: target === admin, so it must refuse.
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.success).toBe(false);
        expect(result.errors.join(' ')).toMatch(/lock Helios out|Refusing to offboard/i);
        // Nothing destructive should have run — the guard short-circuits everything.
        expect(result.stepsCompleted).toHaveLength(0);
      });
    });

    describe('removeFromAllGroups', () => {
      it('should remove user from all groups when enabled', async () => {
        const config: OffboardingConfig = {
          ...baseConfig,
          remove_from_all_groups: true,
        };

        // Self-lockout guard reads the admin email first (departing != admin -> allowed)
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock GW credentials
        mockQuery.mockResolvedValueOnce({
          rows: [{
            service_account_key: JSON.stringify({
              type: 'service_account',
              client_email: 'test@project.iam.gserviceaccount.com',
              private_key: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
            }),
          }],
        });

        // Mock admin email
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock groups list
        mockGroupsList.mockResolvedValueOnce({
          data: {
            groups: [
              { id: 'group-1', email: 'group1@obilabs.dev' },
              { id: 'group-2', email: 'group2@obilabs.dev' },
            ],
          },
        });

        // Mock members delete
        mockMembersDelete.mockResolvedValue({});

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('remove_from_groups');
        expect(mockGroupsList).toHaveBeenCalledWith(expect.objectContaining({
          userKey: config.person_email,
        }));
        expect(mockMembersDelete).toHaveBeenCalledTimes(2);
      });

      // The step reads every page of the user's groups before removing any, and
      // is not reported done unless every removal worked.
      const groupsStepSetup = () => {
        mockQuery.mockResolvedValueOnce({ rows: [{ admin_email: 'admin@obilabs.dev' }] });
        mockQuery.mockResolvedValueOnce({
          rows: [{
            service_account_key: JSON.stringify({
              type: 'service_account',
              client_email: 'test@project.iam.gserviceaccount.com',
              private_key: 'test-key',
            }),
          }],
        });
        mockQuery.mockResolvedValueOnce({ rows: [{ admin_email: 'admin@obilabs.dev' }] });
        return { ...baseConfig, remove_from_all_groups: true } as OffboardingConfig;
      };

      it('removes the user from the groups on every page', async () => {
        const config = groupsStepSetup();
        mockGroupsList
          .mockResolvedValueOnce({ data: { groups: [{ id: 'group-1', email: 'g1@obilabs.dev' }, { id: 'group-2', email: 'g2@obilabs.dev' }], nextPageToken: 'p2' } })
          .mockResolvedValueOnce({ data: { groups: [{ id: 'group-3', email: 'g3@obilabs.dev' }] } });
        mockMembersDelete.mockResolvedValue({});

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(mockGroupsList).toHaveBeenCalledTimes(2);
        expect(mockGroupsList.mock.calls[1][0]).toMatchObject({ userKey: config.person_email, pageToken: 'p2' });
        expect(mockMembersDelete.mock.calls.map((c: any[]) => c[0].groupKey)).toEqual(['group-1', 'group-2', 'group-3']);
        expect(result.stepsCompleted).toContain('remove_from_groups');
      });

      it('a failed page fails the step and removes nothing', async () => {
        const config = groupsStepSetup();
        mockGroupsList
          .mockResolvedValueOnce({ data: { groups: [{ id: 'group-1', email: 'g1@obilabs.dev' }], nextPageToken: 'p2' } })
          .mockRejectedValueOnce(new Error('Backend Error'));
        mockMembersDelete.mockResolvedValue({});

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(mockMembersDelete).not.toHaveBeenCalled();
        expect(result.stepsFailed).toContain('remove_from_groups');
        expect(result.stepsCompleted).not.toContain('remove_from_groups');
      });

      it('a removal that fails fails the step and names the group', async () => {
        const config = groupsStepSetup();
        mockGroupsList.mockResolvedValueOnce({
          data: { groups: [{ id: 'group-1', email: 'g1@obilabs.dev' }, { id: 'group-2', email: 'g2@obilabs.dev' }] },
        });
        mockMembersDelete
          .mockResolvedValueOnce({})
          .mockRejectedValueOnce(new Error('Not Authorized'));

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(mockMembersDelete).toHaveBeenCalledTimes(2);
        expect(result.stepsFailed).toContain('remove_from_groups');
        expect(result.stepsCompleted).not.toContain('remove_from_groups');
        const message = result.errors.find((e) => e.includes('Failed to remove from groups'));
        expect(message).toMatch(/g2@obilabs\.dev/);
        expect(message).not.toMatch(/g1@obilabs\.dev/);
      });

      it('should skip group removal when disabled', async () => {
        const config: OffboardingConfig = {
          ...baseConfig,
          remove_from_all_groups: false,
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsSkipped).toContain('remove_from_groups');
        expect(mockGroupsList).not.toHaveBeenCalled();
      });
    });

    describe('revokeOAuthTokens', () => {
      it('should revoke OAuth tokens when enabled', async () => {
        const config: OffboardingConfig = {
          ...baseConfig,
          revoke_oauth_tokens: true,
        };

        // Self-lockout guard reads the admin email first (departing != admin -> allowed)
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock GW credentials
        mockQuery.mockResolvedValueOnce({
          rows: [{
            service_account_key: JSON.stringify({
              type: 'service_account',
              client_email: 'test@project.iam.gserviceaccount.com',
              private_key: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
            }),
          }],
        });

        // Mock admin email
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock tokens list
        mockTokensList.mockResolvedValueOnce({
          data: {
            items: [
              { clientId: 'client-1' },
              { clientId: 'client-2' },
            ],
          },
        });

        // Mock tokens delete
        mockTokensDelete.mockResolvedValue({});

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('revoke_oauth_tokens');
        expect(mockTokensDelete).toHaveBeenCalledTimes(2);
      });
    });

    describe('signOutAllDevices', () => {
      it('should sign out all devices when enabled', async () => {
        const config: OffboardingConfig = {
          ...baseConfig,
          sign_out_all_devices: true,
        };

        // Self-lockout guard reads the admin email first (departing != admin -> allowed)
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock GW credentials
        mockQuery.mockResolvedValueOnce({
          rows: [{
            service_account_key: JSON.stringify({
              type: 'service_account',
              client_email: 'test@project.iam.gserviceaccount.com',
              private_key: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
            }),
          }],
        });

        // Mock admin email
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock signOut
        mockUsersSignOut.mockResolvedValue({});

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('sign_out_devices');
        expect(mockUsersSignOut).toHaveBeenCalledWith({
          userKey: config.person_email,
        });
      });
    });

    describe('resetPassword', () => {
      it('should reset password when enabled', async () => {
        const config: OffboardingConfig = {
          ...baseConfig,
          reset_password: true,
        };

        // Self-lockout guard reads the admin email first (departing != admin -> allowed)
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock GW credentials
        mockQuery.mockResolvedValueOnce({
          rows: [{
            service_account_key: JSON.stringify({
              type: 'service_account',
              client_email: 'test@project.iam.gserviceaccount.com',
              private_key: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
            }),
          }],
        });

        // Mock admin email
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock users update
        mockUsersUpdate.mockResolvedValue({});

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('reset_password');
        expect(mockUsersUpdate).toHaveBeenCalledWith({
          userKey: config.person_email,
          requestBody: expect.objectContaining({
            password: expect.any(String),
            changePasswordAtNextLogin: true,
          }),
        });
      });

      it('does not force a password change when the template grants delegation (delegates would get a 401)', async () => {
        const config: OffboardingConfig = {
          ...baseConfig,
          reset_password: true,
          email_delegate_enabled: true,
        };

        // Self-lockout guard reads the admin email first (departing != admin -> allowed)
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock GW credentials
        mockQuery.mockResolvedValueOnce({
          rows: [{
            service_account_key: JSON.stringify({
              type: 'service_account',
              client_email: 'test@project.iam.gserviceaccount.com',
              private_key: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
            }),
          }],
        });

        // Mock admin email
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock users update
        mockUsersUpdate.mockResolvedValue({});

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('reset_password');
        expect(mockUsersUpdate).toHaveBeenCalledWith({
          userKey: config.person_email,
          requestBody: expect.objectContaining({
            password: expect.any(String),
            changePasswordAtNextLogin: false,
          }),
        });
      });
    });

    describe('suspendAccount', () => {
      it('should suspend account immediately when configured', async () => {
        const config: OffboardingConfig = {
          ...baseConfig,
          account_action: 'suspend_immediately',
        };

        // Self-lockout guard reads the admin email first (departing != admin -> allowed)
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock GW credentials
        mockQuery.mockResolvedValueOnce({
          rows: [{
            service_account_key: JSON.stringify({
              type: 'service_account',
              client_email: 'test@project.iam.gserviceaccount.com',
              private_key: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
            }),
          }],
        });

        // Mock admin email
        mockQuery.mockResolvedValueOnce({
          rows: [{ admin_email: 'admin@obilabs.dev' }],
        });

        // Mock users update for suspension
        mockUsersUpdate.mockResolvedValue({});

        // Mock Helios user status update
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('suspend_account');
        expect(mockUsersUpdate).toHaveBeenCalledWith({
          userKey: config.person_email,
          requestBody: {
            suspended: true,
          },
        });
        // The person is signed out of Helios as well: their sessions are removed.
        expect(mockQuery).toHaveBeenCalledWith(
          expect.stringContaining('helios_suspend_account'),
          [config.person_id, 'deactivated', 'offboarding', null]
        );
        expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('core_end_sessions'), [config.person_id]);
        // A suspension does not cancel setup links; the link itself is refused while suspended.
        expect(mockQuery).not.toHaveBeenCalledWith(expect.stringContaining('DELETE FROM password_setup_tokens'), expect.anything());
      });

      it('should skip suspension when set to suspend_on_last_day', async () => {
        const config: OffboardingConfig = {
          ...baseConfig,
          account_action: 'suspend_on_last_day',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsSkipped).toContain('suspend_account');
      });
    });

    // ---------------------------------------------------------------------
    // Google-touching lifecycle steps: Drive/Calendar Data Transfer, Gmail
    // forwarding, and Gmail mailbox delegation. The Google layer is mocked;
    // these prove the CORRECT request shapes (incl. the Data Transfer
    // application IDs, historically swapped) and graceful per-step failure.
    // ---------------------------------------------------------------------

    // Route DB reads by SQL text so query ordering across steps stays robust.
    const SA_KEY_JSON = JSON.stringify({
      type: 'service_account',
      client_email: 'sa@project.iam.gserviceaccount.com',
      private_key: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
    });
    function primeGoogleDb(): void {
      mockQuery.mockImplementation(async (text: string) => {
        if (typeof text === 'string' && text.includes('service_account_key')) {
          return { rows: [{ service_account_key: SA_KEY_JSON }] };
        }
        if (typeof text === 'string' && text.includes('admin_email')) {
          // The stored binding: admin email and domain (both NOT NULL).
          return { rows: [{ admin_email: 'admin@obilabs.dev', domain: 'obilabs.dev' }] };
        }
        if (typeof text === 'string' && text.includes('FROM person_directory')) {
          return { rows: [{ email: 'successor@obilabs.dev' }] };
        }
        return { rows: [] };
      });
    }
    function primeUserIds(): void {
      const ids: Record<string, string> = {
        'departing@obilabs.dev': '1001',
        'manager@obilabs.dev': '2002',
        'successor@obilabs.dev': '3003',
      };
      mockUsersGet.mockImplementation(async ({ userKey }: any) => ({
        data: { id: ids[userKey] ?? '9999' },
      }));
    }

    describe('handleDriveTransfer (Data Transfer API)', () => {
      it('transfers Drive AND Calendar to the manager with the correct application IDs', async () => {
        primeGoogleDb();
        primeUserIds();
        mockTransfersInsert.mockResolvedValue({ data: { id: 'transfer-123' } });

        const config: OffboardingConfig = {
          ...baseConfig,
          drive_action: 'transfer_manager',
          calendar_transfer_meeting_ownership: true,
          manager_email: 'manager@obilabs.dev',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('transfer_drive_files');
        expect(mockTransfersInsert).toHaveBeenCalledTimes(1);

        const requestBody = mockTransfersInsert.mock.calls[0][0].requestBody;
        // Owners keyed by immutable numeric ID (resolved via directory users.get).
        expect(requestBody.oldOwnerUserId).toBe('1001');
        expect(requestBody.newOwnerUserId).toBe('2002');

        const appIds = requestBody.applicationDataTransfers.map((a: any) => a.applicationId);
        // Regression guard for the swap bug: Drive is 55656082996, NOT 435070579839.
        expect(appIds).toContain('55656082996'); // Drive
        expect(appIds).toContain('435070579839'); // Calendar
        expect(appIds).not.toContain(undefined);

        const drive = requestBody.applicationDataTransfers.find(
          (a: any) => a.applicationId === '55656082996'
        );
        expect(drive.applicationTransferParams).toEqual([
          { key: 'PRIVACY_LEVEL', value: ['PRIVATE', 'SHARED'] },
        ]);
      });

      it('transfers Drive only (no Calendar) to an explicit user when calendar transfer is off', async () => {
        primeGoogleDb();
        primeUserIds();
        mockTransfersInsert.mockResolvedValue({ data: { id: 'transfer-xyz' } });

        const config: OffboardingConfig = {
          ...baseConfig,
          drive_action: 'transfer_user',
          drive_transfer_to_person_id: 'successor-user-id',
          calendar_transfer_meeting_ownership: false,
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('transfer_drive_files');
        const requestBody = mockTransfersInsert.mock.calls[0][0].requestBody;
        const appIds = requestBody.applicationDataTransfers.map((a: any) => a.applicationId);
        expect(appIds).toEqual(['55656082996']); // Drive only
        expect(requestBody.newOwnerUserId).toBe('3003'); // resolved successor
      });

      it('marks the drive step failed WITHOUT aborting the offboard when the transfer API errors', async () => {
        primeGoogleDb();
        primeUserIds();
        mockTransfersInsert.mockRejectedValueOnce(new Error('transfer quota exceeded'));

        const config: OffboardingConfig = {
          ...baseConfig,
          drive_action: 'transfer_manager',
          manager_email: 'manager@obilabs.dev',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.success).toBe(false);
        expect(result.stepsFailed).toContain('transfer_drive_files');
        expect(result.errors.some((e) => e.includes('transfer quota exceeded'))).toBe(true);
        expect(mockLogFailure).toHaveBeenCalledWith(
          testOrgId,
          'offboard',
          'transfer_drive_files',
          expect.any(Error),
          expect.any(Object)
        );
        // The offboard still ran to completion rather than aborting.
        expect(result.stepsCompleted).toContain('finalize');
      });

      it('does not call the Data Transfer API for a non-transfer drive action (archive)', async () => {
        primeGoogleDb();
        primeUserIds();

        const config: OffboardingConfig = {
          ...baseConfig,
          drive_action: 'archive',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        // This test used to assert stepsCompleted CONTAINED transfer_drive_files for
        // 'archive' -- it pinned the bug. Nothing is archived (archive has no
        // implementation), so reporting the step as completed told the admin a copy
        // existed when none did. It must be skipped, and say why.
        expect(result.stepsCompleted).not.toContain('transfer_drive_files');
        expect(result.stepsSkipped).toContain('transfer_drive_files');
        expect(result.errors.join(' ')).toMatch(/Archive to a Shared Drive is not implemented/);
        expect(result.success).toBe(true); // a note for the admin, not a failed offboarding
        expect(mockTransfersInsert).not.toHaveBeenCalled();
      });

      it('reports timed Drive deletion as not done rather than as completed', async () => {
        primeGoogleDb();
        primeUserIds();

        const config: OffboardingConfig = { ...baseConfig, drive_action: 'delete' };
        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).not.toContain('transfer_drive_files');
        expect(result.stepsSkipped).toContain('transfer_drive_files');
        expect(result.errors.join(' ')).toMatch(/Nothing was scheduled/);
        expect(mockTransfersInsert).not.toHaveBeenCalled();
      });

      it('never claims shared-drive removal it did not perform', async () => {
        primeGoogleDb();
        primeUserIds();

        const config: OffboardingConfig = { ...baseConfig, drive_action: 'keep', remove_from_shared_drives: true };
        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).not.toContain('remove_from_shared_drives');
        expect(result.stepsSkipped).toContain('remove_from_shared_drives');
        expect(result.errors.join(' ')).toMatch(/NOT removed from any shared drive/);
      });
    });

    describe('setupEmailForwarding + mailbox delegation', () => {
      it('registers a forwarding address, enables auto-forwarding, and delegates the mailbox to the manager', async () => {
        primeGoogleDb();
        mockForwardingAddressesCreate.mockResolvedValue({});
        mockUpdateAutoForwarding.mockResolvedValue({});
        mockDelegatesCreate.mockResolvedValue({});

        const config: OffboardingConfig = {
          ...baseConfig,
          email_action: 'forward_manager',
          manager_email: 'manager@obilabs.dev',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('setup_email_forwarding');
        expect(result.stepsCompleted).toContain('setup_mailbox_delegation');

        // Gmail settings impersonate the DEPARTING user (userId), never the admin.
        expect(mockForwardingAddressesCreate).toHaveBeenCalledWith({
          userId: 'departing@obilabs.dev',
          requestBody: { forwardingEmail: 'manager@obilabs.dev' },
        });
        expect(mockUpdateAutoForwarding).toHaveBeenCalledWith({
          userId: 'departing@obilabs.dev',
          requestBody: expect.objectContaining({
            enabled: true,
            emailAddress: 'manager@obilabs.dev',
            disposition: 'leaveInInbox',
          }),
        });
        expect(mockDelegatesCreate).toHaveBeenCalledWith({
          userId: 'departing@obilabs.dev',
          requestBody: { delegateEmail: 'manager@obilabs.dev' },
        });
      });

      it('mints the mailbox token with every scope the scope table says forwarding needs', async () => {
        // The console reaches the same two Google calls through the proxy and
        // the scope table; this step mints its own token. Both must cover what
        // Google asks for, or one works and the other answers 403.
        primeGoogleDb();
        mockForwardingAddressesCreate.mockResolvedValue({});
        mockUpdateAutoForwarding.mockResolvedValue({});
        mockDelegatesCreate.mockResolvedValue({});

        await userOffboardingService.executeOffboarding(testOrgId, {
          ...baseConfig,
          email_action: 'forward_manager',
          manager_email: 'manager@obilabs.dev',
        });

        const mailbox = (MockJWT as unknown as jest.Mock).mock.calls
          .map((c) => c[0] as { subject?: string; scopes?: string[] })
          .filter((o) => o?.subject === 'departing@obilabs.dev');
        expect(mailbox.length).toBeGreaterThan(0);
        const needed = [
          ...googleScopesForPath('POST', 'gmail/v1/users/departing%40obilabs.dev/settings/forwardingAddresses').scopes,
          ...googleScopesForPath('PUT', 'gmail/v1/users/departing%40obilabs.dev/settings/autoForwarding').scopes,
        ];
        for (const client of mailbox) {
          for (const scope of needed) expect(client.scopes).toContain(scope);
        }
      });

      it('forwards + delegates to the explicit forward-user when emailAction is forward_user', async () => {
        primeGoogleDb();
        mockForwardingAddressesCreate.mockResolvedValue({});
        mockUpdateAutoForwarding.mockResolvedValue({});
        mockDelegatesCreate.mockResolvedValue({});

        const config: OffboardingConfig = {
          ...baseConfig,
          email_action: 'forward_user',
          email_forward_to_person_id: 'successor-user-id',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(mockForwardingAddressesCreate).toHaveBeenCalledWith({
          userId: 'departing@obilabs.dev',
          requestBody: { forwardingEmail: 'successor@obilabs.dev' },
        });
        expect(mockDelegatesCreate).toHaveBeenCalledWith({
          userId: 'departing@obilabs.dev',
          requestBody: { delegateEmail: 'successor@obilabs.dev' },
        });
        expect(result.stepsCompleted).toContain('setup_mailbox_delegation');
      });

      it('fails forwarding gracefully — delegation still runs and the offboard finalizes', async () => {
        primeGoogleDb();
        mockForwardingAddressesCreate.mockRejectedValueOnce(new Error('forwarding not permitted'));
        mockDelegatesCreate.mockResolvedValue({});

        const config: OffboardingConfig = {
          ...baseConfig,
          email_action: 'forward_manager',
          manager_email: 'manager@obilabs.dev',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsFailed).toContain('setup_email_forwarding');
        // Independent step: delegation is unaffected by the forwarding failure.
        expect(result.stepsCompleted).toContain('setup_mailbox_delegation');
        expect(result.stepsCompleted).toContain('finalize');
        expect(result.success).toBe(false);
        expect(mockLogFailure).toHaveBeenCalledWith(
          testOrgId,
          'offboard',
          'setup_email_forwarding',
          expect.any(Error),
          expect.any(Object)
        );
      });

      it('skips forwarding and delegation entirely when emailAction is keep', async () => {
        primeGoogleDb();

        const result = await userOffboardingService.executeOffboarding(testOrgId, baseConfig);

        expect(result.stepsSkipped).toContain('setup_email_forwarding');
        expect(result.stepsSkipped).toContain('setup_mailbox_delegation');
        expect(mockForwardingAddressesCreate).not.toHaveBeenCalled();
        expect(mockDelegatesCreate).not.toHaveBeenCalled();
      });
    });

    // ---------------------------------------------------------------------
    // Newly-wired offboarding primitives delegated to googleWorkspaceService:
    // auto-reply (vacation responder), future-event cancellation, add-to-group,
    // move-to-OU, and guarded/deferrable account deletion. The Google service is
    // mocked; these prove the orchestrator invokes the right primitive with the
    // right args, gates each on its config flag, and fails a step gracefully
    // without aborting the offboard.
    // ---------------------------------------------------------------------

    describe('what each step records in the log', () => {
      it('writes snake_case details, field by field', async () => {
        primeGoogleDb();
        primeUserIds();
        mockResolveLocalUser.mockResolvedValueOnce({ id: 'user-to-offboard', email: 'departing@obilabs.dev', google_workspace_id: '1001' });
        mockTransfersInsert.mockResolvedValue({ data: { id: 'transfer-1' } });
        mockForwardingAddressesCreate.mockResolvedValue({ data: { verificationStatus: 'accepted' } });
        mockUpdateAutoForwarding.mockResolvedValue({});
        mockDelegatesCreate.mockResolvedValue({ data: { verificationStatus: 'accepted' } });
        mockCancelFutureEvents.mockResolvedValue({ success: true, cancelledCount: 2, declinedCount: 3 });
        mockPreserveUserWithVault.mockResolvedValue({ success: true, matterId: 'm1', holdIds: ['h1'] });

        await userOffboardingService.executeOffboarding(testOrgId, {
          ...baseConfig, drive_action: 'transfer_manager', email_action: 'forward_manager', email_delegate_enabled: true, cancel_future_events: true,
          offboarded_group_email: 'left@obilabs.dev', org_unit_path: '/Left', preserve_with_vault: true, delete_account: true, delete_after_days: 30,
        });

        const details = Object.fromEntries(mockLogSuccess.mock.calls.map((c) => [c[2], c[3].details]));
        const keys = (step: string) => Object.keys(details[step] ?? {}).sort();
        expect(details.snapshot_account).toEqual({ snapshot_id: 'snap', partial: [] });
        expect(details.transfer_drive_files).toMatchObject({ transfer_id: 'transfer-1', transfer_confirmed: true, transfer_status: 'completed', application_statuses: [{ application_id: '55656082996', status: 'completed' }] });
        expect(keys('transfer_drive_files')).toEqual(['action', 'application_ids', 'application_statuses', 'new_owner_email', 'transfer_confirmed', 'transfer_id', 'transfer_status', 'transferred']);
        expect(keys('setup_email_forwarding')).toEqual(['duration_days', 'forward_to', 'from']);
        expect(keys('setup_mailbox_delegation')).toEqual(['delegate', 'mailbox']);
        expect(details.cancel_future_events).toEqual({ cancelled_count: 2, declined_count: 3 });
        expect(details.move_to_org_unit).toEqual({ org_unit_path: '/Left' });
        expect(details.preserve_vault).toEqual({ matter_id: 'm1', hold_ids: ['h1'] });
        expect(details.schedule_account_deletion).toEqual({ deleted: false, deferred: true, delete_after_days: 30, scheduled_for: expect.any(String) });
        expect(details.finalize).toEqual({ steps_completed: expect.any(Number), steps_failed: expect.any(Number), steps_skipped: expect.any(Number) });
      });
    });

    describe('setAutoReply (vacation responder wiring)', () => {
      it('sets the vacation responder via googleWorkspaceService, impersonating the departing user', async () => {
        primeGoogleDb();
        mockSetVacationResponder.mockResolvedValue({ success: true });

        const config: OffboardingConfig = {
          ...baseConfig,
          email_action: 'auto_reply',
          email_auto_reply_message: 'I have left the company. Please contact my manager.',
          email_auto_reply_subject: 'No longer with the company',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('set_auto_reply');
        expect(mockSetVacationResponder).toHaveBeenCalledWith(
          testOrgId,
          'departing@obilabs.dev',
          expect.objectContaining({
            subject: 'No longer with the company',
            body: 'I have left the company. Please contact my manager.',
          })
        );
      });

      it('marks the auto-reply step failed (without aborting) when the vacation responder fails', async () => {
        primeGoogleDb();
        mockSetVacationResponder.mockResolvedValue({ success: false, error: 'user suspended' });

        const config: OffboardingConfig = {
          ...baseConfig,
          email_action: 'auto_reply',
          email_auto_reply_message: 'Gone.',
          email_auto_reply_subject: 'Gone',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsFailed).toContain('set_auto_reply');
        expect(result.success).toBe(false);
        expect(result.stepsCompleted).toContain('finalize');
      });

      it('skips auto-reply when emailAction is not auto_reply', async () => {
        primeGoogleDb();

        const result = await userOffboardingService.executeOffboarding(testOrgId, baseConfig);

        expect(result.stepsSkipped).toContain('set_auto_reply');
        expect(mockSetVacationResponder).not.toHaveBeenCalled();
      });
    });

    describe('cancelFutureEvents wiring', () => {
      it('cancels future calendar events when cancelFutureEvents is set', async () => {
        primeGoogleDb();
        mockCancelFutureEvents.mockResolvedValue({ success: true, cancelledCount: 2, declinedCount: 3 });

        const config: OffboardingConfig = {
          ...baseConfig,
          cancel_future_events: true,
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('cancel_future_events');
        expect(mockCancelFutureEvents).toHaveBeenCalledWith(testOrgId, 'departing@obilabs.dev', expect.objectContaining({ skipOrganized: expect.any(Boolean) }));
      });

      it('also runs via the pre-existing (previously inert) calendarDeclineFutureMeetings flag', async () => {
        primeGoogleDb();
        mockCancelFutureEvents.mockResolvedValue({ success: true, cancelledCount: 0, declinedCount: 0 });

        const config: OffboardingConfig = {
          ...baseConfig,
          calendar_decline_future_meetings: true,
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('cancel_future_events');
        expect(mockCancelFutureEvents).toHaveBeenCalledTimes(1);
      });

      it('skips calendar cancellation when neither flag is set', async () => {
        primeGoogleDb();

        const result = await userOffboardingService.executeOffboarding(testOrgId, baseConfig);

        expect(result.stepsSkipped).toContain('cancel_future_events');
        expect(mockCancelFutureEvents).not.toHaveBeenCalled();
      });

      it('skips the calendar step, with the reason, for an account that has no calendar yet', async () => {
        primeGoogleDb();
        mockCancelFutureEvents.mockResolvedValue({ success: true, cancelledCount: 0, declinedCount: 0, noCalendar: true });

        const config: OffboardingConfig = { ...baseConfig, cancel_future_events: true };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsSkipped).toContain('cancel_future_events');
        expect(result.stepsCompleted).not.toContain('cancel_future_events');
        expect(result.stepsFailed).not.toContain('cancel_future_events');
        expect(result.errors.join(' ')).not.toMatch(/calendar/i);
        expect(mockLogSkipped).toHaveBeenCalledWith(
          testOrgId,
          'offboard',
          'cancel_future_events',
          'departing@obilabs.dev has no Google Calendar yet, so there were no events to cancel.',
          expect.anything()
        );
      });

      it('marks the calendar step failed without aborting when the sweep errors', async () => {
        primeGoogleDb();
        mockCancelFutureEvents.mockResolvedValue({ success: false, error: 'calendar api down' });

        const config: OffboardingConfig = { ...baseConfig, cancel_future_events: true };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsFailed).toContain('cancel_future_events');
        expect(result.stepsCompleted).toContain('finalize');
        expect(result.success).toBe(false);
      });
    });

    describe('addToOffboardedGroup wiring', () => {
      it('adds the departing user to the configured offboarded group', async () => {
        primeGoogleDb();
        mockAddUserToGroup.mockResolvedValue({ success: true });

        const config: OffboardingConfig = {
          ...baseConfig,
          offboarded_group_email: 'offboarded@obilabs.dev',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('add_to_offboarded_group');
        expect(mockAddUserToGroup).toHaveBeenCalledWith(
          testOrgId,
          'departing@obilabs.dev',
          'offboarded@obilabs.dev'
        );
      });

      it('skips when no offboarded group is configured', async () => {
        primeGoogleDb();

        const result = await userOffboardingService.executeOffboarding(testOrgId, baseConfig);

        expect(result.stepsSkipped).toContain('add_to_offboarded_group');
        expect(mockAddUserToGroup).not.toHaveBeenCalled();
      });
    });

    describe('moveToOrgUnit wiring', () => {
      it('moves the departing user into the configured org unit', async () => {
        primeGoogleDb();
        mockSetOrgUnit.mockResolvedValue({ success: true });

        const config: OffboardingConfig = {
          ...baseConfig,
          org_unit_path: '/Offboarded',
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('move_to_org_unit');
        expect(mockSetOrgUnit).toHaveBeenCalledWith(testOrgId, 'departing@obilabs.dev', '/Offboarded');
      });

      it('skips when no org unit is configured', async () => {
        primeGoogleDb();

        const result = await userOffboardingService.executeOffboarding(testOrgId, baseConfig);

        expect(result.stepsSkipped).toContain('move_to_org_unit');
        expect(mockSetOrgUnit).not.toHaveBeenCalled();
      });
    });

    describe('account deletion (opt-in, guarded, deferrable)', () => {
      it('DEFERS deletion by default: records intent and never calls deleteUser', async () => {
        primeGoogleDb();

        const config: OffboardingConfig = {
          ...baseConfig,
          delete_account: true,
          delete_after_days: 30,
          // deleteImmediately not set -> deferral
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('schedule_account_deletion');
        expect(result.stepsCompleted).not.toContain('delete_account');
        expect(mockDeleteUser).not.toHaveBeenCalled();
        // Intent recorded in the audit log with the scheduled deletion window.
        expect(mockLogSuccess).toHaveBeenCalledWith(
          testOrgId,
          'offboard',
          'schedule_account_deletion',
          expect.objectContaining({
            details: expect.objectContaining({ deferred: true, delete_after_days: 30 }),
          })
        );
      });

      it('HARD-DELETES inline only with the explicit immediate flag', async () => {
        primeGoogleDb();
        mockDeleteUser.mockResolvedValue({ success: true });

        const config: OffboardingConfig = {
          ...baseConfig,
          delete_account: true,
          delete_immediately: true,
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsCompleted).toContain('delete_account');
        expect(mockDeleteUser).toHaveBeenCalledWith(testOrgId, 'departing@obilabs.dev');
        // The person is signed out of Helios as well: their sessions are removed.
        expect(mockQuery).toHaveBeenCalledWith('SELECT helios_delete_person($1, $2, $3) AS done', [config.person_id, null, 'offboarding']);
        expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('core_end_sessions'), [config.person_id]);
        // ...and the password setup links they have not used are cancelled.
        expect(mockQuery).toHaveBeenCalledWith(
          expect.stringContaining('DELETE FROM password_setup_tokens'),
          [config.person_id, null]
        );
      });

      it('skips deletion entirely when deleteAccount is false (suspend remains the default)', async () => {
        primeGoogleDb();

        const result = await userOffboardingService.executeOffboarding(testOrgId, baseConfig);

        expect(result.stepsSkipped).toContain('delete_account');
        expect(mockDeleteUser).not.toHaveBeenCalled();
      });

      it('marks the delete step failed (without aborting) when deleteUser fails', async () => {
        primeGoogleDb();
        mockDeleteUser.mockResolvedValue({ success: false, error: 'protected admin' });

        const config: OffboardingConfig = {
          ...baseConfig,
          delete_account: true,
          delete_immediately: true,
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config);

        expect(result.stepsFailed).toContain('delete_account');
        expect(result.success).toBe(false);
        expect(result.stepsCompleted).toContain('finalize');
      });
    });

    describe('executeFromTemplate', () => {
      it('should execute offboarding from template', async () => {
        // Mock getTemplate
        const mockTemplate = {
          id: 'template-1',
          organization_id: testOrgId,
          name: 'Standard',
          drive_action: 'keep',
          drive_delete_after_days: 90,
          email_action: 'keep',
          email_forward_duration_days: 30,
          email_auto_reply_message: null as any,
          email_auto_reply_subject: null as any,
          calendar_decline_future_meetings: false,
          calendar_transfer_meeting_ownership: false,
          calendar_transfer_to_manager: false,
          remove_from_all_groups: false,
          remove_from_shared_drives: false,
          revoke_oauth_tokens: false,
          revoke_app_passwords: false,
          sign_out_all_devices: false,
          reset_password: false,
          remove_signature: false,
          set_offboarding_signature: false,
          wipe_mobile_devices: false,
          wipe_requires_confirmation: true,
          account_action: 'keep_active',
          delete_account: false,
          delete_after_days: 90,
          license_action: 'keep',
          notify_manager: false,
          notify_it_admin: false,
          notify_hr: false,
          notification_email_addresses: [] as any,
          is_active: true,
          is_default: true,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockTemplate] });

        // Mock user lookup
        mockQuery.mockResolvedValueOnce({
          rows: [{ email: 'departing@obilabs.dev', reports_to_id: 'manager-id' }],
        });

        // Mock manager email lookup
        mockQuery.mockResolvedValueOnce({
          rows: [{ email: 'manager@obilabs.dev' }],
        });

        const result = await userOffboardingService.executeFromTemplate(
          testOrgId,
          'template-1',
          'user-id'
        );

        expect(result.success).toBe(true);
        expect(result.stepsCompleted).toContain('validate_config');
      });

      it('should return error if template not found', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const result = await userOffboardingService.executeFromTemplate(
          testOrgId,
          'nonexistent',
          'user-id'
        );

        expect(result.success).toBe(false);
        expect(result.errors).toContain('Template not found');
      });

      it('should return error if user not found', async () => {
        // Mock template found
        const mockTemplate = {
          id: 'template-1',
          organization_id: testOrgId,
          name: 'Standard',
          drive_action: 'keep',
          email_action: 'keep',
          email_forward_duration_days: 30,
          calendar_decline_future_meetings: false,
          calendar_transfer_meeting_ownership: false,
          calendar_transfer_to_manager: false,
          remove_from_all_groups: false,
          remove_from_shared_drives: false,
          revoke_oauth_tokens: false,
          revoke_app_passwords: false,
          sign_out_all_devices: false,
          reset_password: false,
          remove_signature: false,
          set_offboarding_signature: false,
          wipe_mobile_devices: false,
          wipe_requires_confirmation: true,
          account_action: 'keep_active',
          delete_account: false,
          delete_after_days: 90,
          license_action: 'keep',
          notify_manager: false,
          notify_it_admin: false,
          notify_hr: false,
          notification_email_addresses: [] as any,
          is_active: true,
          is_default: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockTemplate] });

        // Mock user not found
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const result = await userOffboardingService.executeFromTemplate(
          testOrgId,
          'template-1',
          'nonexistent-user'
        );

        expect(result.success).toBe(false);
        expect(result.errors).toContain('User not found');
      });
    });

    // ---------------------------------------------------------------------
    // Two-tier offboarding knobs: an org POLICY supplies defaults that a
    // per-offboard config overrides. The orchestrator merges the policy into the
    // config (pure, no extra DB read) and honors the effective values.
    // ---------------------------------------------------------------------

    describe('resolveOffboardingPolicy', () => {
      it('returns the built-in defaults when no policy is stored', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const policy = await userOffboardingService.resolveOffboardingPolicy(testOrgId);

        expect(policy.delete_after_days).toBe(90);
        expect(policy.cancel_future_events).toBe(false);
        expect(policy.target_org_unit_path).toBeUndefined();
        expect(policy.offboarded_group_email).toBeUndefined();
      });

      it('merges a stored policy over the defaults', async () => {
        mockQuery.mockResolvedValueOnce({
          rows: [{ value: JSON.stringify({ target_org_unit_path: '/Gone', delete_after_days: 7 }) }],
        });

        const policy = await userOffboardingService.resolveOffboardingPolicy(testOrgId);

        expect(policy.target_org_unit_path).toBe('/Gone');
        expect(policy.delete_after_days).toBe(7);
        // Fields the stored policy did not set keep their defaults.
        expect(policy.cancel_future_events).toBe(false);
      });

      it('falls back to defaults when the settings read throws', async () => {
        mockQuery.mockRejectedValueOnce(new Error('db down'));

        const policy = await userOffboardingService.resolveOffboardingPolicy(testOrgId);

        expect(policy.delete_after_days).toBe(90);
        expect(policy.cancel_future_events).toBe(false);
      });
    });

    describe('offboarding policy (two-tier knobs)', () => {
      const policy = {
        target_org_unit_path: '/Offboarded',
        offboarded_group_email: 'offboarded@obilabs.dev',
        auto_reply_template: 'Policy auto-reply body',
        auto_reply_subject: 'Policy subject',
        delete_after_days: 30,
        cancel_future_events: true,
      };

      it('fills unset config fields from the policy and honors them (OU move, group, cancel-events)', async () => {
        primeGoogleDb();

        // baseConfig leaves orgUnitPath / offboardedGroupEmail / cancelFutureEvents unset.
        const result = await userOffboardingService.executeOffboarding(testOrgId, baseConfig, { policy });

        expect(result.stepsCompleted).toContain('move_to_org_unit');
        expect(mockSetOrgUnit).toHaveBeenCalledWith(testOrgId, 'departing@obilabs.dev', '/Offboarded');

        expect(result.stepsCompleted).toContain('add_to_offboarded_group');
        expect(mockAddUserToGroup).toHaveBeenCalledWith(
          testOrgId,
          'departing@obilabs.dev',
          'offboarded@obilabs.dev'
        );

        expect(result.stepsCompleted).toContain('cancel_future_events');
        expect(mockCancelFutureEvents).toHaveBeenCalledWith(testOrgId, 'departing@obilabs.dev', expect.objectContaining({ skipOrganized: expect.any(Boolean) }));
      });

      it('uses the policy auto-reply template when the config leaves the message unset', async () => {
        primeGoogleDb();

        const config: OffboardingConfig = { ...baseConfig, email_action: 'auto_reply' };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config, { policy });

        expect(result.stepsCompleted).toContain('set_auto_reply');
        expect(mockSetVacationResponder).toHaveBeenCalledWith(
          testOrgId,
          'departing@obilabs.dev',
          expect.objectContaining({ subject: 'Policy subject', body: 'Policy auto-reply body' })
        );
      });

      it('lets a per-offboard value OVERRIDE the policy default', async () => {
        primeGoogleDb();

        const config: OffboardingConfig = {
          ...baseConfig,
          org_unit_path: '/ExplicitOU', // beats policy.targetOrgUnitPath
          cancel_future_events: false, // explicit false beats policy true
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config, { policy });

        expect(mockSetOrgUnit).toHaveBeenCalledWith(testOrgId, 'departing@obilabs.dev', '/ExplicitOU');
        expect(result.stepsSkipped).toContain('cancel_future_events');
        expect(mockCancelFutureEvents).not.toHaveBeenCalled();
      });

      it('records the policy deleteAfterDays window on a deferred deletion', async () => {
        primeGoogleDb();

        const config: OffboardingConfig = {
          ...baseConfig,
          delete_account: true,
          delete_after_days: undefined, // policy (30) fills it; deferred (no immediate flag)
        };

        const result = await userOffboardingService.executeOffboarding(testOrgId, config, { policy });

        expect(result.stepsCompleted).toContain('schedule_account_deletion');
        expect(mockLogSuccess).toHaveBeenCalledWith(
          testOrgId,
          'offboard',
          'schedule_account_deletion',
          expect.objectContaining({
            details: expect.objectContaining({ deferred: true, delete_after_days: 30 }),
          })
        );
      });
    });

    describe('executeOffboardingFromConfig (raw config path)', () => {
      it('rejects input without a userEmail', async () => {
        const result = await userOffboardingService.executeOffboardingFromConfig(
          testOrgId,
          { person_email: '' } as any
        );

        expect(result.success).toBe(false);
        expect(result.errors).toContain('User email is required');
      });

      it('resolves the Helios userId from the email, applies policy, and runs the guarded orchestrator', async () => {
        // Route DB reads by SQL text so the entrypoint's extra lookups (userId,
        // policy) coexist with the orchestrator's credential/admin reads.
        mockQuery.mockImplementation(async (text: string) => {
          if (typeof text === 'string' && text.includes('FROM person_directory WHERE email')) {
            return { rows: [{ id: 'resolved-user-id', google_workspace_id: 'gw-123', microsoft_365_id: null }] };
          }
          if (typeof text === 'string' && text.includes('FROM organization_settings')) {
            return { rows: [{ value: JSON.stringify({ target_org_unit_path: '/Offboarded' }) }] };
          }
          if (typeof text === 'string' && text.includes('service_account_key')) {
            return { rows: [{ service_account_key: SA_KEY_JSON }] };
          }
          if (typeof text === 'string' && text.includes('admin_email')) {
            return { rows: [{ admin_email: 'admin@obilabs.dev' }] };
          }
          return { rows: [] };
        });

        const result = await userOffboardingService.executeOffboardingFromConfig(
          testOrgId,
          { person_email: 'departing@obilabs.dev', account_action: 'suspend_immediately' },
          { triggeredBy: 'user' }
        );

        // Suspend (the default) is honored...
        expect(result.stepsCompleted).toContain('suspend_account');
        expect(mockUsersUpdate).toHaveBeenCalledWith({
          userKey: 'departing@obilabs.dev',
          requestBody: { suspended: true },
        });

        // ...and the org policy OU move is applied even though the raw config
        // never set orgUnitPath (two-tier defaulting through the entrypoint).
        expect(result.stepsCompleted).toContain('move_to_org_unit');
        expect(mockSetOrgUnit).toHaveBeenCalledWith(testOrgId, 'departing@obilabs.dev', '/Offboarded');
      });

      it('SKIPS the Google suspend/delete steps for a Microsoft-only user (no google id) and still runs m365_offboard', async () => {
        // Recorded live 2026-09-07: an M365-only user's offboard failed its Google
        // steps with "Not Authorized" instead of skipping them.
        mockQuery.mockImplementation(async (text: string) => {
          if (typeof text === 'string' && text.includes('FROM person_directory WHERE email')) {
            return { rows: [{ id: 'ms-only-user', google_workspace_id: null, microsoft_365_id: 'ms-guid' }] };
          }
          if (typeof text === 'string' && text.includes('SELECT microsoft_365_id FROM person_directory')) {
            return { rows: [{ microsoft_365_id: 'ms-guid' }] };
          }
          return { rows: [] };
        });

        const result = await userOffboardingService.executeOffboardingFromConfig(
          testOrgId,
          { person_email: 'msonly@obilabs.dev', account_action: 'suspend_immediately', delete_account: true, delete_immediately: true },
          { triggeredBy: 'user' }
        );

        expect(result.stepsSkipped).toContain('suspend_account');
        expect(result.stepsSkipped).toContain('delete_account');
        expect(result.stepsFailed).not.toContain('suspend_account');
        expect(result.stepsFailed).not.toContain('delete_account');
        expect(mockUsersUpdate).not.toHaveBeenCalled();
        expect(mockDeleteUser).not.toHaveBeenCalled();
        // The skip is audited, not silent.
        expect(mockLogSkipped).toHaveBeenCalledWith(testOrgId, 'offboard', 'suspend_account', expect.stringMatching(/Microsoft 365 only/), expect.any(Object));
        expect(mockLogSkipped).toHaveBeenCalledWith(testOrgId, 'offboard', 'delete_account', expect.stringMatching(/Microsoft 365 only/), expect.any(Object));
      });

      it('keeps deletion OFF by default (suspend-only) on a bare raw config', async () => {
        primeGoogleDb();

        const result = await userOffboardingService.executeOffboardingFromConfig(
          testOrgId,
          { person_email: 'departing@obilabs.dev' },
          { triggeredBy: 'user' }
        );

        expect(result.stepsSkipped).toContain('delete_account');
        expect(mockDeleteUser).not.toHaveBeenCalled();
      });
    });
  });

  describe('Error Handling', () => {
    it('should handle Google API errors gracefully', async () => {
      const config: OffboardingConfig = {
        person_id: 'user-id',
        person_email: 'user@obilabs.dev',
        drive_action: 'keep',
        email_action: 'keep',
        email_forward_duration_days: 30,
        calendar_decline_future_meetings: false,
        calendar_transfer_meeting_ownership: false,
        remove_from_all_groups: true,
        remove_from_shared_drives: false,
        revoke_oauth_tokens: false,
        revoke_app_passwords: false,
        sign_out_all_devices: false,
        reset_password: false,
        remove_signature: false,
        set_offboarding_signature: false,
        wipe_mobile_devices: false,
        account_action: 'keep_active',
        delete_account: false,
        delete_after_days: 90,
        license_action: 'keep',
        notify_manager: false,
        notify_it_admin: false,
        notify_hr: false,
        notification_email_addresses: [],
      };

      // Mock GW credentials
      mockQuery.mockResolvedValueOnce({
        rows: [{
          service_account_key: JSON.stringify({
            type: 'service_account',
            client_email: 'test@project.iam.gserviceaccount.com',
            private_key: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
          }),
        }],
      });

      // Mock admin email
      mockQuery.mockResolvedValueOnce({
        rows: [{ admin_email: 'admin@obilabs.dev' }],
      });

      // Mock API error
      mockGroupsList.mockRejectedValueOnce(new Error('API rate limit exceeded'));

      const result = await userOffboardingService.executeOffboarding(testOrgId, config);

      // Should continue but mark step as failed
      expect(result.stepsFailed).toContain('remove_from_groups');
      expect(result.errors.some(e => e.includes('Failed to remove from groups'))).toBe(true);
      expect(mockLogFailure).toHaveBeenCalled();
    });

    it('should handle missing Google Workspace credentials', async () => {
      const config: OffboardingConfig = {
        person_id: 'user-id',
        person_email: 'user@obilabs.dev',
        drive_action: 'keep',
        email_action: 'keep',
        email_forward_duration_days: 30,
        calendar_decline_future_meetings: false,
        calendar_transfer_meeting_ownership: false,
        remove_from_all_groups: true,
        remove_from_shared_drives: false,
        revoke_oauth_tokens: false,
        revoke_app_passwords: false,
        sign_out_all_devices: false,
        reset_password: false,
        remove_signature: false,
        set_offboarding_signature: false,
        wipe_mobile_devices: false,
        account_action: 'keep_active',
        delete_account: false,
        delete_after_days: 90,
        license_action: 'keep',
        notify_manager: false,
        notify_it_admin: false,
        notify_hr: false,
        notification_email_addresses: [],
      };

      // Mock GW credentials not found
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await userOffboardingService.executeOffboarding(testOrgId, config);

      expect(result.stepsFailed).toContain('remove_from_groups');
      expect(result.errors.some(e => e.includes('Google Workspace not configured'))).toBe(true);
    });
  });

  describe('Step Ordering', () => {
    it('should always include finalize step on completion', async () => {
      const config: OffboardingConfig = {
        person_id: 'user-id',
        person_email: 'user@obilabs.dev',
        drive_action: 'keep',
        email_action: 'keep',
        email_forward_duration_days: 30,
        calendar_decline_future_meetings: false,
        calendar_transfer_meeting_ownership: false,
        remove_from_all_groups: false,
        remove_from_shared_drives: false,
        revoke_oauth_tokens: false,
        revoke_app_passwords: false,
        sign_out_all_devices: false,
        reset_password: false,
        remove_signature: false,
        set_offboarding_signature: false,
        wipe_mobile_devices: false,
        account_action: 'keep_active',
        delete_account: false,
        delete_after_days: 90,
        license_action: 'keep',
        notify_manager: false,
        notify_it_admin: false,
        notify_hr: false,
        notification_email_addresses: [],
      };

      const result = await userOffboardingService.executeOffboarding(testOrgId, config);

      expect(result.stepsCompleted).toContain('finalize');
      expect(result.stepsCompleted[result.stepsCompleted.length - 1]).toBe('finalize');
    });
  });

  describe('Notifications', () => {
    it('should send notifications when configured', async () => {
      const config: OffboardingConfig = {
        person_id: 'user-id',
        person_email: 'user@obilabs.dev',
        drive_action: 'keep',
        email_action: 'keep',
        email_forward_duration_days: 30,
        calendar_decline_future_meetings: false,
        calendar_transfer_meeting_ownership: false,
        remove_from_all_groups: false,
        remove_from_shared_drives: false,
        revoke_oauth_tokens: false,
        revoke_app_passwords: false,
        sign_out_all_devices: false,
        reset_password: false,
        remove_signature: false,
        set_offboarding_signature: false,
        wipe_mobile_devices: false,
        account_action: 'keep_active',
        delete_account: false,
        delete_after_days: 90,
        license_action: 'keep',
        notify_manager: true,
        notify_it_admin: true,
        notify_hr: false,
        notification_email_addresses: ['it@obilabs.dev'],
      };

      const result = await userOffboardingService.executeOffboarding(testOrgId, config);

      expect(result.stepsCompleted).toContain('send_notifications');
    });
  });
  describe('Drive transfer completion polling (2026-09-07)', () => {
    const SA_KEY_JSON = JSON.stringify({
      type: 'service_account',
      client_email: 'sa@project.iam.gserviceaccount.com',
      private_key: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
    });
    const baseTransferConfig = (): OffboardingConfig =>
      ({
        person_id: 'user-to-offboard',
        person_email: 'departing@obilabs.dev',
        reports_to_id: 'manager-id',
        manager_email: 'manager@obilabs.dev',
        drive_action: 'transfer_manager',
        email_action: 'keep',
        email_forward_duration_days: 30,
        calendar_decline_future_meetings: false,
        calendar_transfer_meeting_ownership: false,
        remove_from_all_groups: false,
        remove_from_shared_drives: false,
        revoke_oauth_tokens: false,
        sign_out_all_devices: false,
        reset_password: false,
        remove_signature: false,
        set_offboarding_signature: false,
        wipe_mobile_devices: false,
        wipe_requires_confirmation: true,
        account_action: 'keep_active',
        delete_account: false,
        delete_after_days: 90,
        notify_manager: false,
        notify_it_admin: false,
        notify_hr: false,
        notification_email_addresses: [],
      }) as unknown as OffboardingConfig;
    const routeDb = () =>
      mockQuery.mockImplementation(async (text: string) => {
        if (typeof text === 'string' && text.includes('service_account_key')) return { rows: [{ service_account_key: SA_KEY_JSON }] };
        if (typeof text === 'string' && text.includes('admin_email')) return { rows: [{ admin_email: 'admin@obilabs.dev' }] };
        return { rows: [] };
      });
    const driveDetails = () =>
      (mockLogSuccess.mock.calls.find((c: any[]) => c[2] === 'transfer_drive_files') as any[])[3].details;

    it('polls transfers.get and records a CONFIRMED completion', async () => {
      routeDb();
      mockUsersGet.mockResolvedValue({ data: { id: '1001' } });
      mockTransfersInsert.mockResolvedValue({ data: { id: 'transfer-1' } });
      mockTransfersGet
        .mockResolvedValueOnce({ data: { overallTransferStatusCode: 'inProgress', applicationDataTransfers: [] } })
        .mockResolvedValueOnce({ data: { overallTransferStatusCode: 'completed', applicationDataTransfers: [{ applicationId: '55656082996', applicationTransferStatus: 'completed' }] } });
      const result = await userOffboardingService.executeOffboarding(testOrgId, baseTransferConfig());
      expect(result.stepsCompleted).toContain('transfer_drive_files');
      expect(mockTransfersGet).toHaveBeenCalledTimes(2);
      expect(driveDetails().transfer_confirmed).toBe(true);
      expect(driveDetails().transfer_status).toBe('completed');
    });

    it('marks the step FAILED when Google reports the transfer failed (never an assumed success)', async () => {
      routeDb();
      mockUsersGet.mockResolvedValue({ data: { id: '1001' } });
      mockTransfersInsert.mockResolvedValue({ data: { id: 'transfer-2' } });
      mockTransfersGet.mockResolvedValue({ data: { overallTransferStatusCode: 'failed', applicationDataTransfers: [{ applicationId: '55656082996', applicationTransferStatus: 'failed' }] } });
      const result = await userOffboardingService.executeOffboarding(testOrgId, baseTransferConfig());
      expect(result.stepsFailed).toContain('transfer_drive_files');
      expect(result.errors.join(' ')).toMatch(/FAILED/);
    });

    it('records UNCONFIRMED (not completed) when the window elapses while still in progress', async () => {
      routeDb();
      mockUsersGet.mockResolvedValue({ data: { id: '1001' } });
      mockTransfersInsert.mockResolvedValue({ data: { id: 'transfer-3' } });
      mockTransfersGet.mockResolvedValue({ data: { overallTransferStatusCode: 'inProgress', applicationDataTransfers: [] } });
      const result = await userOffboardingService.executeOffboarding(testOrgId, baseTransferConfig());
      expect(result.stepsCompleted).toContain('transfer_drive_files');
      expect(driveDetails().transfer_confirmed).toBe(false);
      expect(driveDetails().transfer_status).toBe('inProgress');
      expect(driveDetails().transfer_id).toBe('transfer-3');
    });
  });

});
