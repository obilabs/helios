/**
 * User Onboarding Service
 *
 * Handles automated user onboarding with Google Workspace integration.
 * Creates users, adds to groups, sets signatures, etc.
 */

import { google } from 'googleapis';
import { JWT } from 'google-auth-library';
import bcrypt from 'bcryptjs';
import { decodeServiceAccountKey } from './gw-credentials.js';
import { ADMIN_SDK_CLIENT_SCOPES } from '../config/google-scopes.js';
import { db } from '../database/connection.js';
import { addGroupMember, peopleByEmail } from '../lib/group-members.js';
import { createPerson, upsertPlatformAccount } from '../lib/person-store.js';
import { createAccount, setPasswordHash, settleNewAccount } from '../lib/accounts.js';
import { timelineForStorage, timelineFromRow } from '../lib/template-timeline.js';
import { assertTemplateNotWaitedFor } from '../lib/template-waiting.js';
import { SHARED_DRIVE_NAMES, retiredStoredName } from '../lib/lifecycle-names.js';
import { logger } from '../utils/logger.js';
import { lifecycleLogService } from './lifecycle-log.service.js';
import { activityTracker } from './activity-tracker.service.js';
import { microsoftGraphService } from './microsoft-graph.service.js';
import { googleWorkspaceService } from './google-workspace.service.js';
import { GOOGLE_WORKSPACE_SKUS } from '../config/google-license-skus.js';
import { storeInitialPassword } from '../lib/initial-password-store.js';
import { toGoogleManager, toGoogleOrganizations } from '../lib/google-user.js';
import { EMAIL_NOT_CONFIGURED_MESSAGE, isEmailConfigured, listRecentAttempts } from './email-delivery.service.js';
import { PasswordSetupService } from './password-setup.service.js';
import { queuedReasonText } from './email-queue.service.js';
import { isGoogleSetupRefusal, markGoogleAccountCreated, waitForGoogleSetup } from '../lib/google-setup.js';
import {
  OnboardingTemplate,
  OnboardingConfig,
  CreateOnboardingTemplateDTO,
  UpdateOnboardingTemplateDTO,
} from '../types/user-lifecycle.js';

/** What happened to the welcome email, in words an admin can be shown as they are. */
export interface WelcomeEmailOutcome {
  /**
   * `sent` only when the configured email provider accepted the message.
   * `queued` when it has not gone yet and the outgoing queue keeps trying
   * (Settings > Email shows it); never reported as sent.
   */
  outcome: 'sent' | 'queued' | 'failed' | 'skipped';
  message: string;
}

interface OnboardingResult {
  success: boolean;
  userId?: string;
  googleUserId?: string;
  errors: string[];
  stepsCompleted: string[];
  stepsFailed: string[];
  stepsSkipped: string[];
  /** Set when the onboarding asked for a welcome email. */
  welcomeEmail?: WelcomeEmailOutcome;
}

/** How long the link in the welcome email works. */
const WELCOME_LINK_HOURS = 48;

interface ServiceAccountCredentials {
  type: string;
  project_id: string;
  private_key_id: string;
  private_key: string;
  client_email: string;
  client_id: string;
}

/** Google Workspace is not set up here, so there was nothing to ask Google. */
class GoogleNotSetUpError extends Error {}

class UserOnboardingService {
  // ==========================================
  // TEMPLATE CRUD OPERATIONS
  // ==========================================

  /**
   * Get all onboarding templates for an organization
   */
  async getTemplates(
    organizationId: string,
    options: { isActive?: boolean; department_id?: string } = {}
  ): Promise<OnboardingTemplate[]> {
    let query = `
      SELECT * FROM onboarding_templates
      WHERE organization_id = $1
    `;
    const values: (string | boolean)[] = [organizationId];
    let paramIndex = 2;

    if (options.isActive !== undefined) {
      query += ` AND is_active = $${paramIndex}`;
      values.push(options.isActive);
      paramIndex++;
    }

    if (options.department_id) {
      query += ` AND department_id = $${paramIndex}`;
      values.push(options.department_id);
      paramIndex++;
    }

    query += ` ORDER BY is_default DESC, name ASC`;

    const result = await db.query(query, values);
    return result.rows.map((row: any) => this.mapRowToTemplate(row));
  }

  /**
   * Get a single onboarding template by ID
   */
  async getTemplate(id: string): Promise<OnboardingTemplate | null> {
    const result = await db.query(
      'SELECT * FROM onboarding_templates WHERE id = $1',
      [id]
    );

    if (result.rows.length === 0) return null;
    return this.mapRowToTemplate(result.rows[0]);
  }

  /**
   * Get the default onboarding template for an organization
   */
  async getDefaultTemplate(organizationId: string): Promise<OnboardingTemplate | null> {
    const result = await db.query(
      'SELECT * FROM onboarding_templates WHERE organization_id = $1 AND is_default = true AND is_active = true',
      [organizationId]
    );

    if (result.rows.length === 0) return null;
    return this.mapRowToTemplate(result.rows[0]);
  }

