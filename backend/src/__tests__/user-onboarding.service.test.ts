import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

// Mock database
const mockQuery = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    query: mockQuery,
    inTransaction: (work: () => Promise<any>) => work(),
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
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({
  lifecycleLogService: {
    logSuccess: mockLogSuccess,
    logFailure: mockLogFailure,
    logSkipped: mockLogSkipped,
    createLog: jest.fn(),
  },
}));

// Mock Google APIs
const mockUsersInsert = jest.fn<(...args: any[]) => Promise<any>>();
const mockUsersUpdate = jest.fn<(...args: any[]) => Promise<any>>();
const mockMembersInsert = jest.fn<(...args: any[]) => Promise<any>>();
const mockPermissionsCreate = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('googleapis', () => ({
  google: {
    admin: jest.fn(() => ({
      users: {
        insert: mockUsersInsert,
        update: mockUsersUpdate,
      },
      members: {
        insert: mockMembersInsert,
      },
    })),
    drive: jest.fn(() => ({
      permissions: {
        create: mockPermissionsCreate,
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

// Mock bcrypt
const mockBcryptHash = jest.fn(async () => 'hashed-password');
jest.unstable_mockModule('bcryptjs', () => ({
  hash: mockBcryptHash,
  default: { hash: mockBcryptHash },
}));

// Mock the Google Workspace service (licence assignment)
const mockAssignGoogleLicense = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { assignGoogleLicense: mockAssignGoogleLicense },
}));

// Mock the initial-password store (encrypts with the install key)
const mockStoreInitialPassword = jest.fn<(...args: any[]) => Promise<void>>(async () => undefined);
jest.unstable_mockModule('../lib/initial-password-store.js', () => ({
  storeInitialPassword: mockStoreInitialPassword,
}));

// Mock outgoing email: whether it is set up, the send log, and the account
// setup email the welcome step sends. sendEmail is here only so a test can
// show onboarding never builds an email of its own.
const mockIsEmailConfigured = jest.fn<(...args: any[]) => Promise<boolean>>();
const mockListRecentAttempts = jest.fn<(...args: any[]) => Promise<any[]>>();
const mockSendEmail = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../services/email-delivery.service.js', () => ({
  EMAIL_NOT_CONFIGURED_MESSAGE: 'Email is not configured. An admin can set it up in Settings > Email.',
  isEmailConfigured: mockIsEmailConfigured,
  listRecentAttempts: mockListRecentAttempts,
  sendEmail: mockSendEmail,
}));
const mockSendPasswordSetupEmail = jest.fn<(...args: any[]) => Promise<any>>();
const SENT = { state: 'sent', queueId: 'q' };
const NOT_SENT = { state: 'failed', queueId: null as string | null, code: 'smtp-error', message: '' };
jest.unstable_mockModule('../services/password-setup.service.js', () => ({
  PasswordSetupService: { sendPasswordSetupEmail: mockSendPasswordSetupEmail },
}));

// Import after mocks
import type { OnboardingConfig, CreateOnboardingTemplateDTO, SharedDriveAccess } from '../types/user-lifecycle.js';
const { userOnboardingService } = await import('../services/user-onboarding.service.js');
const { googleSetupRemainingMs, resetGoogleSetupState } = await import('../lib/google-setup.js');
process.env.HELIOS_GOOGLE_SETUP_STEP_MS = '1';

describe('UserOnboardingService', () => {
  const testOrgId = 'test-org-id';
  const testUserId = 'test-user-id';

  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockReset();
    mockLogSuccess.mockResolvedValue({});
    mockLogFailure.mockResolvedValue({});
    mockLogSkipped.mockResolvedValue({});
    // Email is not set up unless a test says so.
    mockIsEmailConfigured.mockReset();
    mockIsEmailConfigured.mockResolvedValue(false);
    mockListRecentAttempts.mockReset();
    mockListRecentAttempts.mockResolvedValue([]);
    mockSendPasswordSetupEmail.mockReset();
    mockSendPasswordSetupEmail.mockResolvedValue(NOT_SENT);
    mockStoreInitialPassword.mockReset();
    mockStoreInitialPassword.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('Template CRUD Operations', () => {
    describe('getTemplates', () => {
      it('should return all templates for an organization', async () => {
        const mockTemplates = [
          {
            id: 'template-1',
            organization_id: testOrgId,
            name: 'Default Template',
            description: 'Standard onboarding',
            department_id: null as any,
            google_license_sku: null as any,
            google_org_unit_path: '/',
            google_services: { gmail: true, drive: true },
            group_ids: ['group-1'],
            shared_drive_access: [] as SharedDriveAccess[],
            calendar_subscriptions: [] as string[],
            signature_template_id: null as any,
            default_job_title: null as any,
            default_manager_id: null as any,
            send_welcome_email: true,
            welcome_email_subject: 'Welcome!',
            welcome_email_body: 'Hello!',
            is_active: true,
            is_default: true,
            created_by: testUserId,
            created_at: new Date(),
            updated_at: new Date(),
          },
        ];

        mockQuery.mockResolvedValueOnce({ rows: mockTemplates });

        const templates = await userOnboardingService.getTemplates(testOrgId);

        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(templates).toHaveLength(1);
        expect(templates[0].name).toBe('Default Template');
        expect(templates[0].is_active).toBe(true);
        expect(templates[0].is_default).toBe(true);
      });

      it('should filter by isActive when provided', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        await userOnboardingService.getTemplates(testOrgId, { isActive: true });

        expect(mockQuery).toHaveBeenCalledTimes(1);
        const [query, values] = mockQuery.mock.calls[0];
        expect(query).toContain('is_active = $2');
        expect(values).toContain(true);
      });

      it('should filter by department_id when provided', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        await userOnboardingService.getTemplates(testOrgId, { department_id: 'dept-1' });

        expect(mockQuery).toHaveBeenCalledTimes(1);
        const [query, values] = mockQuery.mock.calls[0];
        expect(query).toContain('department_id = $2');
        expect(values).toContain('dept-1');
      });
    });

    describe('getTemplate', () => {
      it('should return a single template by ID', async () => {
        const mockTemplate = {
          id: 'template-1',
          organization_id: testOrgId,
          name: 'Engineering Template',
          google_services: { gmail: true },
          group_ids: [] as string[],
          shared_drive_access: [] as SharedDriveAccess[],
          calendar_subscriptions: [] as string[],
          send_welcome_email: true,
          welcome_email_subject: 'Welcome!',
          welcome_email_body: 'Hello!',
          is_active: true,
          is_default: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [mockTemplate] });

        const template = await userOnboardingService.getTemplate('template-1');

        expect(template).not.toBeNull();
        expect(template?.name).toBe('Engineering Template');
      });

      it('should return null if template not found', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const template = await userOnboardingService.getTemplate('nonexistent');

        expect(template).toBeNull();
      });
    });

    describe('createTemplate', () => {
      it('should create a new template with default values', async () => {
        const dto: CreateOnboardingTemplateDTO = {
          name: 'New Template',
          description: 'A new onboarding template',
        };

        const createdTemplate = {
          id: 'new-template-id',
          organization_id: testOrgId,
          name: 'New Template',
          description: 'A new onboarding template',
          google_services: { gmail: true, drive: true, calendar: true, meet: true, chat: true, docs: true, sheets: true, slides: true },
          group_ids: [] as string[],
          shared_drive_access: [] as SharedDriveAccess[],
          calendar_subscriptions: [] as string[],
          send_welcome_email: true,
          welcome_email_subject: 'Welcome to {{company_name}}',
          welcome_email_body: 'Default body',
          is_active: true,
          is_default: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [createdTemplate] });

        const template = await userOnboardingService.createTemplate(testOrgId, dto, testUserId);

        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(template.name).toBe('New Template');
        expect(template.organization_id).toBe(testOrgId);
      });

      it('should create a template with custom group IDs', async () => {
        const dto: CreateOnboardingTemplateDTO = {
          name: 'Template with Groups',
          group_ids: ['group-1', 'group-2', 'group-3'],
        };

        const createdTemplate = {
          id: 'new-template-id',
          organization_id: testOrgId,
          name: 'Template with Groups',
          google_services: {},
          group_ids: ['group-1', 'group-2', 'group-3'],
          shared_drive_access: [] as SharedDriveAccess[],
          calendar_subscriptions: [] as string[],
          send_welcome_email: true,
          welcome_email_subject: 'Welcome to {{company_name}}',
          welcome_email_body: 'Default body',
          is_active: true,
          is_default: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [createdTemplate] });

        const template = await userOnboardingService.createTemplate(testOrgId, dto);

        expect(template.group_ids).toHaveLength(3);
        expect(template.group_ids).toContain('group-1');
      });
    });

    describe('updateTemplate', () => {
      it('should update template fields', async () => {
        // Mock getTemplate
        const existingTemplate = {
          id: 'template-1',
          organization_id: testOrgId,
          name: 'Old Name',
          google_services: {},
          group_ids: [] as string[],
          shared_drive_access: [] as SharedDriveAccess[],
          calendar_subscriptions: [] as string[],
          send_welcome_email: true,
          welcome_email_subject: 'Welcome!',
          welcome_email_body: 'Hello!',
          is_active: true,
          is_default: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        mockQuery.mockResolvedValueOnce({ rows: [existingTemplate] });

        const updatedTemplate = { ...existingTemplate, name: 'New Name' };
        mockQuery.mockResolvedValueOnce({ rows: [updatedTemplate] });

        const template = await userOnboardingService.updateTemplate('template-1', { name: 'New Name' });

        expect(template?.name).toBe('New Name');
      });

      it('should return null if template does not exist', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const template = await userOnboardingService.updateTemplate('nonexistent', { name: 'New Name' });

        expect(template).toBeNull();
      });
    });

    describe('deleteTemplate', () => {
      it('should delete a template and return true', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] }); // Nothing needs it.
        mockQuery.mockResolvedValueOnce({ rowCount: 1 });

        const result = await userOnboardingService.deleteTemplate('template-1');

        expect(result).toBe(true);
        expect(mockQuery).toHaveBeenCalledWith(
          expect.stringContaining('DELETE FROM onboarding_templates'),
          ['template-1']
        );
      });

      it('should return false if template not found', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] }); // Nothing needs it.
        mockQuery.mockResolvedValueOnce({ rowCount: 0 });

        const result = await userOnboardingService.deleteTemplate('nonexistent');

        expect(result).toBe(false);
      });
    });
  });

  describe('Onboarding Execution', () => {
    const validConfig: OnboardingConfig = {
      email: 'newuser@obilabs.dev',
      first_name: 'John',
      last_name: 'Doe',
      personal_email: 'john.doe@personal.com',
      job_title_name: 'Software Engineer',
      group_ids: [],
      shared_drive_access: [],
      calendar_subscriptions: [],
      send_welcome_email: true,
    };

    describe('validateConfig', () => {
      it('should fail validation when email is missing', async () => {
        const config = { ...validConfig, email: '' };

        // Mock createHeliosUser to not be called
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const result = await userOnboardingService.executeOnboarding(testOrgId, config);

        expect(result.success).toBe(false);
        expect(result.errors).toContain('Email is required');
        expect(mockLogFailure).toHaveBeenCalledWith(
          testOrgId,
          'onboard',
          'validate_config',
          expect.any(String),
          expect.any(Object)
        );
      });

      it('should fail validation when email format is invalid', async () => {
        const config = { ...validConfig, email: 'invalid-email' };

        const result = await userOnboardingService.executeOnboarding(testOrgId, config);

        expect(result.success).toBe(false);
        expect(result.errors).toContain('Invalid email format');
      });

      it('should fail validation when firstName is missing', async () => {
        const config = { ...validConfig, first_name: '' };

        const result = await userOnboardingService.executeOnboarding(testOrgId, config);

        expect(result.success).toBe(false);
        expect(result.errors).toContain('First name is required');
      });

      it('should fail validation when lastName is missing', async () => {
        const config = { ...validConfig, last_name: '' };

        const result = await userOnboardingService.executeOnboarding(testOrgId, config);

        expect(result.success).toBe(false);
        expect(result.errors).toContain('Last name is required');
      });
    });

    // Answers each query by what it asks, so a test does not depend on the
    // order the steps run in. `google: false` means Google Workspace is not set up.
    const FAKE_KEY = JSON.stringify({
      type: 'service_account',
      client_email: 'test@project.iam.gserviceaccount.com',
      private_key: 'not-a-real-key',
    });
    const answerQueries = (o: {
      google?: boolean;
      existing?: boolean;
      insertError?: Error;
      managerEmail?: string;
      groups?: Record<string, { email: string; external_id: string }>;
      pinned?: string;
    } = {}) => {
      mockQuery.mockImplementation(async (sql: any, values?: any) => {
        const q = String(sql);
        if (q.includes('service_account_key')) return { rows: o.google ? [{ service_account_key: FAKE_KEY }] : [] };
        if (q.includes('admin_email')) return { rows: o.google ? [{ admin_email: 'admin@obilabs.dev' }] : [] };
        if (q.includes('SELECT id FROM person_directory WHERE LOWER(email)')) return { rows: o.existing ? [{ id: 'old-user-id' }] : [] };
        if (q.includes('SELECT email FROM person_directory WHERE id')) return { rows: o.managerEmail ? [{ email: o.managerEmail }] : [] };
        if (q.includes('INSERT INTO people')) {
          if (o.insertError) throw o.insertError;
          return { rows: [{ id: 'new-user-id' }] };
        }
        if (q.includes('INSERT INTO platform_accounts')) return { rows: [{ id: 'platform-account-id' }] };
        if (q.includes('JOIN sign_in_providers p ON p.id = a.sign_in_provider_id')) {
          return { rows: o.pinned ? [{ key: o.pinned }] : [] };
        }
        if (q.includes('FROM groups WHERE id')) {
          const g = o.groups?.[values?.[0]];
          return { rows: g ? [g] : [] };
        }
        return { rows: [], rowCount: 1 };
      });
    };
    const heliosInserts = () => mockQuery.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO people'));

    describe('createHeliosUser', () => {
      it('should create a Helios user successfully', async () => {
        answerQueries({ google: false });

        const result = await userOnboardingService.executeOnboarding(testOrgId, validConfig);

        expect(result.userId).toBe('new-user-id');
        expect(result.stepsCompleted).toContain('create_helios_user');
        expect(mockLogSuccess).toHaveBeenCalledWith(
          testOrgId,
          'onboard',
          'create_helios_user',
          expect.objectContaining({
            userId: 'new-user-id',
          })
        );
      });

      it('should fail if Helios user creation fails', async () => {
        answerQueries({ google: false, insertError: new Error('Database error') });

        const result = await userOnboardingService.executeOnboarding(testOrgId, validConfig);

        expect(result.success).toBe(false);
        expect(result.stepsFailed).toContain('create_helios_user');
        expect(result.errors.some(e => e.includes('Failed to create Helios user'))).toBe(true);
      });
    });

    describe('createGoogleUser', () => {
      it('should create Google user when credentials are configured', async () => {
        answerQueries({ google: true });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });

        const result = await userOnboardingService.executeOnboarding(testOrgId, validConfig);

        expect(result.googleUserId).toBe('google-user-id');
        expect(result.stepsCompleted).toContain('create_google_account');
        expect(mockQuery.mock.calls.some((c) => String(c[0]).includes('INSERT INTO platform_accounts') && (c[1] as unknown[]).includes('google-user-id'))).toBe(true);
      });

      it('should skip Google account creation if credentials not configured', async () => {
        answerQueries({ google: false });

        const result = await userOnboardingService.executeOnboarding(testOrgId, validConfig);

        expect(result.googleUserId).toBeUndefined();
        expect(result.userId).toBe('new-user-id');
        expect(result.stepsFailed).toContain('create_google_account');
        expect(result.errors.some(e => e.includes('Google Workspace not configured'))).toBe(true);
      });

      it('gives Google and Helios the same first password', async () => {
        answerQueries({ google: true });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });

        await userOnboardingService.executeOnboarding(testOrgId, { ...validConfig });

        const googlePassword = mockUsersInsert.mock.calls[0]?.[0]?.requestBody?.password;
        expect(typeof googlePassword).toBe('string');
        expect(mockBcryptHash).toHaveBeenCalledWith(googlePassword, 12);
      });
    });

    describe('when Google refuses the new account (2026-12-05)', () => {
      it('creates nothing in Helios and says why', async () => {
        answerQueries({ google: true });
        mockUsersInsert.mockRejectedValueOnce(new Error('Domain not found.'));

        const result = await userOnboardingService.executeOnboarding(testOrgId, { ...validConfig, group_ids: ['group-1'], google_license_sku: '1010020025' });

        expect(result.success).toBe(false);
        expect(result.userId).toBeUndefined();
        expect(heliosInserts()).toHaveLength(0);
        expect(result.errors).toEqual([
          'Google Workspace refused the new account: Domain not found. Nothing was created in Helios or Google Workspace.',
        ]);
        expect(result.stepsFailed).toEqual(['create_google_account']);
        expect(mockStoreInitialPassword).not.toHaveBeenCalled();
        expect(mockAssignGoogleLicense).not.toHaveBeenCalled();
        expect(mockMembersInsert).not.toHaveBeenCalled();
        expect(mockLogSuccess.mock.calls.some((c) => c[2] === 'finalize')).toBe(false);
        expect(mockLogFailure).toHaveBeenCalledWith(testOrgId, 'onboard', 'create_google_account', expect.anything(), expect.any(Object));
      });

      it('stops before asking Google when Helios already has the address', async () => {
        answerQueries({ google: true, existing: true });

        const result = await userOnboardingService.executeOnboarding(testOrgId, validConfig);

        expect(result.success).toBe(false);
        expect(mockUsersInsert).not.toHaveBeenCalled();
        expect(heliosInserts()).toHaveLength(0);
        expect(result.errors).toEqual([`A user with the email ${validConfig.email} already exists.`]);
      });

      it('says the Google account exists when Helios cannot save the person after Google accepted', async () => {
        answerQueries({ google: true, insertError: new Error('connection lost') });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });

        const result = await userOnboardingService.executeOnboarding(testOrgId, validConfig);

        expect(result.success).toBe(false);
        expect(result.stepsFailed).toContain('create_helios_user');
        expect(result.errors[0]).toContain('Failed to create Helios user: connection lost');
        expect(result.errors[0]).toContain('The Google Workspace account was created; the next directory sync adds the person to Helios.');
      });

      it('asks Google before writing the Helios record', async () => {
        answerQueries({ google: true });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });

        await userOnboardingService.executeOnboarding(testOrgId, validConfig);

        const insertIndex = mockQuery.mock.calls.findIndex((c) => String(c[0]).includes('INSERT INTO people'));
        expect(mockUsersInsert.mock.invocationCallOrder[0]).toBeLessThan(mockQuery.mock.invocationCallOrder[insertIndex]);
      });

      it('records the Google account with the person, so a suspend straight away reaches Google', async () => {
        answerQueries({ google: true });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });

        await userOnboardingService.executeOnboarding(testOrgId, validConfig);

        const calls = mockQuery.mock.calls.map((c) => String(c[0]));
        const personAt = calls.findIndex((q) => q.includes('INSERT INTO people'));
        const linkAt = calls.findIndex((q) => q.includes('INSERT INTO platform_accounts'));
        expect(personAt).toBeGreaterThanOrEqual(0);
        expect(linkAt).toBeGreaterThan(personAt);
        expect(mockQuery.mock.calls[linkAt][1]).toEqual(expect.arrayContaining(['google_workspace', 'google-user-id', 'new-user-id']));
      });

      it('gives the person a Helios account that must change its first password', async () => {
        answerQueries({ google: true });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });

        await userOnboardingService.executeOnboarding(testOrgId, validConfig);

        const account = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO accounts'));
        expect(account).toBeDefined();
        // id, organization, email, name, status, email_verified, must_change_password
        expect((account![1] as unknown[]).slice(4, 7)).toEqual(['active', false, true]);
        expect(mockQuery.mock.calls.some((c) => String(c[0]).includes('auth_accounts'))).toBe(true);
      });

      it('an organization address pinned to Google gets no Helios password and nothing to change', async () => {
        answerQueries({ google: true, pinned: 'google' });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });

        const result = await userOnboardingService.executeOnboarding(testOrgId, validConfig);

        expect(result.stepsCompleted).toContain('create_helios_user');
        expect(mockQuery.mock.calls.some((c) => String(c[0]).includes('auth_accounts'))).toBe(false);
        expect(mockQuery.mock.calls.some((c) => /UPDATE accounts SET must_change_password = false/.test(String(c[0])))).toBe(true);
      });
    });

    describe('Google licence and welcome email (2026-12-01)', () => {
      const mockGoogleCreated = () => {
        answerQueries({ google: true });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });
      };

      it("assigns the template's Google licence to the new account", async () => {
        mockGoogleCreated();
        mockAssignGoogleLicense.mockResolvedValueOnce({ success: true, action: 'assigned' });
        const result = await userOnboardingService.executeOnboarding(testOrgId, { ...validConfig, google_license_sku: '1010020025' });
        expect(mockAssignGoogleLicense).toHaveBeenCalledWith(testOrgId, validConfig.email, '1010020025');
        expect(result.stepsCompleted).toContain('assign_google_license');
      });

      it('reports a refused licence as a failed step, naming the licence', async () => {
        mockGoogleCreated();
        mockAssignGoogleLicense.mockResolvedValueOnce({ success: false, error: 'No licences left' });
        const result = await userOnboardingService.executeOnboarding(testOrgId, { ...validConfig, google_license_sku: '1010020025' });
        expect(result.stepsFailed).toContain('assign_google_license');
        expect(result.success).toBe(false);
        expect(result.errors.some((e) => e.includes('Business Plus licence was not assigned') && e.includes('No licences left'))).toBe(true);
        expect(mockAssignGoogleLicense).toHaveBeenCalledTimes(1);
      });

      it('waits while Google finishes setting up the new account, then assigns the licence (2026-12-05)', async () => {
        mockGoogleCreated();
        mockAssignGoogleLicense
          .mockResolvedValueOnce({ success: false, error: 'User creation is not complete.' })
          .mockResolvedValueOnce({ success: true, action: 'assigned' });
        const result = await userOnboardingService.executeOnboarding(testOrgId, { ...validConfig, google_license_sku: '1010020025' });
        expect(mockAssignGoogleLicense).toHaveBeenCalledTimes(2);
        expect(result.stepsCompleted).toContain('assign_google_license');
        const logged = mockLogSuccess.mock.calls.find((c) => c[2] === 'assign_google_license');
        expect((logged?.[3] as any)?.details?.waited_for_google_setup_ms).toBeGreaterThanOrEqual(0);
      });

      it('writes snake_case details for each step it logs', async () => {
        mockGoogleCreated();
        mockAssignGoogleLicense.mockResolvedValueOnce({ success: true, action: 'assigned' });
        mockIsEmailConfigured.mockResolvedValue(true);
        mockSendPasswordSetupEmail.mockResolvedValue(SENT);
        await userOnboardingService.executeOnboarding(testOrgId, {
          ...validConfig, google_license_sku: '1010020025', google_org_unit_path: '/Staff', shared_drive_access: [{ drive_id: 'sd1', drive_name: 'Team', role: 'reader' }],
          send_welcome_email: true, personal_email: 'home@home.example',
        });
        const details = Object.fromEntries(mockLogSuccess.mock.calls.map((c) => [c[2], (c[3] as any).details]));
        expect(details).toMatchObject({
          set_org_unit: { google_org_unit_path: '/Staff', set_at_creation: true },
          assign_google_license: { google_license_sku: '1010020025', sku_name: expect.any(String), action: 'assigned' },
          add_to_shared_drives: { drives: ['sd1'] },
          send_welcome_email: { to: 'home@home.example', email: 'password_setup_link', link_valid_hours: 48 },
        });
        expect(details.finalize).toEqual({ steps_completed: expect.any(Number), steps_failed: expect.any(Number), steps_skipped: expect.any(Number) });
      });

      it('marks the new account as still being set up in Google (2026-12-05)', async () => {
        resetGoogleSetupState();
        mockGoogleCreated();
        await userOnboardingService.executeOnboarding(testOrgId, validConfig);
        expect(googleSetupRemainingMs(validConfig.email)).toBeGreaterThan(0);
      });

      it('does not try a licence when the Google account was not created', async () => {
        answerQueries({ google: false });
        await userOnboardingService.executeOnboarding(testOrgId, { ...validConfig, google_license_sku: '1010020025' });
        expect(mockAssignGoogleLicense).not.toHaveBeenCalled();
      });

      it("sends the manager to Google as a manager relation", async () => {
        answerQueries({ google: true, managerEmail: 'boss@obilabs.dev' });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });
        await userOnboardingService.executeOnboarding(testOrgId, { ...validConfig, reports_to_id: 'manager-uuid' });
        const body = mockUsersInsert.mock.calls[0]?.[0]?.requestBody;
        expect(body?.relations).toEqual([{ type: 'manager', value: 'boss@obilabs.dev' }]);
      });

      it('keeps the first password so an admin can hand it over (no email is sent)', async () => {
        mockGoogleCreated();
        const result = await userOnboardingService.executeOnboarding(testOrgId, validConfig);
        expect(mockStoreInitialPassword).toHaveBeenCalledWith(testOrgId, validConfig.email, expect.any(String), null);
        expect(result.stepsCompleted).toContain('store_initial_password');
      });

      it('never records a welcome email as sent when email is not set up: it is skipped with the reason', async () => {
        mockGoogleCreated();
        const result = await userOnboardingService.executeOnboarding(testOrgId, validConfig);
        expect(result.stepsSkipped).toContain('send_welcome_email');
        expect(result.stepsCompleted).not.toContain('send_welcome_email');
        expect(mockLogSuccess.mock.calls.some((c) => c[2] === 'send_welcome_email')).toBe(false);
        const skip = mockLogSkipped.mock.calls.find((c) => c[2] === 'send_welcome_email');
        expect(String(skip?.[3])).toContain('No welcome email was sent');
        expect(String(skip?.[3])).toContain('Email is not configured');
      });
    });

    describe('addToGroups', () => {
      it('should add user to specified groups', async () => {
        const configWithGroups: OnboardingConfig = {
          ...validConfig,
          group_ids: ['group-1', 'group-2'],
        };

        answerQueries({
          google: true,
          groups: {
            'group-1': { email: 'group1@obilabs.dev', external_id: 'group-1-ext' },
            'group-2': { email: 'group2@obilabs.dev', external_id: 'group-2-ext' },
          },
        });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });
        mockMembersInsert.mockResolvedValue({});

        const result = await userOnboardingService.executeOnboarding(testOrgId, configWithGroups);

        expect(result.stepsCompleted).toContain('add_to_groups');
      });
    });

    describe('sendWelcomeEmail', () => {
      const PERSONAL = 'john@personal.com';
      const withWelcome: OnboardingConfig = { ...validConfig, send_welcome_email: true, personal_email: PERSONAL };
      const welcomeLogs = () => ({
        success: mockLogSuccess.mock.calls.filter((c) => c[2] === 'send_welcome_email'),
        failure: mockLogFailure.mock.calls.filter((c) => c[2] === 'send_welcome_email'),
        skipped: mockLogSkipped.mock.calls.filter((c) => c[2] === 'send_welcome_email'),
      });
      const googleCreated = () => {
        answerQueries({ google: true });
        mockUsersInsert.mockResolvedValueOnce({ data: { id: 'google-user-id' } });
      };

      it('sends the account setup email when email is set up, and records it as sent', async () => {
        googleCreated();
        mockIsEmailConfigured.mockResolvedValue(true);
        mockSendPasswordSetupEmail.mockResolvedValue(SENT);

        const result = await userOnboardingService.executeOnboarding(testOrgId, withWelcome);

        expect(mockSendPasswordSetupEmail).toHaveBeenCalledTimes(1);
        expect(mockSendPasswordSetupEmail).toHaveBeenCalledWith('new-user-id', testOrgId, PERSONAL, 48, undefined, { skipIfSentWithinHours: 48 });
        expect(result.stepsCompleted).toContain('send_welcome_email');
        expect(result.stepsSkipped).not.toContain('send_welcome_email');
        expect(result.stepsFailed).not.toContain('send_welcome_email');
        expect(result.success).toBe(true);
        expect(result.welcomeEmail).toEqual({
          outcome: 'sent',
          message: `A welcome email was sent to ${PERSONAL}. It holds a link, good for 48 hours, to set a password. No password was emailed.`,
        });
        const logs = welcomeLogs();
        expect(logs.success).toHaveLength(1);
        expect((logs.success[0][3] as any).details).toMatchObject({ to: PERSONAL, email: 'password_setup_link' });
        expect(logs.failure).toHaveLength(0);
        expect(logs.skipped).toHaveLength(0);
      });

      it('records a refused send as failed, with the reason from the send log, never as sent', async () => {
        googleCreated();
        mockIsEmailConfigured.mockResolvedValue(true);
        mockSendPasswordSetupEmail.mockResolvedValue(NOT_SENT);
        mockListRecentAttempts.mockResolvedValue([
          { purpose: 'test', to_address: PERSONAL, status: 'failed', error_code: 'x', error_message: 'a different email', attempted_at: new Date() },
          { purpose: 'password_setup', to_address: PERSONAL, status: 'failed', error_code: 'auth-failed', error_message: 'The mail server refused the sign-in.', attempted_at: new Date() },
        ]);

        const result = await userOnboardingService.executeOnboarding(testOrgId, withWelcome);

        const expected = `The welcome email to ${PERSONAL} was not sent: The mail server refused the sign-in. The first password is kept for you: open the person's page, Settings, Reveal Initial Password.`;
        expect(result.welcomeEmail).toEqual({ outcome: 'failed', message: expected });
        expect(result.stepsFailed).toContain('send_welcome_email');
        expect(result.stepsCompleted).not.toContain('send_welcome_email');
        expect(result.errors).toContain(expected);
        expect(result.success).toBe(false);
        const logs = welcomeLogs();
        expect(logs.success).toHaveLength(0);
        expect(logs.failure).toHaveLength(1);
        expect(logs.failure[0][3]).toBe(expected);
      });

      it('gives the code of the failure when the send log has no message', async () => {
        googleCreated();
        mockIsEmailConfigured.mockResolvedValue(true);
        mockSendPasswordSetupEmail.mockResolvedValue(NOT_SENT);
        mockListRecentAttempts.mockResolvedValue([
          { purpose: 'password_setup', to_address: PERSONAL, status: 'failed', error_code: 'auth-failed', error_message: null, attempted_at: new Date() },
        ]);

        const result = await userOnboardingService.executeOnboarding(testOrgId, withWelcome);

        expect(result.welcomeEmail?.message).toContain('was not sent: auth-failed.');
      });

      it('does not quote an older failure when this run recorded no attempt', async () => {
        answerQueries({ google: false });
        mockIsEmailConfigured.mockResolvedValue(true);
        mockSendPasswordSetupEmail.mockResolvedValue(NOT_SENT);
        mockListRecentAttempts.mockResolvedValue([
          { purpose: 'password_setup', to_address: PERSONAL, status: 'failed', error_code: 'old', error_message: 'Yesterday, another reason', attempted_at: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        ]);

        const result = await userOnboardingService.executeOnboarding(testOrgId, withWelcome);

        expect(result.welcomeEmail?.outcome).toBe('failed');
        expect(result.welcomeEmail?.message).not.toContain('Yesterday');
        expect(result.welcomeEmail?.message).toContain('Helios could not prepare it');
      });

      it('skips with the true reason when email is not set up, and asks no sender', async () => {
        answerQueries({ google: false });

        const result = await userOnboardingService.executeOnboarding(testOrgId, withWelcome);

        expect(mockSendPasswordSetupEmail).not.toHaveBeenCalled();
        expect(result.stepsSkipped).toContain('send_welcome_email');
        expect(result.stepsCompleted).not.toContain('send_welcome_email');
        expect(result.welcomeEmail).toEqual({
          outcome: 'skipped',
          message:
            "No welcome email was sent. Email is not configured. An admin can set it up in Settings > Email. The first password is kept for you: open the person's page, Settings, Reveal Initial Password.",
        });
        expect(mockLogSkipped).toHaveBeenCalledWith(testOrgId, 'onboard', 'send_welcome_email', result.welcomeEmail!.message, expect.anything());
        expect(result.welcomeEmail!.message).not.toContain('does not send email yet');
      });

      it('skips, saying so, when a welcome email was asked for but no personal address was given', async () => {
        answerQueries({ google: false });
        mockIsEmailConfigured.mockResolvedValue(true);

        const result = await userOnboardingService.executeOnboarding(testOrgId, { ...withWelcome, personal_email: undefined });

        expect(mockSendPasswordSetupEmail).not.toHaveBeenCalled();
        expect(result.stepsSkipped).toContain('send_welcome_email');
        expect(result.stepsCompleted).not.toContain('send_welcome_email');
        expect(result.welcomeEmail?.outcome).toBe('skipped');
        expect(result.welcomeEmail?.message).toContain('no personal email address was given');
      });

      it('runs no welcome step when the onboarding did not ask for one', async () => {
        answerQueries({ google: false });
        mockIsEmailConfigured.mockResolvedValue(true);

        const result = await userOnboardingService.executeOnboarding(testOrgId, { ...withWelcome, send_welcome_email: false });

        expect(mockSendPasswordSetupEmail).not.toHaveBeenCalled();
        expect(result.welcomeEmail).toBeUndefined();
        expect([...result.stepsCompleted, ...result.stepsFailed, ...result.stepsSkipped]).not.toContain('send_welcome_email');
      });

      it('never hands the first password to the email, whatever the template text says', async () => {
        googleCreated();
        mockIsEmailConfigured.mockResolvedValue(true);
        mockSendPasswordSetupEmail.mockResolvedValue(SENT);

        const result = await userOnboardingService.executeOnboarding(testOrgId, {
          ...withWelcome,
          welcome_email_subject: 'Welcome',
          welcome_email_body: 'Email: {{work_email}} Temporary Password: {{temp_password}}',
        });

        const firstPassword = String(mockStoreInitialPassword.mock.calls[0]?.[2]);
        expect(firstPassword.length).toBeGreaterThan(8);
        expect(JSON.stringify(mockSendPasswordSetupEmail.mock.calls)).not.toContain(firstPassword);
        expect(JSON.stringify(result.welcomeEmail)).not.toContain(firstPassword);
        expect(JSON.stringify(mockLogSuccess.mock.calls)).not.toContain(firstPassword);
        // Onboarding builds no email of its own: the only one it can send is the setup link.
        expect(mockSendEmail).not.toHaveBeenCalled();
      });

      it('does not say the first password is kept when it could not be stored', async () => {
        answerQueries({ google: false });
        mockStoreInitialPassword.mockRejectedValueOnce(new Error('no key'));

        const result = await userOnboardingService.executeOnboarding(testOrgId, withWelcome);

        expect(result.welcomeEmail?.outcome).toBe('skipped');
        expect(result.welcomeEmail?.message).not.toContain('Reveal Initial Password');
      });
    });

    describe('executeFromTemplate', () => {
      it('should execute onboarding from template', async () => {
        // Mock getTemplate
        const mockTemplate = {
          id: 'template-1',
          organization_id: testOrgId,
          name: 'Engineering',
          description: 'For engineers',
          department_id: 'eng-dept',
          google_license_sku: null as any,
          google_org_unit_path: '/Engineering',
          google_services: { gmail: true, drive: true },
          group_ids: ['eng-group'],
          shared_drive_access: [] as SharedDriveAccess[],
          calendar_subscriptions: [] as string[],
          signature_template_id: null as any,
          default_job_title: 'Software Engineer',
          default_manager_id: 'manager-id',
          send_welcome_email: true,
          welcome_email_subject: 'Welcome to Engineering!',
          welcome_email_body: 'Welcome!',
          is_active: true,
          is_default: false,
          created_at: new Date(),
          updated_at: new Date(),
        };

        answerQueries({ google: false });
        mockQuery.mockResolvedValueOnce({ rows: [mockTemplate] });

        const result = await userOnboardingService.executeFromTemplate(
          testOrgId,
          'template-1',
          {
            email: 'newdev@obilabs.dev',
            firstName: 'Jane',
            lastName: 'Smith',
          }
        );

        expect(result.userId).toBe('new-user-id');
        // Template values should be used
        expect(result.stepsCompleted).toContain('create_helios_user');
      });

      it('should return error if template not found', async () => {
        mockQuery.mockResolvedValueOnce({ rows: [] });

        const result = await userOnboardingService.executeFromTemplate(
          testOrgId,
          'nonexistent',
          {
            email: 'test@obilabs.dev',
            firstName: 'Test',
            lastName: 'User',
          }
        );

        expect(result.success).toBe(false);
        expect(result.errors).toContain('Template not found');
      });
    });
  });

  describe('Error Handling', () => {
    const config: OnboardingConfig = {
      email: 'test@obilabs.dev',
      first_name: 'Test',
      last_name: 'User',
      group_ids: [],
      shared_drive_access: [],
      calendar_subscriptions: [],
      send_welcome_email: false,
    };

    it('should handle database errors gracefully', async () => {
      mockQuery.mockRejectedValue(new Error('Connection refused'));

      const result = await userOnboardingService.executeOnboarding(testOrgId, config);

      expect(result.success).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });

    it('should log all step failures', async () => {
      mockQuery.mockImplementation(async (sql: any) => {
        if (String(sql).includes('INSERT INTO people')) throw new Error('Insert failed');
        return { rows: [], rowCount: 0 };
      });

      await userOnboardingService.executeOnboarding(testOrgId, config);

      expect(mockLogFailure).toHaveBeenCalledWith(testOrgId, 'onboard', 'create_helios_user', expect.anything(), expect.any(Object));
    });
  });

  describe('Temporary Password Generation', () => {
    it('should generate password with special characters', async () => {
      mockQuery.mockImplementation(async (sql: any) =>
        String(sql).includes('INSERT INTO people') ? { rows: [{ id: 'new-user-id' }] } : { rows: [] }
      );

      const config: OnboardingConfig = {
        email: 'test@obilabs.dev',
        first_name: 'Test',
        last_name: 'User',
        group_ids: [],
        shared_drive_access: [],
        calendar_subscriptions: [],
        send_welcome_email: false,
      };

      await userOnboardingService.executeOnboarding(testOrgId, config);

      // The bcrypt.hash should have been called with a generated password
      expect(mockBcryptHash).toHaveBeenCalled();
    });
  });

  describe('Step Ordering', () => {
    it('asks Google before creating the Helios record', async () => {
      const stepOrder: string[] = [];

      mockLogSuccess.mockImplementation((orgId, actionType, step) => {
        stepOrder.push(step);
        return Promise.resolve({});
      });

      mockLogFailure.mockImplementation((orgId, actionType, step) => {
        stepOrder.push(step);
        return Promise.resolve({});
      });

      mockQuery.mockImplementation(async (sql: any) =>
        String(sql).includes('INSERT INTO people') ? { rows: [{ id: 'new-user-id' }] } : { rows: [] }
      );

      const config: OnboardingConfig = {
        email: 'test@obilabs.dev',
        first_name: 'Test',
        last_name: 'User',
        group_ids: [],
        shared_drive_access: [],
        calendar_subscriptions: [],
        send_welcome_email: false,
      };

      await userOnboardingService.executeOnboarding(testOrgId, config);

      expect(stepOrder.indexOf('validate_config')).toBeLessThan(stepOrder.indexOf('create_google_account'));
      expect(stepOrder.indexOf('create_google_account')).toBeLessThan(stepOrder.indexOf('create_helios_user'));
    });
  });
});