  /**
   * Create a new onboarding template
   */
  async createTemplate(
    organizationId: string,
    dto: CreateOnboardingTemplateDTO,
    createdBy?: string
  ): Promise<OnboardingTemplate> {
    const query = `
      INSERT INTO onboarding_templates (
        organization_id,
        name,
        description,
        department_id,
        google_license_sku,
        google_org_unit_path,
        google_services,
        group_ids,
        shared_drive_access,
        calendar_subscriptions,
        signature_template_id,
        default_job_title,
        default_manager_id,
        send_welcome_email,
        welcome_email_subject,
        welcome_email_body,
        is_active,
        is_default,
        created_by,
        create_in_microsoft,
        microsoft_license_sku
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
      RETURNING *
    `;

    const values = [
      organizationId,
      dto.name,
      dto.description || null,
      dto.department_id || null,
      dto.google_license_sku || null,
      dto.google_org_unit_path || null,
      JSON.stringify(dto.google_services || {
        gmail: true,
        drive: true,
        calendar: true,
        meet: true,
        chat: true,
        docs: true,
        sheets: true,
        slides: true,
      }),
      dto.group_ids || [],
      JSON.stringify(dto.shared_drive_access || []),
      dto.calendar_subscriptions || [],
      dto.signature_template_id || null,
      dto.default_job_title || null,
      dto.default_manager_id || null,
      dto.send_welcome_email ?? true,
      dto.welcome_email_subject || 'Welcome to {{company_name}}',
      dto.welcome_email_body || this.getDefaultWelcomeEmailBody(),
      dto.is_active ?? true,
      dto.is_default ?? false,
      createdBy || null,
      dto.create_in_microsoft ?? false,
      dto.microsoft_license_sku || null,
    ];

    const result = await db.query(query, values);
    if (dto.timeline !== undefined) {
      const withTimeline = await db.query(
        'UPDATE onboarding_templates SET timeline = $1 WHERE id = $2 RETURNING *',
        [timelineForStorage(dto.timeline), result.rows[0].id]
      );
      return this.mapRowToTemplate(withTimeline.rows[0]);
    }
    return this.mapRowToTemplate(result.rows[0]);
  }

  /**
   * Update an onboarding template
   */
  async updateTemplate(
    id: string,
    dto: UpdateOnboardingTemplateDTO
  ): Promise<OnboardingTemplate | null> {
    const template = await this.getTemplate(id);
    if (!template) return null;

    const updates: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    const fieldMappings: Partial<Record<keyof UpdateOnboardingTemplateDTO, string>> = {
      name: 'name',
      description: 'description',
      department_id: 'department_id',
      google_license_sku: 'google_license_sku',
      google_org_unit_path: 'google_org_unit_path',
      create_in_microsoft: 'create_in_microsoft',
      microsoft_license_sku: 'microsoft_license_sku',
      default_job_title: 'default_job_title',
      default_manager_id: 'default_manager_id',
      signature_template_id: 'signature_template_id',
      send_welcome_email: 'send_welcome_email',
      welcome_email_subject: 'welcome_email_subject',
      welcome_email_body: 'welcome_email_body',
      is_active: 'is_active',
      is_default: 'is_default',
    };

    for (const [dtoKey, dbColumn] of Object.entries(fieldMappings)) {
      if (dto[dtoKey as keyof UpdateOnboardingTemplateDTO] !== undefined) {
        updates.push(`${dbColumn} = $${paramIndex}`);
        values.push(dto[dtoKey as keyof UpdateOnboardingTemplateDTO]);
        paramIndex++;
      }
    }

    // Handle JSON fields separately
    if (dto.google_services !== undefined) {
      updates.push(`google_services = $${paramIndex}`);
      values.push(JSON.stringify(dto.google_services));
      paramIndex++;
    }

    if (dto.group_ids !== undefined) {
      updates.push(`group_ids = $${paramIndex}`);
      values.push(dto.group_ids);
      paramIndex++;
    }

    if (dto.shared_drive_access !== undefined) {
      updates.push(`shared_drive_access = $${paramIndex}`);
      values.push(JSON.stringify(dto.shared_drive_access));
      paramIndex++;
    }

    if (dto.calendar_subscriptions !== undefined) {
      updates.push(`calendar_subscriptions = $${paramIndex}`);
      values.push(dto.calendar_subscriptions);
      paramIndex++;
    }

    if (dto.timeline !== undefined) {
      updates.push(`timeline = $${paramIndex}`);
      values.push(timelineForStorage(dto.timeline));
      paramIndex++;
    }

    if (updates.length === 0) return template;

    values.push(id);
    const query = `
      UPDATE onboarding_templates
      SET ${updates.join(', ')}
      WHERE id = $${paramIndex}
      RETURNING *
    `;

    const result = await db.query(query, values);
    return this.mapRowToTemplate(result.rows[0]);
  }

  /**
   * Delete an onboarding template; TemplateInUseError when something still needs it.
   */
  async deleteTemplate(id: string): Promise<boolean> {
    await assertTemplateNotWaitedFor(id);
    const result = await db.query(
      'DELETE FROM onboarding_templates WHERE id = $1',
      [id]
    );
    return result.rowCount !== null && result.rowCount > 0;
  }

  // ==========================================
  // ONBOARDING EXECUTION
  // ==========================================

  /**
   * Execute onboarding for a new user
   */
  async executeOnboarding(
    organizationId: string,
    config: OnboardingConfig,
    options: {
      actionId?: string;
      triggeredBy?: string;
      triggeredByUserId?: string;
    } = {}
  ): Promise<OnboardingResult> {
    const result: OnboardingResult = {
      success: true,
      errors: [],
      stepsCompleted: [],
      stepsFailed: [],
      stepsSkipped: [],
    };

    const logOptions = {
      actionId: options.actionId,
      userEmail: config.email,
      triggeredBy: options.triggeredBy as any || 'system',
      triggeredByUserId: options.triggeredByUserId,
    };

    let stepOrder = 0;

    try {
      // Step 1: Validate configuration
      stepOrder++;
      const validateStart = Date.now();
      const validationErrors = this.validateConfig(config);
      if (validationErrors.length > 0) {
        result.errors.push(...validationErrors);
        result.success = false;
        await lifecycleLogService.logFailure(
          organizationId,
          'onboard',
          'validate_config',
          validationErrors.join('; '),
          { ...logOptions, stepOrder, durationMs: Date.now() - validateStart }
        );
        return result;
      }
      await lifecycleLogService.logSuccess(
        organizationId,
        'onboard',
        'validate_config',
        { ...logOptions, stepOrder, durationMs: Date.now() - validateStart }
      );
      result.stepsCompleted.push('validate_config');

      // An address Helios already has stops here, before Google is asked. Asked
      // later, Google would create an account that Helios then cannot save.
      const existing = await db.query(
        'SELECT id FROM person_directory WHERE LOWER(email) = LOWER($1) AND organization_id = $2',
        [config.email, organizationId]
      );
      if (existing.rows.length > 0) {
        result.errors.push(`A user with the email ${config.email} already exists.`);
        result.success = false;
        result.stepsFailed.push('create_helios_user');
        await lifecycleLogService.logFailure(
          organizationId,
          'onboard',
          'create_helios_user',
          'A user with this email already exists',
          { ...logOptions, stepOrder: stepOrder + 1 }
        );
        return result;
      }

      // One first password for both accounts.
      config.temp_password = this.generateTempPassword();

      // Step 2: Create the Google Workspace account first. Helios adds the
      // person only once Google has accepted it. Until 2026-12-05 the Helios
      // record was written first and kept when Google refused, which left a
      // person in Helios only although the onboarding asked for both. When
      // Google Workspace is not set up, the step is recorded as failed and the
      // person is created in Helios only, as before.
      stepOrder++;
      const gwStart = Date.now();
      let gwUser: { id: string } | null = null;
      try {
        gwUser = await this.createGoogleUser(organizationId, config);
        result.googleUserId = gwUser.id;
        await lifecycleLogService.logSuccess(
          organizationId,
          'onboard',
          'create_google_account',
          {
            ...logOptions,
            stepOrder,
            durationMs: Date.now() - gwStart,
            targetResourceType: 'google_user',
            targetResourceId: gwUser.id,
            targetResourceName: config.email,
          }
        );
        result.stepsCompleted.push('create_google_account');
      } catch (error: any) {
        await lifecycleLogService.logFailure(
          organizationId,
          'onboard',
          'create_google_account',
          error,
          { ...logOptions, stepOrder, durationMs: Date.now() - gwStart }
        );
        result.stepsFailed.push('create_google_account');
        if (!(error instanceof GoogleNotSetUpError)) {
          const reason = String(error?.message || 'unknown error').replace(/\.+$/, '');
          result.errors.push(
            `Google Workspace refused the new account: ${reason}. Nothing was created in Helios or Google Workspace.`
          );
          result.success = false;
          return result;
        }
        result.errors.push(`Failed to create Google account: ${error.message}`);
      }

      // Step 3: Create the Helios user record
      stepOrder++;
      const heliosStart = Date.now();
      try {
        const heliosUser = await this.createHeliosUser(organizationId, config, gwUser?.id);
        result.userId = heliosUser.id;
        await lifecycleLogService.logSuccess(
          organizationId,
          'onboard',
          'create_helios_user',
          {
            ...logOptions,
            userId: heliosUser.id,
            stepOrder,
            durationMs: Date.now() - heliosStart,
            details: { email: config.email },
          }
        );
        result.stepsCompleted.push('create_helios_user');
      } catch (error: any) {
        const duplicate = error?.code === '23505' || /duplicate key/i.test(error?.message ?? '');
        const why = duplicate
          ? `A user with the email ${config.email} already exists.`
          : `Failed to create Helios user: ${error.message}`;
        result.errors.push(
          gwUser
            ? `${why} The Google Workspace account was created; the next directory sync adds the person to Helios.`
            : why
        );
        result.success = false;
        await lifecycleLogService.logFailure(
          organizationId,
          'onboard',
          'create_helios_user',
          error,
          { ...logOptions, stepOrder, durationMs: Date.now() - heliosStart }
        );
        result.stepsFailed.push('create_helios_user');
        // Can't continue without Helios user
        return result;
      }

      // Record the link. Kept apart from the creation step: if this fails the
      // account still exists in Google, and the result must say so rather
      // than report that the account was not created.
      if (gwUser) {
        try {
          await this.linkGoogleUser(organizationId, result.userId!, gwUser.id, config.email);
        } catch (linkError: any) {
          result.errors.push(
            `The Google account was created, but Helios could not record the link to it: ${linkError.message}. Run a sync to repair it.`
          );
          await lifecycleLogService.logFailure(organizationId, 'onboard', 'link_google_account', linkError, {
            ...logOptions,
            userId: result.userId,
            stepOrder,
          });
          result.stepsFailed.push('link_google_account');
        }
      }

      // Step 3b: Create Microsoft 365 account — opt-in via the template
      // (create_in_microsoft). Best-effort like the Google step.
      if (config.create_in_microsoft) {
        stepOrder++;
        const msStart = Date.now();
        try {
          const msUser = await this.createMicrosoftUser(organizationId, config);
          await this.linkMicrosoftUser(result.userId!, msUser.id, msUser.upn, organizationId, config);
          await lifecycleLogService.logSuccess(
            organizationId,
            'onboard',
            'create_microsoft_account',
            {
              ...logOptions,
              userId: result.userId,
              stepOrder,
              durationMs: Date.now() - msStart,
              targetResourceType: 'microsoft_user',
              targetResourceId: msUser.id,
              targetResourceName: config.email,
            }
          );
          result.stepsCompleted.push('create_microsoft_account');
        } catch (error: any) {
          result.errors.push(`Failed to create Microsoft 365 account: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'onboard',
            'create_microsoft_account',
            error,
            { ...logOptions, userId: result.userId, stepOrder, durationMs: Date.now() - msStart }
          );
          result.stepsFailed.push('create_microsoft_account');
        }
      } else {
        result.stepsSkipped.push('create_microsoft_account');
      }

      // Step 4: Set Org Unit (if Google account was created)
      if (result.googleUserId && config.google_org_unit_path) {
        stepOrder++;
        const ouStart = Date.now();
        try {
          // The account is created directly in this org unit (createGoogleUser
          // passes org_unit_path). A second call here ran before Google had
          // finished creating the account and was refused, so the step is
          // recorded as done at creation and nothing more is sent.
          await lifecycleLogService.logSuccess(
            organizationId,
            'onboard',
            'set_org_unit',
            {
              ...logOptions,
              userId: result.userId,
              stepOrder,
              durationMs: Date.now() - ouStart,
              details: { google_org_unit_path: config.google_org_unit_path, set_at_creation: true },
            }
          );
          result.stepsCompleted.push('set_org_unit');
        } catch (error: any) {
          result.errors.push(`Failed to set org unit: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'onboard',
            'set_org_unit',
            error,
            { ...logOptions, userId: result.userId, stepOrder, durationMs: Date.now() - ouStart }
          );
          result.stepsFailed.push('set_org_unit');
        }
      } else if (config.google_org_unit_path) {
        result.stepsSkipped.push('set_org_unit');
      }

      // Step 4b: Google licence from the template. Until 2026-12-01 the
      // template's licence was saved but never applied (only Microsoft
      // licences were), so a new person started without one and nothing said so.
      if (result.googleUserId && config.google_license_sku) {
        stepOrder++;
        const licStart = Date.now();
        const skuName = GOOGLE_WORKSPACE_SKUS[config.google_license_sku]?.name ?? config.google_license_sku;
        // The account was created moments ago; Google may still be setting it
        // up. Wait on that one answer only, and record the wait with the step.
        const { result: lic, waits: setupWaits, waitedMs: setupWaitedMs } = await waitForGoogleSetup(
          () => googleWorkspaceService.assignGoogleLicense(organizationId, config.email, config.google_license_sku!),
          (r) => !r.success && isGoogleSetupRefusal(r.error),
        );
        if (lic.success) {
          await lifecycleLogService.logSuccess(organizationId, 'onboard', 'assign_google_license', {
            ...logOptions,
            userId: result.userId,
            stepOrder,
            durationMs: Date.now() - licStart,
            details: { google_license_sku: config.google_license_sku, sku_name: skuName, action: lic.action, ...(setupWaits ? { waited_for_google_setup_ms: setupWaitedMs } : {}) },
          });
          result.stepsCompleted.push('assign_google_license');
        } else {
          result.errors.push(
            `The Google account was created, but the ${skuName} licence was not assigned: ${lic.error || 'unknown error'}${setupWaits ? ` (Helios waited ${Math.round(setupWaitedMs / 1000)} s for Google to finish setting up the account)` : ''}. Assign it from the person's page.`
          );
          await lifecycleLogService.logFailure(
            organizationId,
            'onboard',
            'assign_google_license',
            new Error(lic.error || 'unknown error'),
            { ...logOptions, userId: result.userId, stepOrder, durationMs: Date.now() - licStart }
          );
          result.stepsFailed.push('assign_google_license');
        }
      } else if (config.google_license_sku) {
        result.stepsSkipped.push('assign_google_license');
      }

      // Step 5: Add to groups
      if (config.group_ids && config.group_ids.length > 0) {
        stepOrder++;
        const groupStart = Date.now();
        const groupResults = await this.addToGroups(organizationId, config.email, config.group_ids);

        if (groupResults.failed.length === 0) {
          await lifecycleLogService.logSuccess(
            organizationId,
            'onboard',
            'add_to_groups',
            {
              ...logOptions,
              userId: result.userId,
              stepOrder,
              durationMs: Date.now() - groupStart,
              details: { groups: groupResults.succeeded },
            }
          );
          result.stepsCompleted.push('add_to_groups');
        } else {
          result.errors.push(`Failed to add to some groups: ${groupResults.failed.join(', ')}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'onboard',
            'add_to_groups',
            `Partial failure: ${groupResults.failed.join(', ')}`,
            {
              ...logOptions,
              userId: result.userId,
              stepOrder,
              durationMs: Date.now() - groupStart,
              details: { succeeded: groupResults.succeeded, failed: groupResults.failed },
            }
          );
          result.stepsFailed.push('add_to_groups');
        }
      }

      // Step 6: Add to Shared Drives
      if (config.shared_drive_access && config.shared_drive_access.length > 0) {
        stepOrder++;
        const driveStart = Date.now();
        try {
          await this.addToSharedDrives(organizationId, config.email, config.shared_drive_access);
          await lifecycleLogService.logSuccess(
            organizationId,
            'onboard',
            'add_to_shared_drives',
            {
              ...logOptions,
              userId: result.userId,
              stepOrder,
              durationMs: Date.now() - driveStart,
              details: { drives: config.shared_drive_access.map(d => d.drive_id) },
            }
          );
          result.stepsCompleted.push('add_to_shared_drives');
        } catch (error: any) {
          result.errors.push(`Failed to add to Shared Drives: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'onboard',
            'add_to_shared_drives',
            error,
            { ...logOptions, userId: result.userId, stepOrder, durationMs: Date.now() - driveStart }
          );
          result.stepsFailed.push('add_to_shared_drives');
        }
      }

      // Step 7: Subscribe to calendars
      if (config.calendar_subscriptions && config.calendar_subscriptions.length > 0) {
        stepOrder++;
        // Calendar subscriptions require end-user consent, skip for now
        await lifecycleLogService.logSkipped(
          organizationId,
          'onboard',
          'subscribe_to_calendars',
          'Calendar subscriptions require end-user action',
          { ...logOptions, userId: result.userId, stepOrder }
        );
        result.stepsSkipped.push('subscribe_to_calendars');
      }

      // Step 8: Set signature (placeholder - requires signature-management feature)
      if (config.signature_template_id) {
        stepOrder++;
        await lifecycleLogService.logSkipped(
          organizationId,
          'onboard',
          'set_signature',
          'Signature management not yet implemented',
          { ...logOptions, userId: result.userId, stepOrder }
        );
        result.stepsSkipped.push('set_signature');
      }

      // Step 8b: Keep the first password so an admin can hand it over. It is
      // never emailed, and was otherwise lost (nobody could sign in). Stored
      // encrypted; the admin reveals it once from the person's page
      // (Settings > Reveal Initial Password).
      if (config.temp_password && result.userId) {
        try {
          await storeInitialPassword(organizationId, config.email, config.temp_password, logOptions.triggeredByUserId ?? null);
          result.stepsCompleted.push('store_initial_password');
        } catch (error: any) {
          result.errors.push(`The account was created, but its first password could not be kept for you to hand over: ${error.message}. Set a new password in the Google Admin console.`);
          result.stepsFailed.push('store_initial_password');
        }
      }

      // Step 9: Welcome email. Recorded as what happened: sent only when the
      // email provider accepted it, failed with the provider's reason, or
      // skipped with the reason nothing could be sent. (Until 2026-12-06 it
      // was always recorded as skipped, "Helios does not send email yet",
      // also on an install where email was set up.)
      if (config.send_welcome_email && result.userId) {
        stepOrder++;
        const welcomeStart = Date.now();
        const welcome = await this.sendWelcomeEmail(
          organizationId,
          result.userId,
          config.personal_email,
          result.stepsCompleted.includes('store_initial_password')
        );
        result.welcomeEmail = welcome;
        const stepLog = { ...logOptions, userId: result.userId, stepOrder };
        if (welcome.outcome === 'sent') {
          await lifecycleLogService.logSuccess(organizationId, 'onboard', 'send_welcome_email', {
            ...stepLog,
            durationMs: Date.now() - welcomeStart,
            details: { to: config.personal_email, email: 'password_setup_link', link_valid_hours: WELCOME_LINK_HOURS },
          });
          result.stepsCompleted.push('send_welcome_email');
        } else if (welcome.outcome === 'failed') {
          result.errors.push(welcome.message);
          await lifecycleLogService.logFailure(organizationId, 'onboard', 'send_welcome_email', welcome.message, {
            ...stepLog,
            durationMs: Date.now() - welcomeStart,
          });
          result.stepsFailed.push('send_welcome_email');
        } else {
          await lifecycleLogService.logSkipped(organizationId, 'onboard', 'send_welcome_email', welcome.message, stepLog);
          result.stepsSkipped.push('send_welcome_email');
        }
      }

      // Step 10: Finalize
      stepOrder++;
      await lifecycleLogService.logSuccess(
        organizationId,
        'onboard',
        'finalize',
        {
          ...logOptions,
          userId: result.userId,
          stepOrder,
          details: {
            steps_completed: result.stepsCompleted.length,
            steps_failed: result.stepsFailed.length,
            steps_skipped: result.stepsSkipped.length,
          },
        }
      );
      result.stepsCompleted.push('finalize');

      // Success means every step that ran succeeded. A run with failed steps
      // is reported as partial (the route answers 207 with the reasons), so a
      // caller never reads "success" next to a list of errors.
      result.success = result.stepsFailed.length === 0;

    } catch (error: any) {
      logger.error('Onboarding failed', { organizationId, email: config.email, error: error.message });
      result.success = false;
      result.errors.push(`Onboarding failed: ${error.message}`);
    }

    await activityTracker.trackLifecycleRun(organizationId, 'onboarded', { userId: result.userId, email: config.email }, result, options.triggeredByUserId);
    return result;
  }

  /**
   * Execute onboarding from a template
   */
  async executeFromTemplate(
    organizationId: string,
    templateId: string,
    userDetails: {
      email: string;
      firstName: string;
      lastName: string;
      personalEmail?: string;
      job_title_name?: string;
      reports_to_id?: string;
      departmentId?: string;
    },
    options: {
      actionId?: string;
      triggeredBy?: string;
      triggeredByUserId?: string;
      configOverrides?: Partial<OnboardingConfig>;
    } = {}
  ): Promise<OnboardingResult> {
    const template = await this.getTemplate(templateId);
    if (!template) {
      return {
        success: false,
        errors: ['Template not found'],
        stepsCompleted: [],
        stepsFailed: ['validate_config'],
        stepsSkipped: [],
      };
    }

    // Build config from template + user details
    const config: OnboardingConfig = {
      email: userDetails.email,
      first_name: userDetails.firstName,
      last_name: userDetails.lastName,
      personal_email: userDetails.personalEmail,
      job_title_name: userDetails.job_title_name || template.default_job_title || undefined,
      reports_to_id: userDetails.reports_to_id || template.default_manager_id || undefined,
      department_id: userDetails.departmentId || template.department_id || undefined,
      google_license_sku: template.google_license_sku || undefined,
      google_org_unit_path: template.google_org_unit_path || undefined,
      google_services: template.google_services,
      create_in_microsoft: template.create_in_microsoft ?? false,
      microsoft_license_sku: template.microsoft_license_sku || undefined,
      group_ids: template.group_ids,
      shared_drive_access: template.shared_drive_access,
      calendar_subscriptions: template.calendar_subscriptions,
      signature_template_id: template.signature_template_id || undefined,
      send_welcome_email: template.send_welcome_email,
      welcome_email_subject: template.welcome_email_subject,
      welcome_email_body: template.welcome_email_body,
      ...options.configOverrides,
    };

    return this.executeOnboarding(organizationId, config, options);
  }

  // ==========================================
  // HELPER METHODS
  // ==========================================

  private validateConfig(config: OnboardingConfig): string[] {
    const errors: string[] = [];

    if (!config.email) errors.push('Email is required');
    else if ((config.email.length > 254 || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(config.email))) errors.push('Invalid email format');

    if (!config.first_name) errors.push('First name is required');
    if (!config.last_name) errors.push('Last name is required');

    const oldName = retiredStoredName({ shared_drive_access: config.shared_drive_access }, SHARED_DRIVE_NAMES);
    if (oldName) {
      errors.push(`The shared drives were saved by an earlier build of Helios with ${oldName}, which is no longer read; use ${SHARED_DRIVE_NAMES[oldName]}. Choose the shared drives in the template again.`);
    }

    return errors;
  }

  private async createHeliosUser(organizationId: string, config: OnboardingConfig, googleId?: string): Promise<{ id: string }> {
    // The first password, shared with the Google account (set by
    // executeOnboarding). The person replaces it at first sign-in.
    const tempPassword = config.temp_password || this.generateTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 12);
    config.temp_password = tempPassword;

    // The person, their Helios account (signs in with the first password and
    // must replace it) and the Google account made in step 2, in one
    // transaction: the person is never listed without the Google link, so a
    // suspend straight away reaches Google.
    const id = await db.inTransaction(async () => {
      const personId = await createPerson({
        organization_id: organizationId,
        email: config.email,
        first_name: config.first_name,
        last_name: config.last_name,
        job_title_name: config.job_title_name || undefined,
        department_id: config.department_id || null,
        reports_to_id: config.reports_to_id || null,
      });
      await createAccount({
        personId,
        organizationId,
        email: config.email,
        status: 'active',
        emailVerified: false,
        mustChangePassword: true,
      });
      // An organization address pinned to Google signs in with Google: no
      // Helios password and nothing to change (core refuses a password on it).
      const { signsInWithGoogle } = await settleNewAccount(personId);
      if (!signsInWithGoogle) await setPasswordHash(personId, passwordHash);
      if (googleId) {
        await upsertPlatformAccount({
          organization_id: organizationId,
          source: 'google_workspace',
          external_id: googleId,
          person_id: personId,
          email: config.email,
          sync_status: 'synced',
        });
      }
      return personId;
    });

    // D-084 (1): must_change_password is set on the account above. This
    // temporary password is known to the admin (it is never emailed); the
    // person must replace it at their first Helios sign-in.
    return { id };
  }

  private async createGoogleUser(organizationId: string, config: OnboardingConfig): Promise<{ id: string }> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) {
      throw new GoogleNotSetUpError('Google Workspace not configured');
    }

    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) {
      throw new GoogleNotSetUpError('Admin email not configured');
    }

    const adminClient = this.createAdminClient(credentials, adminEmail);

    const tempPassword = config.temp_password || this.generateTempPassword();

    // The manager goes to Google too, as editing a person in Helios does.
    // Until 2026-12-01 onboarding stored it in Helios only, so Google's
    // directory showed the new person with no manager.
    let managerEmail: string | null = null;
    if (config.reports_to_id) {
      const m = await db.query(
        'SELECT email FROM person_directory WHERE id = $1 AND organization_id = $2',
        [config.reports_to_id, organizationId]
      );
      managerEmail = m.rows[0]?.email ?? null;
    }

    const response = await adminClient.users.insert({
      requestBody: {
        primaryEmail: config.email,
        name: {
          givenName: config.first_name,
          familyName: config.last_name,
        },
        password: tempPassword,
        changePasswordAtNextLogin: true,
        orgUnitPath: config.google_org_unit_path || '/',
        organizations: config.job_title_name ? toGoogleOrganizations({ job_title_name: config.job_title_name }) : undefined,
        relations: managerEmail ? toGoogleManager(managerEmail) : undefined,
      },
    });
    markGoogleAccountCreated(config.email);

    return { id: response.data.id! };
  }

  private async linkGoogleUser(organizationId: string, userId: string, googleId: string, email: string): Promise<void> {
    // Record the Google account on the person (already done at creation; repeated safely).
    await upsertPlatformAccount({
      organization_id: organizationId,
      source: 'google_workspace',
      external_id: googleId,
      person_id: userId,
      email,
      sync_status: 'synced',
    });

    // Also create entry in gw_synced_users if it doesn't exist
    await db.query(`
      INSERT INTO gw_synced_users (
        organization_id,
        google_id,
        email,
        given_name,
        family_name,
        is_admin,
        is_suspended,
        last_sync_at
      )
      SELECT organization_id, $1, $2, first_name, last_name, false, false, NOW()
      FROM person_directory WHERE id = $3
      ON CONFLICT (organization_id, google_id) DO UPDATE SET last_sync_at = NOW()
    `, [googleId, email, userId]);
  }

  private async createMicrosoftUser(
    organizationId: string,
    config: OnboardingConfig,
  ): Promise<{ id: string; upn: string }> {
    const initialized = await microsoftGraphService.initialize(organizationId);
    if (!initialized) {
      throw new Error('Microsoft 365 not configured');
    }

    const localPart = config.email.split('@')[0];
    const emailDomain = (config.email.split('@')[1] || '').toLowerCase();
    // UPN must be on a verified tenant domain.
    let upn = config.email.toLowerCase();
    try {
      const domains = await microsoftGraphService.getVerifiedDomains();
      const verified = domains.filter(d => d.isVerified).map(d => d.name.toLowerCase());
      if (!verified.includes(emailDomain)) {
        const def = domains.find(d => d.isDefault) || domains[0];
        if (def) upn = `${localPart}@${def.name}`;
      }
    } catch {
      // fall back to the email as the UPN
    }

    const password = config.temp_password || this.generateTempPassword();
    const created: any = await microsoftGraphService.createUser({
      display_name: `${config.first_name} ${config.last_name}`.trim(),
      mail_nickname: localPart,
      upn,
      password,
      is_account_enabled: true,
      job_title_name: config.job_title_name || undefined,
    });
    const id = created?.id;
    if (!id) throw new Error('Microsoft 365 create returned no id');

    // Optional license — set usageLocation first (Graph requires it for assign).
    if (config.microsoft_license_sku) {
      const lic = await db.query(
        `SELECT external_id AS sku_id FROM platform_licenses
          WHERE organization_id = $1 AND source = 'microsoft_365' AND (id::text = $2 OR external_id = $2 OR sku_code = $2) LIMIT 1`,
        [organizationId, String(config.microsoft_license_sku)]
      );
      const skuId = lic.rows[0]?.sku_id;
      if (skuId) {
        try {
          const country = await microsoftGraphService.getTenantCountry();
          if (country) await microsoftGraphService.updateUser(id, { usage_location: country });
        } catch {
          // best-effort
        }
        await microsoftGraphService.assignLicense(id, [skuId]);
      }
    }

    return { id, upn };
  }

  private async linkMicrosoftUser(
    userId: string,
    microsoftId: string,
    upn: string,
    organizationId: string,
    config: OnboardingConfig,
  ): Promise<void> {
    await upsertPlatformAccount({
      organization_id: organizationId,
      source: 'microsoft_365',
      external_id: microsoftId,
      person_id: userId,
      email: upn,
      sync_status: 'synced',
    });
    // Mirror into ms_synced_users so group/license routes can act immediately.
    await db.query(
      `INSERT INTO ms_synced_users (organization_id, ms_id, upn, display_name, email, is_account_enabled, last_sync_at)
       VALUES ($1, $2, $3, $4, $5, true, NOW())
       ON CONFLICT (organization_id, ms_id) DO UPDATE SET
         upn = EXCLUDED.upn, display_name = EXCLUDED.display_name, email = EXCLUDED.email, last_sync_at = NOW()`,
      [organizationId, microsoftId, upn, `${config.first_name} ${config.last_name}`.trim(), config.email.toLowerCase()]
    );
  }

  private async addToGroups(
    organizationId: string,
    email: string,
    groupIds: string[]
  ): Promise<{ succeeded: string[]; failed: string[] }> {
    const succeeded: string[] = [];
    const failed: string[] = [];

    const credentials = await this.getCredentials(organizationId);
    if (!credentials) {
      return { succeeded: [], failed: groupIds };
    }

    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) {
      return { succeeded: [], failed: groupIds };
    }

    const adminClient = this.createAdminClient(credentials, adminEmail);

    for (const groupId of groupIds) {
      try {
        // The group's address and Google id (core groups).
        const groupResult = await db.query(
          "SELECT email, external_id FROM groups WHERE id = $1 AND external_source = 'google_workspace' AND NOT is_system",
          [groupId]
        );

        if (groupResult.rows.length === 0) {
          // A group the template names that Helios no longer has (deleted in
          // Google, or an id a group sync used to reissue). Say so in words.
          failed.push(`a group in the template that no longer exists (${groupId}); edit the template to remove it`);
          continue;
        }

        const groupKey = groupResult.rows[0].external_id || groupResult.rows[0].email;

        await adminClient.members.insert({
          groupKey,
          requestBody: {
            email,
            role: 'MEMBER',
          },
        });

        // Helios's copy follows, as a synced member, through the audited
        // member function. If the person is not in Helios yet, the next
        // group sync brings the membership.
        try {
          const personId = (await peopleByEmail(organizationId, [email])).get(email.toLowerCase());
          if (personId) {
            await addGroupMember({
              groupId, personId, actorId: null, source: 'synced', role: 'member',
              context: { actorType: 'system', reason: 'onboarding' },
            });
          }
        } catch (mirrorError: any) {
          logger.warn('Added to the Google group, but not yet in Helios', { groupId, error: mirrorError.message });
        }

        succeeded.push(groupId);
      } catch (error: any) {
        logger.error('Failed to add user to group', { email, groupId, error: error.message });
        failed.push(groupId);
      }
    }

    return { succeeded, failed };
  }

  private async addToSharedDrives(
    organizationId: string,
    email: string,
    drives: Array<{ drive_id: string; role: string }>
  ): Promise<void> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) throw new Error('Google Workspace not configured');

    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) throw new Error('Admin email not configured');

    const jwtClient = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: ['https://www.googleapis.com/auth/drive'],
      subject: adminEmail,
    });

    const driveService = google.drive({ version: 'v3', auth: jwtClient });

    for (const drive of drives) {
      await driveService.permissions.create({
        fileId: drive.drive_id,
        supportsAllDrives: true,
        requestBody: {
          type: 'user',
          role: drive.role,
          emailAddress: email,
        },
      });
    }
  }

  private generateTempPassword(): string {
    const chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const specialChars = '!@#$%^&*';
    let password = '';

    for (let i = 0; i < 12; i++) {
      password += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    password += specialChars.charAt(Math.floor(Math.random() * specialChars.length));

    return password;
  }

  /**
   * Send the new person their welcome email and say what happened.
   *
   * The email is the account setup email (PasswordSetupService): a link, sent
   * to the personal address, where the person sets their own password for
   * Helios and their Google account. It goes through the shared sender, so it
   * shows in Settings > Email, Recent emails. A password is never emailed: the
   * onboarding template's own welcome text has a {{temp_password}} variable,
   * so that text is not sent.
   */
  private async sendWelcomeEmail(
    organizationId: string,
    userId: string,
    personalEmail: string | undefined,
    firstPasswordKept: boolean
  ): Promise<WelcomeEmailOutcome> {
    const handOver = firstPasswordKept
      ? " The first password is kept for you: open the person's page, Settings, Reveal Initial Password."
      : '';
    const to = (personalEmail || '').trim();
    if (!to) {
      return { outcome: 'skipped', message: `No welcome email was sent: no personal email address was given.${handOver}` };
    }
    if (!(await isEmailConfigured(organizationId))) {
      return { outcome: 'skipped', message: `No welcome email was sent. ${EMAIL_NOT_CONFIGURED_MESSAGE}${handOver}` };
    }

    const startedAt = Date.now();
    // An onboarding run again for the same person does not send a second
    // welcome while the first link still works.
    const email = await PasswordSetupService.sendPasswordSetupEmail(userId, organizationId, to, WELCOME_LINK_HOURS, undefined, {
      skipIfSentWithinHours: WELCOME_LINK_HOURS,
    });
    if (email.state === 'sent') {
      return {
        outcome: 'sent',
        message: `A welcome email was sent to ${to}. It holds a link, good for ${WELCOME_LINK_HOURS} hours, to set a password. No password was emailed.`,
      };
    }
    if (email.state === 'duplicate') {
      return email.existingStatus === 'sent'
        ? {
            outcome: 'skipped',
            message: `No new welcome email was sent: one went to ${to} less than ${WELCOME_LINK_HOURS} hours ago and its link still works.${handOver}`,
          }
        : {
            outcome: 'queued',
            message: `A welcome email to ${to} is already waiting to be sent, so no second one was queued. Settings > Email shows its progress.${handOver}`,
          };
    }
    if (email.state === 'queued') {
      return {
        outcome: 'queued',
        message: `The welcome email to ${to} has not been sent yet: ${queuedReasonText(email)}. Settings > Email shows its progress. No password is emailed.${handOver}`,
      };
    }
    const reason = (email.message || '').trim().replace(/\.+$/, '') || (await this.welcomeEmailFailureReason(organizationId, to, startedAt));
    return {
      outcome: 'failed',
      message: `The welcome email to ${to} was not sent: ${reason || 'Helios could not prepare it (the server log has the reason)'}.${handOver}`,
    };
  }

  /**
   * Why the setup email just attempted was not sent, from the send log (the
   * record behind Settings > Email, Recent emails). The setup service reports
   * only sent or not; every attempt it makes is recorded there with the
   * provider's reason. Null when no attempt from this run is recorded.
   */
  private async welcomeEmailFailureReason(organizationId: string, to: string, startedAt: number): Promise<string | null> {
    try {
      const attempts = await listRecentAttempts(organizationId, 10);
      const attempt = attempts.find(
        (a) =>
          a.purpose === 'password_setup' &&
          a.to_address.toLowerCase() === to.toLowerCase() &&
          // Ten seconds of allowance for the database clock.
          new Date(a.attempted_at).getTime() >= startedAt - 10_000
      );
      if (!attempt || attempt.status !== 'failed') return null;
      const reason = (attempt.error_message || attempt.error_code || '').trim().replace(/\.+$/, '');
      return reason || null;
    } catch (error: any) {
      logger.warn('Could not read the send log for a failed welcome email', { organizationId, error: error?.message });
      return null;
    }
  }

  private getDefaultWelcomeEmailBody(): string {
    return `Hi {{first_name}},

Your account has been created:
- Email: {{work_email}}
- Temporary Password: {{temp_password}}

Please sign in at {{login_url}} and change your password immediately.

Welcome to the team!`;
  }

  // ==========================================
  // GOOGLE WORKSPACE HELPERS
  // ==========================================

  private async getCredentials(organizationId: string): Promise<ServiceAccountCredentials | null> {
    try {
      const result = await db.query(
        'SELECT service_account_key FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (result.rows.length === 0) return null;
      return decodeServiceAccountKey(result.rows[0].service_account_key);
    } catch (error) {
      return null;
    }
  }

  private async getAdminEmail(organizationId: string): Promise<string | null> {
    try {
      const result = await db.query(
        'SELECT admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );
      return result.rows[0]?.admin_email || null;
    } catch (error) {
      return null;
    }
  }

  private createAdminClient(credentials: ServiceAccountCredentials, adminEmail: string) {
    const jwtClient = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: ADMIN_SDK_CLIENT_SCOPES.onboarding,
      subject: adminEmail,
    });

    return google.admin({ version: 'directory_v1', auth: jwtClient });
  }

  // ==========================================
  // ROW MAPPING
  // ==========================================

  private mapRowToTemplate(row: any): OnboardingTemplate {
    return {
      id: row.id,
      organization_id: row.organization_id,
      timeline: timelineFromRow(row.timeline),
      name: row.name,
      description: row.description,
      department_id: row.department_id,
      google_license_sku: row.google_license_sku,
      google_org_unit_path: row.google_org_unit_path,
      google_services: row.google_services || {},
      create_in_microsoft: row.create_in_microsoft ?? false,
      microsoft_license_sku: row.microsoft_license_sku,
      group_ids: row.group_ids || [],
      shared_drive_access: row.shared_drive_access || [],
      calendar_subscriptions: row.calendar_subscriptions || [],
      signature_template_id: row.signature_template_id,
      default_job_title: row.default_job_title,
      default_manager_id: row.default_manager_id,
      send_welcome_email: row.send_welcome_email,
      welcome_email_subject: row.welcome_email_subject,
      welcome_email_body: row.welcome_email_body,
      is_active: row.is_active,
      is_default: row.is_default,
      created_by: row.created_by,
      created_at: new Date(row.created_at),
      updated_at: new Date(row.updated_at),
    };
  }
}

export const userOnboardingService = new UserOnboardingService();
export default userOnboardingService;
