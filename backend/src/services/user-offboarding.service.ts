/**
 * User Offboarding Service
 *
 * Handles automated user offboarding with Google Workspace integration.
 * Transfers data, revokes access, suspends/deletes accounts, etc.
 */

import { createHash } from 'node:crypto';
import { google } from 'googleapis';
import { JWT } from 'google-auth-library';
import { userClient } from '../lib/google-delegation-subject.js';
import { db } from '../database/connection.js';
import { timelineForStorage, timelineFromRow } from '../lib/template-timeline.js';
import { assertTemplateNotWaitedFor } from '../lib/template-waiting.js';
import { decodeServiceAccountKey } from './gw-credentials.js';
import { logger } from '../utils/logger.js';
import { orgPolicyService } from './org-policy.service.js';
import { userSnapshotService, type LicensesUnread } from './user-snapshot.service.js';
import { GOOGLE_LICENSE_PRODUCTS } from '../config/google-license-skus.js';
import { lifecycleLogService } from './lifecycle-log.service.js';
import { activityTracker } from './activity-tracker.service.js';
import { assertNotProtectedAdmin } from './admin-protection.js';
import {
  asGoogleAccountId, googleAccountIdOf, microsoftAccountIdOf, readGoogleAccount, readGoogleAccountAt, renamedGoogleAccount,
  type GoogleAccount, type GoogleAccountId, type GooglePrimaryAddress, type MicrosoftAccountId,
} from '../lib/vendor-account.js';
import { mailDelegate } from '../lib/mailbox-account.js';
import { googleWorkspaceService } from './google-workspace.service.js';
import { fillTemplateVariables } from '../lib/template-variables.js';
import { DEFAULT_RELEASE_GROUP_NAME, releaseGroupName, releaseGroupNameForStorage, releasedGroupDescription } from '../lib/released-address-group-name.js';
import { GROUP_SETTING_FIELDS, RELEASED_ADDRESS_GROUP_SETTINGS, releasedAddressGroupSettings } from '../config/group-scenarios.js';

/** Retry delays for the settings write on a just-created group: about a minute in all. */
const RELEASED_GROUP_SETTINGS_RETRY_MS = [5000, 10000, 15000, 30000];
/** Retry delays for reading the settings back once the write went through. */
const RELEASED_GROUP_SETTINGS_READ_RETRY_MS = [2000, 4000, 8000];
import { gatewayForOrganization } from './group-scenarios/google-groups.gateway.js';
import { applyGroupSettings, type SettingOutcome } from './group-scenarios/group-scenario.service.js';
import { microsoftGraphService } from './microsoft-graph.service.js';
import { DATA_TRANSFER_APPLICATION_IDS } from '../config/google-application-ids.js';
import { googleScopesForPaths } from '../config/google-scopes.js';
import { endSessions } from '../lib/session-gate.js';
import { deletePerson, setPlatformState, updatePerson, upsertPlatformAccount } from '../lib/person-store.js';
import { suspendAccount } from '../lib/accounts.js';
import { cancelUnusedSetupLinks } from '../lib/setup-link.js';

/** Google's "already there" answers: HTTP 409, or the message says so. */
function isAlreadyExists(error: any): boolean {
  const code = error?.code ?? error?.response?.status;
  const msg = String(error?.message || error?.response?.data?.error?.message || '');
  return code === 409 || /already exists/i.test(msg);
}
import {
  OffboardingTemplate,
  OffboardingConfig,
  OffboardingConfigInput,
  OffboardingPolicy,
  DEFAULT_OFFBOARDING_POLICY,
  CreateOffboardingTemplateDTO,
  UpdateOffboardingTemplateDTO,
  TriggeredBy,
  UserLifecycleLog,
} from '../types/user-lifecycle.js';
import { trimTrailing } from '../utils/strings.js';
import { OFFBOARDING_POLICY_NAMES, retiredStoredName } from '../lib/lifecycle-names.js';
import { notCarriedOut, OffboardingSettingError, settingsProblem, unknownValues } from '../lib/offboarding-not-carried-out.js';
import {
  asksForTransfer, deletesNow, finishDeletion, followTransfer, HOLD_OR_DELETE, HOLD_STEP, holdsAndDeletes, mayStillMove, stepsThatKeepData, TRANSFER_LIST_MS,
} from '../lib/offboarding-keeps-data.js';
import { ACTION_CANCELLED, beginRun, MADE_ACTIVE, RESTORED } from '../lib/unfinished-offboardings.js';
import { recordTransfer, transfersNotOver, type StartedTransfer, type TransferActor } from '../lib/started-transfers.js';
import { checkTarget } from '../lib/account-guard.js';
import { withinTime } from '../lib/time-limit.js';
import { accountMarkedDeleted, awayFromMicrosoft, microsoftStanding, recordMicrosoftDeleted } from '../lib/restore-microsoft.js';
import { isRefusal } from '../lib/vendor-refusal.js';
import { readAllPages } from '../lib/list-paging.js';

/** A step that did part of what was asked: failed, and not worth running everything again for. */
export class PartlyDoneError extends Error {
  /** `details`: for the step's log row. */
  constructor(message: string, readonly details?: Record<string, unknown>) {
    super(message);
  }
}

/** A transfer Google has. `transfer_confirmed`: Google says that every part of it is complete. */
export interface TransferOutcome {
  transferred: true;
  transfer_id: string | null;
  application_ids: string[];
  transfer_status: string;
  transfer_confirmed: boolean;
  application_statuses: Array<{ application_id: string; status: string }>;
}

const LATE = 'Google did not answer in time';
const TRANSFER_SCOPE = 'https://www.googleapis.com/auth/admin.datatransfer';
const TRANSFERS_NOT_SEEN = 'Helios could not look at transfers of files that were started outside Helios: '
  + 'the permission "Hand over Drive and Calendar" is not granted.';

/** On the row of a step that must not be done a second time, though it failed. */
const NOT_AGAIN = { repeat: false };

/** What earlier tries of one scheduled run did, by step. Its row says with which settings and on which accounts. */
interface EarlierTries {
  steps: Map<string, UserLifecycleLog>;
  /** The Google account one of them suspended, whatever its settings were. */
  suspended?: string;
}

/** The run is over before its end: what was decided about the person since says so. */
class StoppedError extends Error {}

interface OffboardingResult {
  success: boolean;
  errors: string[];
  stepsCompleted: string[];
  stepsFailed: string[];
  stepsSkipped: string[];
  /**
   * A step that was asked for was not done, because there is no account or no
   * connection to do it with. The run is then not a success, though no step
   * failed; `errors` says which steps and why.
   */
  notDone?: boolean;
  /** Not a success, and doing it again would not change that: a scheduled run is not retried. */
  final?: boolean;
  /** Said when the account was deleted without a look at its transfers at Google (`unfinishedTransfer`). */
  transfersNotSeen?: string;
}

/**
 * The Google Workspace side of one run: the account every Google step acts on,
 * or why there is none. `stop`: nothing at all may be done; `failed`: the
 * Google steps are not done and the run is not a clean one.
 */
interface GoogleSide {
  account: GoogleAccount | null;
  /** Every address the account answers to. */
  addresses?: string[];
  /** Why there is no account. */
  reason?: string;
  failed?: boolean;
  stop?: 'resolve_account' | 'admin_protection_guard';
}

const NO_GOOGLE_ACCOUNT =
  'No Google Workspace account is linked to this person in Helios, so nothing was done in Google. Run a sync and try again if they have one.';
const NO_MICROSOFT_ACCOUNT =
  'No Microsoft 365 account is linked to this person in Helios, so nothing was done in Microsoft. Run a sync and try again if they have one.';
const NO_MICROSOFT_CONNECTION =
  'This person has a linked Microsoft 365 account, but Helios has no working connection to Microsoft 365, so nothing was done in Microsoft.';
const DONE_EARLIER = 'Done by an earlier try of this scheduled offboarding, so it was not repeated.';
const DELETED_EARLIER = 'The Google Workspace account was deleted by an earlier try of this scheduled offboarding.';
const KEPT_IN_HELIOS =
  'The person was not deleted in Helios: Helios deletes a person together with their Google Workspace account, or with their Microsoft 365 account when that is the only one. Delete them in Helios once you know no account is left.';
/** The Licences permission is optional: a snapshot without it is complete for this install, and says what it lacks. */
const NO_LICENCES_PERMISSION =
  'Licences were not recorded, because Helios does not have the Licences permission in Google. A restore from this snapshot would not put them back.';
/**
 * What a snapshot should have had and Google did not give, of the parts a
 * restore puts back. The mail settings and the signature are kept for reading only.
 */
function missingFromSnapshot(partial: string[], licenses: LicensesUnread | undefined): { what: string; plural: boolean }[] {
  const missing: { what: string; plural: boolean }[] = [];
  if (partial.includes('groups')) missing.push({ what: 'the group memberships (Google could not give them)', plural: true });
  if (licenses?.products.length) {
    const names = GOOGLE_LICENSE_PRODUCTS.filter((p) => licenses.products.includes(p.productId)).map((p) => p.name);
    missing.push({ what: `the licences of ${names.join(', ')} (Google did not list them)`, plural: true });
  } else if (licenses && licenses.refusal !== 'permission') {
    const why = {
      api_disabled: 'the Enterprise License Manager API is turned off in your Google Cloud project',
      rate_limited: 'Google is limiting requests at the moment',
      refused: 'Google refused it for the connected administrator account',
      failed: 'Google could not give it',
    }[licenses.refusal ?? 'failed'];
    missing.push({ what: `the licence list (${why})`, plural: false });
  }
  return missing;
}
/** The reason on the suspend and delete steps of a person whose only account is a Microsoft 365 one. */
const MICROSOFT_ONLY = 'User has no Google Workspace account (Microsoft 365 only); handled by m365_offboard';

interface ServiceAccountCredentials {
  type: string;
  project_id: string;
  private_key_id: string;
  private_key: string;
  client_email: string;
  client_id: string;
}

class UserOffboardingService {
  // ==========================================
  // TEMPLATE CRUD OPERATIONS
  // ==========================================

  /**
   * Get all offboarding templates for an organization
   */
  async getTemplates(
    organizationId: string,
    options: { isActive?: boolean } = {}
  ): Promise<OffboardingTemplate[]> {
    let query = `
      SELECT * FROM offboarding_templates
      WHERE organization_id = $1
    `;
    const values: (string | boolean)[] = [organizationId];
    let paramIndex = 2;

    if (options.isActive !== undefined) {
      query += ` AND is_active = $${paramIndex}`;
      values.push(options.isActive);
      paramIndex++;
    }

    query += ` ORDER BY is_default DESC, name ASC`;

    const result = await db.query(query, values);
    return result.rows.map((row: any) => this.mapRowToTemplate(row));
  }

  /**
   * Get a single offboarding template by ID
   */
  async getTemplate(id: string): Promise<OffboardingTemplate | null> {
    const result = await db.query(
      'SELECT * FROM offboarding_templates WHERE id = $1',
      [id]
    );

    if (result.rows.length === 0) return null;
    return this.mapRowToTemplate(result.rows[0]);
  }

  /**
   * Get the default offboarding template for an organization
   */
  async getDefaultTemplate(organizationId: string): Promise<OffboardingTemplate | null> {
    const result = await db.query(
      'SELECT * FROM offboarding_templates WHERE organization_id = $1 AND is_default = true AND is_active = true',
      [organizationId]
    );

    if (result.rows.length === 0) return null;
    return this.mapRowToTemplate(result.rows[0]);
  }

  /**
   * Create a new offboarding template
   */
  async createTemplate(
    organizationId: string,
    dto: CreateOffboardingTemplateDTO,
    createdBy?: string
  ): Promise<OffboardingTemplate> {
    this.assertTemplateSettings(dto);

    const query = `
      INSERT INTO offboarding_templates (
        organization_id,
        name,
        description,
        drive_action,
        drive_transfer_to_user_id,
        drive_archive_shared_drive_id,
        drive_delete_after_days,
        email_action,
        email_forward_to_user_id,
        email_forward_duration_days,
        email_auto_reply_message,
        email_auto_reply_subject,
        email_auto_reply_enabled,
        email_delegate_enabled,
        calendar_decline_future_meetings,
        calendar_transfer_meeting_ownership,
        calendar_transfer_to_manager,
        calendar_transfer_to_user_id,
        remove_from_all_groups,
        remove_from_shared_drives,
        revoke_oauth_tokens,
        revoke_app_passwords,
        sign_out_all_devices,
        reset_password,
        remove_signature,
        set_offboarding_signature,
        offboarding_signature_text,
        wipe_mobile_devices,
        wipe_requires_confirmation,
        account_action,
        delete_account,
        delete_after_days,
        license_action,
        notify_manager,
        notify_it_admin,
        notify_hr,
        notification_email_addresses,
        notification_message,
        is_active,
        is_default,
        created_by,
        email_release_address,
        email_release_prefix,
        email_release_group_enabled,
        email_release_group_name
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40, $41, $42, $43, $44, $45)
      RETURNING *
    `;

    const values = [
      organizationId,
      dto.name,
      dto.description || null,
      dto.drive_action || 'transfer_manager',
      dto.drive_transfer_to_person_id || null,
      dto.drive_archive_shared_drive_id || null,
      dto.drive_delete_after_days ?? 90,
      dto.email_action || 'forward_manager',
      dto.email_forward_to_person_id || null,
      dto.email_forward_duration_days ?? null,
      dto.email_auto_reply_message || null,
      dto.email_auto_reply_subject || null,
      dto.email_auto_reply_enabled ?? false,
      dto.email_delegate_enabled ?? true,
      dto.calendar_decline_future_meetings ?? true,
      dto.calendar_transfer_meeting_ownership ?? true,
      dto.calendar_transfer_to_manager ?? true,
      dto.calendar_transfer_to_person_id || null,
      dto.remove_from_all_groups ?? true,
      dto.remove_from_shared_drives ?? false,
      dto.revoke_oauth_tokens ?? true,
      dto.revoke_app_passwords ?? false,
      dto.sign_out_all_devices ?? true,
      dto.reset_password ?? true,
      dto.remove_signature ?? true,
      dto.set_offboarding_signature ?? false,
      dto.offboarding_signature_text || null,
      dto.wipe_mobile_devices ?? false,
      dto.wipe_requires_confirmation ?? false,
      dto.account_action || 'suspend_immediately',
      dto.delete_account ?? false,
      dto.delete_after_days ?? 90,
      dto.license_action || 'remove_on_suspension',
      dto.notify_manager ?? false,
      dto.notify_it_admin ?? false,
      dto.notify_hr ?? false,
      dto.notification_email_addresses || [],
      dto.notification_message || null,
      dto.is_active ?? true,
      dto.is_default ?? false,
      createdBy || null,
      dto.email_release_address ?? false,
      trimTrailing((dto.email_release_prefix || 'deprovisioned').trim(), '.'),
      dto.email_release_group_enabled ?? true,
      releaseGroupNameForStorage(dto.email_release_group_name),
    ];

    const result = await db.query(query, values);
    if (dto.timeline !== undefined) {
      const withTimeline = await db.query(
        'UPDATE offboarding_templates SET timeline = $1 WHERE id = $2 RETURNING *',
        [timelineForStorage(dto.timeline), result.rows[0].id]
      );
      return this.mapRowToTemplate(withTimeline.rows[0]);
    }
    return this.mapRowToTemplate(result.rows[0]);
  }

  /**
   * Update an offboarding template
   */
  async updateTemplate(
    id: string,
    dto: UpdateOffboardingTemplateDTO
  ): Promise<OffboardingTemplate | null> {
    const template = await this.getTemplate(id);
    if (!template) return null;
    this.assertTemplateSettings(dto, template);

    const updates: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    const fieldMappings: Partial<Record<keyof UpdateOffboardingTemplateDTO, string>> = {
      name: 'name',
      description: 'description',
      drive_action: 'drive_action',
      drive_transfer_to_person_id: 'drive_transfer_to_user_id',
      drive_archive_shared_drive_id: 'drive_archive_shared_drive_id',
      drive_delete_after_days: 'drive_delete_after_days',
      email_action: 'email_action',
      email_forward_to_person_id: 'email_forward_to_user_id',
      email_forward_duration_days: 'email_forward_duration_days',
      email_auto_reply_message: 'email_auto_reply_message',
      email_auto_reply_subject: 'email_auto_reply_subject',
      email_auto_reply_enabled: 'email_auto_reply_enabled',
      email_delegate_enabled: 'email_delegate_enabled',
      email_release_address: 'email_release_address',
      email_release_prefix: 'email_release_prefix',
      email_release_group_enabled: 'email_release_group_enabled',
      email_release_group_name: 'email_release_group_name',
      calendar_decline_future_meetings: 'calendar_decline_future_meetings',
      calendar_transfer_meeting_ownership: 'calendar_transfer_meeting_ownership',
      calendar_transfer_to_manager: 'calendar_transfer_to_manager',
      calendar_transfer_to_person_id: 'calendar_transfer_to_user_id',
      remove_from_all_groups: 'remove_from_all_groups',
      remove_from_shared_drives: 'remove_from_shared_drives',
      revoke_oauth_tokens: 'revoke_oauth_tokens',
      revoke_app_passwords: 'revoke_app_passwords',
      sign_out_all_devices: 'sign_out_all_devices',
      reset_password: 'reset_password',
      remove_signature: 'remove_signature',
      set_offboarding_signature: 'set_offboarding_signature',
      offboarding_signature_text: 'offboarding_signature_text',
      wipe_mobile_devices: 'wipe_mobile_devices',
      wipe_requires_confirmation: 'wipe_requires_confirmation',
      account_action: 'account_action',
      delete_account: 'delete_account',
      delete_after_days: 'delete_after_days',
      license_action: 'license_action',
      notify_manager: 'notify_manager',
      notify_it_admin: 'notify_it_admin',
      notify_hr: 'notify_hr',
      notification_message: 'notification_message',
      is_active: 'is_active',
      is_default: 'is_default',
    };

    // An empty group name means the default; refuse one too long to store.
    if (dto.email_release_group_name !== undefined) {
      dto = { ...dto, email_release_group_name: releaseGroupNameForStorage(dto.email_release_group_name) };
    }

    for (const [dtoKey, dbColumn] of Object.entries(fieldMappings)) {
      if (dto[dtoKey as keyof UpdateOffboardingTemplateDTO] !== undefined) {
        updates.push(`${dbColumn} = $${paramIndex}`);
        // The editor sends an empty choice of person as ''.
        const value = dto[dtoKey as keyof UpdateOffboardingTemplateDTO];
        values.push(dtoKey.endsWith('_to_person_id') && value === '' ? null : value);
        paramIndex++;
      }
    }

    // Handle array field separately
    if (dto.notification_email_addresses !== undefined) {
      updates.push(`notification_email_addresses = $${paramIndex}`);
      values.push(dto.notification_email_addresses);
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
      UPDATE offboarding_templates
      SET ${updates.join(', ')}
      WHERE id = $${paramIndex}
      RETURNING *
    `;

    const result = await db.query(query, values);
    return this.mapRowToTemplate(result.rows[0]);
  }

  /** Throws when a template write turns on a setting Helios does not carry out. */
  private assertTemplateSettings(dto: UpdateOffboardingTemplateDTO, stored?: OffboardingTemplate): void {
    if (holdsAndDeletes(dto)) throw new OffboardingSettingError('invalid_request', HOLD_OR_DELETE);
    // A template has no "delete at once": that is asked for per run.
    const problem = settingsProblem({ ...stored, ...dto, delete_immediately: undefined }, stored);
    if (problem) throw problem;
  }

  /**
   * Delete an offboarding template; TemplateInUseError when something still needs it.
   */
  async deleteTemplate(id: string): Promise<boolean> {
    await assertTemplateNotWaitedFor(id);
    const result = await db.query(
      'DELETE FROM offboarding_templates WHERE id = $1',
      [id]
    );
    return result.rowCount !== null && result.rowCount > 0;
  }

  // ==========================================
  // OFFBOARDING EXECUTION
  // ==========================================

  /**
   * Execute offboarding for a user
   */
  async executeOffboarding(
    organizationId: string,
    config: OffboardingConfig,
    options: {
      actionId?: string;
      triggeredBy?: string;
      triggeredByUserId?: string;
      /** Who scheduled it: the target rule is asked as them. A run nobody scheduled acts for `triggeredByUserId`. */
      actsFor?: string;
      /**
       * Org OFFBOARDING POLICY defaults. When provided, they fill any config
       * field the caller left unset (two-tier: per-offboard override wins over
       * policy default). The merge is a pure, DB-free operation, so it never
       * disturbs the step-by-step audit sequence.
       */
      policy?: OffboardingPolicy;
      /** When the scheduled action last recurred: what it did before that is another run's. */
      recurredAt?: Date | null;
      /** Which try of the scheduled action this is, counted from 0. */
      attempt?: number;
    } = {}
  ): Promise<OffboardingResult> {
    // Apply org-policy defaults before anything else touches the config, so every
    // downstream step (and the audit log) sees the effective, policy-merged value.
    if (options.policy) {
      config = this.mergePolicyDefaults(config, options.policy);
    }

    const result: OffboardingResult = {
      success: true,
      errors: [],
      stepsCompleted: [],
      stepsFailed: [],
      stepsSkipped: [],
    };

    const logOptions = {
      actionId: options.actionId,
      // A directory-only account has no Helios record; its "id" is then the
      // email, which the log's uuid column cannot hold.
      userId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(config.person_id ?? '') ? config.person_id : undefined,
      userEmail: config.person_email,
      triggeredBy: options.triggeredBy as any || 'system',
      triggeredByUserId: options.triggeredByUserId,
      retryAttempt: options.attempt,
      isRetry: !!options.attempt,
      // On every row of a scheduled run, for a later try: `earlierTries`.
      runDetails: undefined as Record<string, unknown> | undefined,
    };

    let stepOrder = 0;
    const live = beginRun(logOptions.userId ?? config.person_id ?? config.person_email, options.actionId);
    const actor = options.actsFor ?? options.triggeredByUserId;
    /** Their Microsoft 365 account, when this offboarding deleted it or found it deleted. */
    let microsoftGone: MicrosoftAccountId | null = null;

    try {
      // Step 1: Validate configuration
      const validateStart = Date.now();
      const validationErrors = this.validateConfig(config);
      if (validationErrors.length > 0) {
        result.errors.push(...validationErrors);
        result.success = false;
        await lifecycleLogService.logFailure(
          organizationId,
          'offboard',
          'validate_config',
          validationErrors.join('; '),
          { ...logOptions, stepOrder: 1, durationMs: Date.now() - validateStart }
        );
        return result;
      }

      // No-orphans policy (enforced here as well as in the wizard): the
      // departing user's direct reports must have been reassigned before any
      // step runs, otherwise the org chart is left pointing at a suspended account.
      const localUser = await orgPolicyService.resolveLocalUser(organizationId, config.person_id);
      const orphans = localUser?.id ? await orgPolicyService.checkNoOrphans(organizationId, localUser.id) : null;

      // The one account every Google step below acts on, resolved once from the
      // person's link and read from Google by its id. A run that will not start
      // (orphans) asks Google nothing.
      let googleSide: GoogleSide = { account: null, reason: NO_GOOGLE_ACCOUNT };
      let microsoftId = await microsoftAccountIdOf(organizationId, config.person_id);
      /** Helios has their account there as deleted, and Microsoft did not say whether it is. */
      let microsoftUnseen = false;
      const run = { settings: this.settingsKey(config), recurred_at: options.recurredAt?.toISOString() };
      const earlier: EarlierTries = options.actionId
        ? await this.earlierTries(organizationId, options.actionId, run) : { steps: new Map() };
      if (!orphans || orphans.ok) {
        googleSide = earlier.steps.has('delete_account')
          ? { account: null, reason: DELETED_EARLIER }
          : await this.resolveGoogleSide(organizationId, config.person_id, deletesNow(config));
        // Linked to another account since: nothing is done on that one yet.
        for (const [step, row] of earlier.steps) {
          const [linked, actedOn] = step === 'm365_offboard'
            ? [microsoftId, row.details?.microsoft_account_id] : [googleSide.account?.id, row.details?.google_account_id];
          if (linked && linked !== actedOn) earlier.steps.delete(step);
        }
        if (googleSide.stop) {
          result.success = false;
          result.errors.push(googleSide.reason);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            googleSide.stop,
            googleSide.reason,
            { ...logOptions, stepOrder: 0, durationMs: 0 }
          );
          return result;
        }
        // Helios has their Microsoft 365 account as deleted: Microsoft is asked
        // once more. There after all, or not seen, it is for m365_offboard.
        if (!microsoftId && !earlier.steps.has('m365_offboard')) {
          const marked = await accountMarkedDeleted(organizationId, { id: config.person_id, hasGoogle: !!googleSide.account });
          microsoftId = marked?.id ?? null;
          microsoftUnseen = marked?.state === 'unknown';
        }
      }

      if (options.actionId) {
        logOptions.runDetails = { ...run, google_account_id: googleSide.account?.id, microsoft_account_id: microsoftId ?? undefined };
      }
      stepOrder++;
      await lifecycleLogService.logSuccess(
        organizationId,
        'offboard',
        'validate_config',
        { ...logOptions, stepOrder, durationMs: Date.now() - validateStart }
      );
      result.stepsCompleted.push('validate_config');

      if (orphans && !orphans.ok) {
        const msg = orgPolicyService.describeOrphans('offboard', orphans.reports);
        result.errors.push(msg);
        result.success = false;
        await lifecycleLogService.logFailure(organizationId, 'offboard', 'validate_config', msg, {
          ...logOptions, stepOrder, durationMs: 0,
        });
        result.stepsCompleted = result.stepsCompleted.filter((s) => s !== 'validate_config');
        result.stepsFailed.push('validate_config');
        return result;
      }

      // Someone made active again, restored or removed since this offboarding
      // began is not suspended or deleted by it. Active all along is no reason
      // to stop, and neither is having been made active before it began.
      const before = await this.standing(organizationId, logOptions.userId, options.actionId);
      let away = !!earlier.suspended && earlier.suspended === before.google_id || before.status === 'suspended' || before.status === 'deleted';
      // Nor is someone who may not be offboarded any more, or whose account is
      // another one now: linked or made an owner while a transfer was waited for.
      const linkedAt = { google: googleSide.account?.id ?? before.google_id, microsoft: (microsoftUnseen ? null : microsoftId) ?? before.microsoft_id };
      const stopIfOver = async () => {
        const other = (is?: string, was?: string) => (is ?? '').trim().toLowerCase() !== (was ?? '').toLowerCase();
        // Deleted at Microsoft: a sync may have taken that link away.
        const microsoftDone = result.stepsCompleted.includes('m365_offboard') || earlier.steps.has('m365_offboard');
        const target = actor && logOptions.userId ? await checkTarget(actor, logOptions.userId, { removesAccess: true }) : null;
        const now = await this.standing(organizationId, logOptions.userId, options.actionId);
        const active = now.status === 'active' || now.status === 'invited';
        // No wait from here to the caller's next line: `live.stopped` is as it is now.
        const why = now.action === 'cancelled' ? ACTION_CANCELLED
          // Taken for dead (scheduled-action.service `recoverInterrupted`) and started again.
          : Number(now.attempt) > (options.attempt ?? 0) ? 'Another try of this scheduled offboarding has begun.'
          : live.stopped ? live.stopped
          : now.status === 'deleted' && before.status !== 'deleted' ? 'The person was removed from Helios while this offboarding was running.'
          : now.status && now.status !== 'deleted' && (earlier.steps.has('delete_account') || earlier.steps.has('delete_helios_account')) ? RESTORED
          // Google's own state, as the last sync recorded it, counts too.
          : away && active || earlier.steps.get('suspend_account')?.status === 'success' && now.google === 'active' ? MADE_ACTIVE
          : now.status && (other(now.google_id, linkedAt.google) || !microsoftDone && other(now.microsoft_id, linkedAt.microsoft))
            ? 'The person was linked to another account, or unlinked, while this offboarding was running.'
          : target?.ok === false ? `This person may not be offboarded any more: ${target.error}`
          : null;
        if (why) throw new StoppedError(`${why} The offboarding stopped here; what it had already done stays as it is.`);
      };
      await stopIfOver();

      let google = googleSide.account;
      const microsoftOnly = !google && !!microsoftId;
      if (deletesNow(config) && earlier.steps.get('m365_offboard')?.status === 'success') microsoftGone = microsoftId;

      // Steps that failed with part of their work done. Running everything again
      // for them would repeat the rest: the password, the sign-out, and a
      // snapshot of an account already changed.
      const partlyDone = new Set<string>();
      const failedStep = (step: string, error: unknown) => {
        result.stepsFailed.push(step);
        if (error instanceof PartlyDoneError) partlyDone.add(step);
      };

      // A step the settings ask for, with nothing to do it on: its own log row
      // says why, and the reply names it, since `stepsSkipped` also holds the
      // steps nobody asked for.
      const googleReason = googleSide.reason ?? '';
      const googleNotDone: string[] = [];
      /** Why a step was not done, or not confirmed, by step: for `keptBack`. */
      const why = new Map<string, string>();
      /** The steps that keep data and are confirmed. */
      const kept = new Set<string>();
      const skipWithReason = async (step: string, reason: string) => {
        stepOrder++;
        why.set(step, reason);
        await lifecycleLogService.logSkipped(organizationId, 'offboard', step, reason, { ...logOptions, stepOrder });
        result.stepsSkipped.push(step);
      };
      // A setting Helios stores but does not carry out: skipped with the reason,
      // which is also a line of the reply. True when one of `fields` is such.
      const recordedAsNotCarriedOut = async (...fields: string[]): Promise<boolean> => {
        const setting = notCarriedOut(config, ...fields);
        if (!setting) return false;
        await skipWithNote(setting.step, setting.label, setting.reason);
        return true;
      };
      const skipWithNote = async (step: string, label: string, reason: string) => {
        await skipWithReason(step, reason);
        result.errors.push(`${label}: ${reason}`);
      };
      const googleStepNotDone = async (step: string) => {
        await skipWithReason(step, googleReason);
        googleNotDone.push(step);
        result.notDone = true;
      };
      // A step an earlier try of this scheduled run did: reported, not repeated.
      // One that must not be repeated though it failed fails again, with the same words.
      const doneEarlier = async (step: string): Promise<boolean> => {
        const row = earlier.steps.get(step);
        if (!row) return false;
        if (row.status === 'success') {
          await skipWithReason(step, DONE_EARLIER);
          return true;
        }
        const message = row.error_message || DONE_EARLIER;
        stepOrder++;
        await lifecycleLogService.logFailure(organizationId, 'offboard', step, message, {
          ...logOptions, stepOrder, stepDescription: DONE_EARLIER, details: row.details,
        });
        result.errors.push(message);
        why.set(step, message);
        result.stepsFailed.push(step);
        partlyDone.add(step);
        return true;
      };
      // Suspend and delete: for a Microsoft 365 only person, m365_offboard does them.
      const accountStepWithoutGoogle = (step: string) =>
        (microsoftOnly && !googleSide.failed ? skipWithReason(step, MICROSOFT_ONLY) : googleStepNotDone(step));
      if (googleSide.failed) {
        await lifecycleLogService.logFailure(organizationId, 'offboard', 'resolve_account', googleReason, {
          ...logOptions, stepOrder, durationMs: 0,
        });
        result.stepsFailed.push('resolve_account');
        // Whatever was asked for: there is nothing to do it on until someone
        // looks at the link or the connection.
        result.notDone = true;
      }

      // Step 1b: Snapshot the Google account BEFORE anything changes, so a
      // Restore after Google's 20-day undelete window can re-create it.
      // A failed snapshot is recorded but does not block the offboarding.
      // On the rows `beforeDeparture` reads: the snapshot this run started from.
      let snapshotId = earlier.steps.get('snapshot_account')?.details?.snapshot_id;
      if (await doneEarlier('snapshot_account')) {
        // A second one would read an account already changed.
      } else if (google) {
        stepOrder++;
        const snapStart = Date.now();
        try {
          const snap = await userSnapshotService.capture(organizationId, {
            userId: localUser?.id || null,
            googleWorkspaceId: google.id,
            primaryEmail: google.primaryEmail,
            reason: 'offboard',
            takenBy: options.triggeredByUserId || null,
          });
          snapshotId = snap.snapshot?.id;
          const missing = snap.success ? missingFromSnapshot(snap.snapshot?.snapshot?.partial ?? [], snap.licensesUnread) : [];
          const note = snap.licensesUnread?.refusal === 'permission' ? NO_LICENCES_PERMISSION : undefined;
          if (missing.length > 0) {
            // Stored, but a restore from it would leave these out. Taking it
            // again after the run would read an account already changed.
            const them = missing.length > 1 || missing[0].plural ? 'them' : 'it';
            const message = `The snapshot was taken without ${missing.map((m) => m.what).join(' and ')}. A restore from it would not put ${them} back.`;
            result.errors.push(`Snapshot not complete: ${message}`);
            await lifecycleLogService.logFailure(organizationId, 'offboard', 'snapshot_account', message, {
              ...logOptions, stepOrder, durationMs: Date.now() - snapStart,
              details: { snapshot_id: snap.snapshot?.id, partial: snap.snapshot?.snapshot?.partial || [], ...NOT_AGAIN },
            });
            result.stepsFailed.push('snapshot_account');
            partlyDone.add('snapshot_account');
          } else if (snap.success) {
            await lifecycleLogService.logSuccess(organizationId, 'offboard', 'snapshot_account', {
              ...logOptions, stepOrder, durationMs: Date.now() - snapStart, stepDescription: note,
              details: { snapshot_id: snap.snapshot?.id, partial: snap.snapshot?.snapshot?.partial || [] },
            });
            result.stepsCompleted.push('snapshot_account');
          } else {
            result.errors.push(`Snapshot not taken: ${snap.error}`);
            await lifecycleLogService.logFailure(organizationId, 'offboard', 'snapshot_account', snap.error || 'unknown', {
              ...logOptions, stepOrder, durationMs: Date.now() - snapStart,
            });
            result.stepsFailed.push('snapshot_account');
          }
          if (note) result.errors.push(`Snapshot: ${note}`);
        } catch (error: any) {
          result.errors.push(`Snapshot not taken: ${error.message}`);
          await lifecycleLogService.logFailure(organizationId, 'offboard', 'snapshot_account', error, {
            ...logOptions, stepOrder, durationMs: Date.now() - snapStart,
          });
          result.stepsFailed.push('snapshot_account');
        }
      } else {
        // Taken for every run, not asked for by a setting: only its row says why there is none.
        await skipWithReason('snapshot_account', googleReason);
      }

      // Step 2: Transfer Drive files
      //
      // Calendar data moves in the same transfer when it goes to the same
      // person; `calendarReason` is why it does not.
      const transfersDrive = config.drive_action === 'transfer_manager' || config.drive_action === 'transfer_user';
      const calendarReason = await this.calendarNotTransferredReason(organizationId, config);
      let transfer: Record<string, unknown> | undefined;
      if (await recordedAsNotCarriedOut('drive_action')) {
        // Archive and timed deletion: recorded above.
      } else if (await doneEarlier('transfer_drive_files')) {
        transfer = earlier.steps.get('transfer_drive_files')!.details;
      } else if (transfersDrive && !google) {
        await googleStepNotDone('transfer_drive_files');
      } else if (transfersDrive) {
        stepOrder++;
        const driveStart = Date.now();
        try {
          transfer = await this.handleDriveTransfer(organizationId, config, google, !calendarReason, { actorType: 'account', actorId: actor });
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'transfer_drive_files',
            {
              ...logOptions,
              stepOrder,
              durationMs: Date.now() - driveStart,
              details: transfer,
            }
          );
          result.stepsCompleted.push('transfer_drive_files');
        } catch (error: any) {
          result.errors.push(`Failed to transfer Drive files: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'transfer_drive_files',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - driveStart, details: error.details }
          );
          why.set('transfer_drive_files', error.message);
          failedStep('transfer_drive_files', error);
        }
      } else {
        result.stepsSkipped.push('transfer_drive_files');
      }
      if (transfer?.transfer_confirmed === true) {
        kept.add('transfer_drive_files');
        if (!calendarReason) kept.add('transfer_calendar_events');
      } else if (transfer?.transferred) {
        why.set('transfer_drive_files', transfer.transfer_id
          ? `Google has not reported the transfer (${transfer.transfer_id}) as finished yet. ${followTransfer(transfer.transfer_id)}.`
          : `Google gave no number for the transfer, so Helios cannot tell whether it finished. ${followTransfer()}.`);
      }
      if (!calendarReason && !kept.has('transfer_calendar_events')) why.set('transfer_calendar_events', 'the calendar goes with the Drive files');

      // Waiting for the transfer can take minutes.
      if (transfer) await stopIfOver();

      // Step 3: Setup email forwarding
      const forwardingWanted = config.email_action === 'forward_manager' || config.email_action === 'forward_user';
      if (await doneEarlier('setup_email_forwarding')) {
        // Reported, not repeated.
      } else if (forwardingWanted && !google) {
        await googleStepNotDone('setup_email_forwarding');
      } else if (forwardingWanted) {
        stepOrder++;
        const emailStart = Date.now();
        try {
          const forwardingDetails = await this.setupEmailForwarding(organizationId, config, google.primaryEmail);
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'setup_email_forwarding',
            {
              ...logOptions,
              stepOrder,
              durationMs: Date.now() - emailStart,
              details: forwardingDetails,
            }
          );
          result.stepsCompleted.push('setup_email_forwarding');
        } catch (error: any) {
          result.errors.push(`Failed to setup email forwarding: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'setup_email_forwarding',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - emailStart }
          );
          result.stepsFailed.push('setup_email_forwarding');
        }
      } else {
        // An address with no forwarding asked for (a raw config) does nothing by
        // itself, unless the released address's group sends the mail there.
        const releaseUsesIt = config.email_release_address && (config.email_release_group_enabled ?? true);
        if (config.email_forward_address && !releaseUsesIt) await skipWithNote('setup_email_forwarding', 'Forwarding', 'email_forward_address is only used when email_action forwards the mail, so nothing is forwarded.');
        else result.stepsSkipped.push('setup_email_forwarding');
        await recordedAsNotCarriedOut('email_action');
      }
      if (forwardingWanted) {
        await recordedAsNotCarriedOut('email_forward_duration_days');
      }

      // Step 3b: Delegate the departing user's mailbox to the forward target
      //
      // When mail is being forwarded to a manager/successor, that same person
      // is also granted Gmail *delegate* access so they can read and reply to
      // the departing user's historical mail (forwarding only covers NEW mail).
      // Independent of forwarding: its own try/catch so a delegation failure
      // never rolls back the forwarding that already succeeded, and vice-versa.
      const delegateWanted = forwardingWanted && (config.email_delegate_enabled ?? true);
      if (await doneEarlier('setup_mailbox_delegation')) {
        // Reported, not repeated.
      } else if (delegateWanted && !google) {
        await googleStepNotDone('setup_mailbox_delegation');
      } else if (delegateWanted) {
        stepOrder++;
        const delegateStart = Date.now();
        let delegateEmail: string | null = null;
        try {
          delegateEmail = await this.resolveDelegateTarget(config);
          if (!delegateEmail) {
            throw new Error('No delegate address available (delegate, forward, manager, or forward user email missing)');
          }
          // Someone in Helios with a linked account, at that account's address now.
          const delegate = await mailDelegate(organizationId, delegateEmail, google.id);
          if (delegate.ok === false) throw new Error(delegate.message);
          const delegationDetails = await this.setupMailboxDelegation(
            organizationId,
            google.primaryEmail,
            delegate.address
          );
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'setup_mailbox_delegation',
            {
              ...logOptions,
              stepOrder,
              durationMs: Date.now() - delegateStart,
              details: delegationDetails,
            }
          );
          result.stepsCompleted.push('setup_mailbox_delegation');
        } catch (error: any) {
          const why = delegateEmail ? `${delegateEmail} was not given access: ${error.message}` : error.message;
          result.errors.push(`Failed to delegate mailbox: ${why}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'setup_mailbox_delegation',
            why,
            { ...logOptions, stepOrder, durationMs: Date.now() - delegateStart }
          );
          result.stepsFailed.push('setup_mailbox_delegation');
        }
      } else if (config.delegate_email) {
        await skipWithNote('setup_mailbox_delegation', 'Mailbox delegation', 'delegate_email is only used when the mail is forwarded and email_delegate_enabled is not off, so nobody was given access.');
      } else {
        result.stepsSkipped.push('setup_mailbox_delegation');
      }

      // Step 3b: Clear the Gmail signature. The template flag existed and was
      // mapped to 'remove_signature' but no step ever ran (2026-09-08: the
      // departed mailbox kept its signature).
      if (await doneEarlier('remove_signature')) {
        // Reported, not repeated.
      } else if (config.remove_signature && !google) {
        await googleStepNotDone('remove_signature');
      } else if (config.remove_signature) {
        stepOrder++;
        const sigStart = Date.now();
        try {
          const sig = await googleWorkspaceService.setUserSignature(organizationId, google.primaryEmail, '');
          if (!sig.success) throw new Error(sig.error || 'setUserSignature failed');
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'remove_signature',
            { ...logOptions, stepOrder, durationMs: Date.now() - sigStart, stepDescription: 'Cleared the Gmail signature' }
          );
          result.stepsCompleted.push('remove_signature');
        } catch (error: any) {
          result.errors.push(`Failed to remove signature: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'remove_signature',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - sigStart }
          );
          result.stepsFailed.push('remove_signature');
        }
      } else {
        result.stepsSkipped.push('remove_signature');
      }
      await recordedAsNotCarriedOut('set_offboarding_signature');

      // Step 4: Set auto-reply
      const autoReplyWanted = config.email_action === 'auto_reply' || config.email_auto_reply_enabled;
      if (autoReplyWanted && !config.email_auto_reply_message) {
        await skipWithNote('set_auto_reply', 'Auto-reply', 'It has no message, so no auto-reply was turned on. Write one in the template or the offboarding policy.');
      } else if (await doneEarlier('set_auto_reply')) {
        // Reported, not repeated.
      } else if (autoReplyWanted && !google) {
        await googleStepNotDone('set_auto_reply');
      } else if (autoReplyWanted) {
        stepOrder++;
        const autoReplyStart = Date.now();
        try {
          await this.setAutoReply(organizationId, config, google.primaryEmail);
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'set_auto_reply',
            { ...logOptions, stepOrder, durationMs: Date.now() - autoReplyStart }
          );
          result.stepsCompleted.push('set_auto_reply');
        } catch (error: any) {
          result.errors.push(`Failed to set auto-reply: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'set_auto_reply',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - autoReplyStart }
          );
          result.stepsFailed.push('set_auto_reply');
        }
      } else {
        result.stepsSkipped.push('set_auto_reply');
      }

      // Step 4b: Cancel/decline the departing user's future calendar events.
      // Organizer events are deleted; attendee events are declined. This is the
      // one genuinely-missing offboarding primitive. Activated by the explicit
      // `cancel_future_events` flag OR the pre-existing (previously inert)
      // `calendar_decline_future_meetings` template flag.
      if (await doneEarlier('cancel_future_events')) {
        // Reported, not repeated.
      } else if ((config.cancel_future_events || config.calendar_decline_future_meetings) && !google) {
        await googleStepNotDone('cancel_future_events');
      } else if (config.cancel_future_events || config.calendar_decline_future_meetings) {
        stepOrder++;
        const calStart = Date.now();
        try {
          const cancelResult = await googleWorkspaceService.cancelFutureEvents(
            organizationId,
            google.primaryEmail,
            {
              // With a transfer target, organized meetings belong to the new
              // owner: only the user's own invitations are declined.
              skipOrganized: !!(config.calendar_transfer_meeting_ownership || config.calendar_transfer_to_person_id),
            }
          );
          if (!cancelResult.success) {
            const message = cancelResult.error || 'Failed to cancel future calendar events';
            throw cancelResult.failed ? new PartlyDoneError(message) : new Error(message);
          }
          if (cancelResult.partial) {
            throw new PartlyDoneError(
              `Cancelled ${cancelResult.cancelledCount ?? 0} and declined ${cancelResult.declinedCount ?? 0} events, then ran out of time with at least ${cancelResult.remaining ?? 0} left`
            );
          }
          if (cancelResult.noCalendar) {
            // A new account has no calendar for its first minutes. Nothing to
            // cancel is a skip with its reason, not a failed step.
            await lifecycleLogService.logSkipped(
              organizationId,
              'offboard',
              'cancel_future_events',
              `${google.primaryEmail} has no Google Calendar yet, so there were no events to cancel.`,
              { ...logOptions, stepOrder }
            );
            result.stepsSkipped.push('cancel_future_events');
          } else {
            await lifecycleLogService.logSuccess(
              organizationId,
              'offboard',
              'cancel_future_events',
              {
                ...logOptions,
                stepOrder,
                durationMs: Date.now() - calStart,
                details: {
                  cancelled_count: cancelResult.cancelledCount ?? 0,
                  declined_count: cancelResult.declinedCount ?? 0,
                },
              }
            );
            result.stepsCompleted.push('cancel_future_events');
          }
        } catch (error: any) {
          result.errors.push(`Failed to cancel future calendar events: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'cancel_future_events',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - calStart }
          );
          failedStep('cancel_future_events', error);
        }
      } else {
        result.stepsSkipped.push('cancel_future_events');
      }

      // Step 4c: Meetings the settings hand to someone, when no transfer did.
      if (calendarReason) {
        await skipWithNote('transfer_calendar_events', 'Calendar', calendarReason);
      }

      // Step 5: Remove from groups
      if (await doneEarlier('remove_from_groups')) {
        // Reported, not repeated.
      } else if (config.remove_from_all_groups && !google) {
        await googleStepNotDone('remove_from_groups');
      } else if (config.remove_from_all_groups) {
        stepOrder++;
        const groupsStart = Date.now();
        try {
          await this.removeFromAllGroups(organizationId, google.id);
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'remove_from_groups',
            { ...logOptions, stepOrder, durationMs: Date.now() - groupsStart }
          );
          result.stepsCompleted.push('remove_from_groups');
        } catch (error: any) {
          result.errors.push(`Failed to remove from groups: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'remove_from_groups',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - groupsStart }
          );
          result.stepsFailed.push('remove_from_groups');
        }
      } else {
        result.stepsSkipped.push('remove_from_groups');
      }

      // Step 5a: Remove from Shared Drives.
      await recordedAsNotCarriedOut('remove_from_shared_drives');

      // Step 5b: Add the departing user to a designated "offboarded" group (in
      // ADDITION to remove_from_all_groups). Common pattern for applying a
      // restricted group policy / retaining the mailbox under group control.
      if (await doneEarlier('add_to_offboarded_group')) {
        // Reported, not repeated.
      } else if (config.offboarded_group_email && !google) {
        await googleStepNotDone('add_to_offboarded_group');
      } else if (config.offboarded_group_email) {
        stepOrder++;
        const addGroupStart = Date.now();
        try {
          const addResult = await googleWorkspaceService.addUserToGroup(
            organizationId,
            // Google asks for the address when a member is added.
            google.primaryEmail,
            config.offboarded_group_email
          );
          if (!addResult.success) {
            throw new Error(addResult.error || 'Failed to add user to offboarded group');
          }
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'add_to_offboarded_group',
            {
              ...logOptions,
              stepOrder,
              durationMs: Date.now() - addGroupStart,
              details: { group: config.offboarded_group_email, snapshot_id: snapshotId },
            }
          );
          result.stepsCompleted.push('add_to_offboarded_group');
        } catch (error: any) {
          result.errors.push(`Failed to add user to offboarded group: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'add_to_offboarded_group',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - addGroupStart }
          );
          result.stepsFailed.push('add_to_offboarded_group');
        }
      } else {
        result.stepsSkipped.push('add_to_offboarded_group');
      }

      // Step 6: Revoke OAuth tokens
      if (await doneEarlier('revoke_oauth_tokens')) {
        // Reported, not repeated.
      } else if (config.revoke_oauth_tokens && !google) {
        await googleStepNotDone('revoke_oauth_tokens');
      } else if (config.revoke_oauth_tokens) {
        stepOrder++;
        const revokeStart = Date.now();
        try {
          await this.revokeOAuthTokens(organizationId, google.id);
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'revoke_oauth_tokens',
            { ...logOptions, stepOrder, durationMs: Date.now() - revokeStart }
          );
          result.stepsCompleted.push('revoke_oauth_tokens');
        } catch (error: any) {
          result.errors.push(`Failed to revoke OAuth tokens: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'revoke_oauth_tokens',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - revokeStart }
          );
          failedStep('revoke_oauth_tokens', error);
        }
      } else {
        result.stepsSkipped.push('revoke_oauth_tokens');
      }
      await recordedAsNotCarriedOut('revoke_app_passwords');

      // Step 7: Sign out all devices
      if (await doneEarlier('sign_out_devices')) {
        // Reported, not repeated.
      } else if (config.sign_out_all_devices && !google) {
        await googleStepNotDone('sign_out_devices');
      } else if (config.sign_out_all_devices) {
        stepOrder++;
        const signOutStart = Date.now();
        try {
          await this.signOutAllDevices(organizationId, google.id);
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'sign_out_devices',
            { ...logOptions, stepOrder, durationMs: Date.now() - signOutStart }
          );
          result.stepsCompleted.push('sign_out_devices');
        } catch (error: any) {
          result.errors.push(`Failed to sign out devices: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'sign_out_devices',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - signOutStart }
          );
          result.stepsFailed.push('sign_out_devices');
        }
      } else {
        result.stepsSkipped.push('sign_out_devices');
      }
      await recordedAsNotCarriedOut('wipe_mobile_devices');

      // Step 8: Reset password
      if (await doneEarlier('reset_password')) {
        // Reported, not repeated.
      } else if (config.reset_password && !google) {
        await googleStepNotDone('reset_password');
      } else if (config.reset_password) {
        stepOrder++;
        const resetStart = Date.now();
        try {
          // Delegation needs a mailbox that is not waiting for a password change.
          await this.resetPassword(organizationId, google.id, !config.email_delegate_enabled);
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'reset_password',
            { ...logOptions, stepOrder, durationMs: Date.now() - resetStart }
          );
          result.stepsCompleted.push('reset_password');
        } catch (error: any) {
          result.errors.push(`Failed to reset password: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'reset_password',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - resetStart }
          );
          result.stepsFailed.push('reset_password');
        }
      } else {
        result.stepsSkipped.push('reset_password');
      }

      // Step 8b: Move the departing user into an offboarding org unit (e.g.
      // "/Offboarded") so OU-scoped policies apply. Runs BEFORE suspension so the
      // OU move still succeeds on an active account.
      if (await doneEarlier('move_to_org_unit')) {
        // Reported, not repeated.
      } else if (config.org_unit_path && !google) {
        await googleStepNotDone('move_to_org_unit');
      } else if (config.org_unit_path) {
        stepOrder++;
        const ouStart = Date.now();
        try {
          const ouResult = await googleWorkspaceService.setOrgUnit(
            organizationId,
            google.id,
            config.org_unit_path
          );
          if (!ouResult.success) {
            throw new Error(ouResult.error || 'Failed to move user to org unit');
          }
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'move_to_org_unit',
            {
              ...logOptions,
              stepOrder,
              durationMs: Date.now() - ouStart,
              details: { org_unit_path: config.org_unit_path },
            }
          );
          result.stepsCompleted.push('move_to_org_unit');
        } catch (error: any) {
          result.errors.push(`Failed to move user to org unit: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'move_to_org_unit',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - ouStart }
          );
          result.stepsFailed.push('move_to_org_unit');
        }
      } else {
        result.stepsSkipped.push('move_to_org_unit');
      }

      // Step 8b: Release the address (rename, drop alias, group on the old
      // address). Runs after every mailbox setting and before the suspend, so
      // the old address keeps delivering even once the account is gone.
      // The group on the old address is confirmed only when nothing was left undone.
      const releaseKept = (details?: Record<string, unknown>) => {
        if (details?.left_undone) why.set('release_address', 'the earlier release of the address left something undone, see its record');
        else kept.add('release_address');
      };
      if (await doneEarlier('release_address')) {
        releaseKept(earlier.steps.get('release_address')!.details);
      } else if (config.email_release_address && !google) {
        await googleStepNotDone('release_address');
      } else if (config.email_release_address) {
        stepOrder++;
        const relStart = Date.now();
        try {
          const rel = await this.releaseAddress(organizationId, config, google, { ...logOptions, stepOrder });
          // Whatever happened after the rename, the account now has the new
          // address; every later step must use it.
          if (rel.new_email) {
            config.person_email = rel.new_email;
            google = renamedGoogleAccount(google, rel.new_email);
          }
          // A group setting Google did not take, or a group this run did not
          // make, does not fail the step (mail still arrives), but the admin
          // is told which and why.
          const notDone = [
            ...(rel.note ? [rel.note] : []),
            ...UserOffboardingService.groupSettingsProblems(rel.group_email, rel.group_settings),
          ];
          result.errors.push(...notDone);
          // The step's record: the row written at the rename (status
          // pending) takes the final outcome, so the timeline shows one row.
          const { recordId, ...details } = rel;
          const settle = async (status: 'success' | 'warning' | 'failed', message?: string) => {
            const durationMs = Date.now() - relStart;
            if (recordId) {
              await lifecycleLogService.updateLog(organizationId, recordId, {
                status, errorMessage: message ?? null, details: { ...logOptions.runDetails, ...details }, durationMs, stepOrder,
              });
            } else if (status === 'warning') {
              await lifecycleLogService.logWarning(organizationId, 'offboard', 'release_address', message!, { ...logOptions, stepOrder, durationMs, details });
            } else if (status === 'success') {
              await lifecycleLogService.logSuccess(organizationId, 'offboard', 'release_address', { ...logOptions, stepOrder, durationMs, details });
            } else {
              await lifecycleLogService.logFailure(organizationId, 'offboard', 'release_address', message || 'unknown', { ...logOptions, stepOrder, durationMs, details });
            }
          };
          if (rel.success && notDone.length) {
            // Done, with something left undone: the timeline shows it as a
            // warning with the sentences, a scheduled run keeps them on the
            // action (scheduled-action.service recordOutcome).
            await settle('warning', notDone.join('\n'));
            result.stepsCompleted.push('release_address');
            why.set('release_address', notDone.join(' '));
          } else if (rel.success) {
            await settle('success');
            result.stepsCompleted.push('release_address');
            releaseKept(details);
          } else {
            result.errors.push(`Release address failed: ${rel.error}`);
            await settle('failed', rel.error || 'unknown');
            why.set('release_address', rel.error || 'unknown');
            result.stepsFailed.push('release_address');
          }
        } catch (error: any) {
          result.errors.push(`Release address failed: ${error.message}`);
          await lifecycleLogService.logFailure(organizationId, 'offboard', 'release_address', error, {
            ...logOptions, stepOrder, durationMs: Date.now() - relStart,
          });
          why.set('release_address', error.message);
          result.stepsFailed.push('release_address');
        }
      } else {
        result.stepsSkipped.push('release_address');
      }

      // Step 8c: Vault hold (opt-in). It keeps the person's mail and files for as
      // long as the account exists, so a run with one deletes nothing. Editions
      // without Vault are skipped with a reason rather than failing the offboard.
      if (await doneEarlier('preserve_vault')) {
        // Reported, not repeated.
      } else if (config.preserve_with_vault && !google) {
        await googleStepNotDone('preserve_vault');
      } else if (config.preserve_with_vault) {
        stepOrder++;
        const preserveStart = Date.now();
        try {
          const vaultRes = await googleWorkspaceService.preserveUserWithVault(
            organizationId,
            google.primaryEmail,
            { matterName: config.vault_matter_name }
          );
          if (vaultRes.success) {
            await lifecycleLogService.logSuccess(
              organizationId,
              'offboard',
              'preserve_vault',
              {
                ...logOptions,
                stepOrder,
                durationMs: Date.now() - preserveStart,
                details: { matter_id: vaultRes.matterId, hold_ids: vaultRes.holdIds },
              }
            );
            result.stepsCompleted.push('preserve_vault');
            why.set(HOLD_STEP, 'the account is on a Vault hold, which keeps its data only while the account exists.');
          } else if (vaultRes.skipped) {
            // Not an error — the org isn't on a Vault-eligible edition.
            const reason = `Nothing was preserved. ${vaultRes.reason || 'This Google Workspace edition has no Vault.'}`;
            await lifecycleLogService.logSkipped(organizationId, 'offboard', 'preserve_vault', reason, { ...logOptions, stepOrder });
            result.errors.push(`Vault: ${reason}`);
            why.set(HOLD_STEP, reason);
            result.stepsSkipped.push('preserve_vault');
          } else {
            throw new Error(vaultRes.error || 'Vault preservation failed');
          }
        } catch (error: any) {
          result.errors.push(`Failed to preserve with Vault: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'preserve_vault',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - preserveStart }
          );
          why.set(HOLD_STEP, error.message);
          result.stepsFailed.push('preserve_vault');
        }
      } else {
        result.stepsSkipped.push('preserve_vault');
      }

      // Everything this run keeps is behind it now: may it delete the account?
      // Only when each step that keeps data is confirmed. A hold never counts as
      // that: see lib/offboarding-keeps-data.ts.
      const deletes = deletesNow(config);
      const unconfirmed = deletes && (google || microsoftId)
        ? stepsThatKeepData(config).filter((step) => !kept.has(step)) : [];
      // A transfer this run did not ask for keeps data too: an earlier offboarding's, or one asked for by hand.
      if (deletes && google && unconfirmed.length === 0) {
        const { moving, notSeen } = await this.unfinishedTransfer(
          organizationId, google.id, asksForTransfer(config), [config.person_email, ...(googleSide.addresses ?? [])]);
        if (moving) {
          unconfirmed.push('transfer_drive_files');
          why.set('transfer_drive_files', moving);
        }
        result.transfersNotSeen = notSeen;
      }
      const keptBack = unconfirmed.length > 0;
      const unconfirmedSteps = () => unconfirmed.map((step) => `${step} (${(why.get(step) ?? 'not done').replace(/\.$/, '')})`).join('; ');
      const notDeleted = (provider: string) => new PartlyDoneError(
        `The ${provider} account was not deleted, because what was to be kept first is not confirmed: ${unconfirmedSteps()}. `
        + `Once it is safe, ${finishDeletion(config.person_email, !!microsoftId)}.`,
        { deleted: false, unconfirmed_steps: unconfirmed },
      );
      // The run was to end with nobody able to sign in. Suspending does that and
      // can be undone, so it takes the place of a deletion that is kept back.
      const suspends = config.account_action === 'suspend_immediately' || keptBack;
      const suspendNote = config.account_action !== 'suspend_immediately' && keptBack
        ? { stepDescription: 'Suspended because the account was not deleted.' } : {};

      // Read again here and before the deletion: the steps above can take minutes.
      if (suspends || deletes) await stopIfOver();

      // Step 9: Suspend account (if immediate)
      if (await doneEarlier('suspend_account')) {
        // Reported, not repeated.
      } else if (suspends && !google) {
        await accountStepWithoutGoogle('suspend_account');
        // The Helios account does not depend on the Google one.
        if (!(await doneEarlier('suspend_helios_account'))) {
          stepOrder++;
          const heliosStart = Date.now();
          try {
            await this.suspendHeliosAccount(config.person_id, options.triggeredByUserId || null);
            await lifecycleLogService.logSuccess(organizationId, 'offboard', 'suspend_helios_account', {
              ...logOptions, stepOrder, durationMs: Date.now() - heliosStart, ...suspendNote,
            });
            result.stepsCompleted.push('suspend_helios_account');
          } catch (error: any) {
            result.errors.push(`Failed to suspend the Helios account: ${error.message}`);
            await lifecycleLogService.logFailure(organizationId, 'offboard', 'suspend_helios_account', error, {
              ...logOptions, stepOrder, durationMs: Date.now() - heliosStart,
            });
            result.stepsFailed.push('suspend_helios_account');
          }
        }
      } else if (suspends) {
        stepOrder++;
        const suspendStart = Date.now();
        try {
          await this.suspendUser(organizationId, google.id);
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'suspend_account',
            { ...logOptions, stepOrder, durationMs: Date.now() - suspendStart, ...suspendNote, details: { snapshot_id: snapshotId } }
          );
          result.stepsCompleted.push('suspend_account');

          // Update Helios user status
          await this.updateHeliosUserStatus(config.person_id, 'suspended', options.triggeredByUserId || null);
          away = true;
        } catch (error: any) {
          result.errors.push(`Failed to suspend account: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'suspend_account',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - suspendStart }
          );
          result.stepsFailed.push('suspend_account');
        }
      } else if (!(await recordedAsNotCarriedOut('account_action'))) {
        result.stepsSkipped.push('suspend_account');
      }

      // Step 9a1: Microsoft 365 offboard — disable / remove-license / delete,
      // parallel to the Google suspend/delete above. This is the FIRST consumer
      // of config.licenseAction. Skips cleanly when the user has no M365 link or
      // M365 isn't configured; its own try/catch so an M365 failure never rolls
      // back completed Google steps.
      if (microsoftId && (suspends || deletes)) await stopIfOver();
      if (!(await doneEarlier('m365_offboard'))) {
        stepOrder++;
        const msStart = Date.now();
        let signInOff = false;
        try {
          // Kept back: the licences stay too, for Microsoft deletes a mailbox some time after its licence goes.
          const removesLicense = !deletes && (config.license_action === 'remove_immediately' ||
              (config.license_action === 'remove_on_suspension' && config.account_action === 'suspend_immediately'));
          const microsoftWanted = deletes || removesLicense || suspends;
          const skipMicrosoft = async (reason: string) => {
            await lifecycleLogService.logSkipped(organizationId, 'offboard', 'm365_offboard', reason, { ...logOptions, stepOrder });
            result.stepsSkipped.push('m365_offboard');
          };
          const initialized = microsoftId ? await microsoftGraphService.initialize(organizationId) : false;
          if (!microsoftId && !google) {
            // Neither platform has an account for them: the log says so for both.
            await skipMicrosoft(NO_MICROSOFT_ACCOUNT);
          } else if (!microsoftId) {
            result.stepsSkipped.push('m365_offboard');
          } else if (!initialized) {
            await skipMicrosoft(NO_MICROSOFT_CONNECTION);
            if (microsoftWanted) {
              result.errors.push(`${NO_MICROSOFT_CONNECTION} Not done: m365_offboard.`);
              result.notDone = true;
            }
          } else if (!microsoftWanted) {
            await skipMicrosoft('Nothing was asked for on the Microsoft 365 account.');
          } else {
            const standing = await microsoftStanding(microsoftId);
            if (standing.state === 'unknown') throw new Error(standing.why);
            // Deleted before this run, or in an earlier one whose answer was lost: what was asked for is done.
            const already = standing.state === 'present' ? null : awayFromMicrosoft(standing);
            if (already && !deletes) {
              microsoftGone = microsoftId;
              throw new PartlyDoneError(`${already}. Nothing was done there. To bring it back, restore it from the Connections tab of the person.`);
            }
            if (already && keptBack) {
              const { details } = notDeleted('Microsoft 365');
              throw new PartlyDoneError(`${already}. What was to be kept first is not confirmed: ${unconfirmedSteps()}.`, { ...details, deleted: true });
            }
            // Each sub-op is independent: a redundant license-removal failure
            // (e.g. a group-inherited SKU Graph refuses to strip) must NOT block
            // the requested account delete, which is the operation of record.
            const subErrors: string[] = [];
            if (suspends && !already) {
              try { await microsoftGraphService.disableUser(microsoftId); signInOff = true; }
              catch (e: any) { subErrors.push(`disable: ${e.message}`); }
            }
            // Skip license removal entirely when deleting — Graph strips direct
            // assignments on user deletion, so removing first is pointless and can
            // fail on group-inherited licenses.
            if (removesLicense) {
              try {
                const lics = await microsoftGraphService.getUserLicenses(microsoftId);
                const skuIds = lics.map((l: any) => l.skuId).filter(Boolean);
                if (skuIds.length) await microsoftGraphService.removeLicense(microsoftId, skuIds);
              } catch (e: any) { subErrors.push(`removeLicense: ${e.message}`); }
            }
            if (deletes && !keptBack && !already) {
              // The calls above take a while too.
              await stopIfOver();
              live.deletionSent = true;
              // Deleted, it cannot be signed in to: whether that was turned off first no longer matters.
              try { await microsoftGraphService.deleteUser(microsoftId); subErrors.length = 0; }
              catch (e: any) {
                // Without an answer it may be deleted all the same.
                const now = isRefusal(e.statusCode) && e.statusCode !== 404 ? null : await microsoftStanding(microsoftId);
                if (now?.state === 'deleted' || now?.state === 'gone') subErrors.length = 0;
                else subErrors.push(now?.state === 'unknown' ? `delete: Microsoft 365 did not confirm whether the account was deleted (${e.message})` : `delete: ${e.message}`);
              }
              if (subErrors.length === 0) microsoftGone = microsoftId;
            }
            if (keptBack) {
              const { message, details } = notDeleted('Microsoft 365');
              if (!subErrors.length) throw new PartlyDoneError(message, details);
              subErrors.push(message);
            }
            if (subErrors.length) {
              throw new Error(subErrors.join('; '));
            }
            await lifecycleLogService.logSuccess(
              organizationId, 'offboard', 'm365_offboard',
              { ...logOptions, stepOrder, durationMs: Date.now() - msStart, ...(already && { stepDescription: `${already}.` }) }
            );
            if (already) result.errors.push(`${already}.`);
            result.stepsCompleted.push('m365_offboard');
          }
        } catch (error: any) {
          if (error instanceof StoppedError) {
            await lifecycleLogService.logFailure(organizationId, 'offboard', 'm365_offboard',
              `The Microsoft 365 account was not deleted.${signInOff ? ' Sign-in to it had been turned off already.' : ''}`,
              { ...logOptions, stepOrder, durationMs: Date.now() - msStart });
            throw error;
          }
          result.errors.push(`Failed M365 offboard: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId, 'offboard', 'm365_offboard', error,
            { ...logOptions, stepOrder, durationMs: Date.now() - msStart, details: error.details }
          );
          failedStep('m365_offboard', error);
        }
      }

      // Step 9b: Account deletion — OPT-IN and GUARDED: delete_account together
      // with delete_immediately deletes now, via googleWorkspaceService.deleteUser,
      // which itself re-runs the admin self-lockout guard. delete_account alone
      // asks for a deletion after delete_after_days, which nothing carries out.
      if (await recordedAsNotCarriedOut('delete_account')) {
        // Deletion after a number of days: recorded above.
      } else if (await doneEarlier('delete_account')) {
        // Reported, not repeated.
      } else if (deletes && !google) {
        await accountStepWithoutGoogle('delete_account');
        // Their only account was the Microsoft 365 one, and Microsoft has
        // deleted it, in this try or an earlier one: the person goes too.
        const microsoftDeleted = microsoftOnly && !googleSide.failed
          && (result.stepsCompleted.includes('m365_offboard') || earlier.steps.get('m365_offboard')?.status === 'success');
        if (await doneEarlier('delete_helios_account')) {
          // Reported, not repeated.
        } else if (microsoftDeleted) {
          await stopIfOver();
          stepOrder++;
          const personStart = Date.now();
          try {
            await this.updateHeliosUserStatus(config.person_id, 'deleted', options.triggeredByUserId || null);
            if ((await this.standing(organizationId, logOptions.userId)).status !== 'deleted') throw new Error('Helios kept the person');
            await lifecycleLogService.logSuccess(organizationId, 'offboard', 'delete_helios_account', { ...logOptions, stepOrder, durationMs: Date.now() - personStart });
            result.stepsCompleted.push('delete_helios_account');
          } catch (error: any) {
            result.errors.push(`The Microsoft 365 account was deleted, but the person was not deleted in Helios: ${error.message}`);
            await lifecycleLogService.logFailure(organizationId, 'offboard', 'delete_helios_account', error, { ...logOptions, stepOrder, durationMs: Date.now() - personStart });
            failedStep('delete_helios_account', error);
          }
        } else {
          await skipWithReason('delete_helios_account', KEPT_IN_HELIOS);
          result.errors.push(KEPT_IN_HELIOS);
          result.notDone = true;
        }
      } else if (config.delete_account) {
        await stopIfOver();
        stepOrder++;
        const deleteStart = Date.now();
        try {
          if (keptBack) throw notDeleted('Google Workspace');
          const deleteResult = await googleWorkspaceService.deleteUser(
            organizationId,
            google.id,
            // It reads the account once more first, which takes a while too.
            async () => { await stopIfOver(); live.deletionSent = true; }
          );
          if (!deleteResult.success) {
            throw new Error(deleteResult.error || 'Failed to delete account');
          }
          await this.updateHeliosUserStatus(config.person_id, 'deleted', options.triggeredByUserId || null);
          await lifecycleLogService.logSuccess(
            organizationId,
            'offboard',
            'delete_account',
            {
              ...logOptions,
              stepOrder,
              durationMs: Date.now() - deleteStart,
              ...(result.transfersNotSeen && { stepDescription: result.transfersNotSeen }),
              details: { deleted: true, deferred: false, transfers_checked: !result.transfersNotSeen },
            }
          );
          result.stepsCompleted.push('delete_account');
          if (result.transfersNotSeen) result.errors.push(result.transfersNotSeen);
        } catch (error: any) {
          if (error instanceof StoppedError) throw error;
          result.errors.push(`Failed to delete account: ${error.message}`);
          await lifecycleLogService.logFailure(
            organizationId,
            'offboard',
            'delete_account',
            error,
            { ...logOptions, stepOrder, durationMs: Date.now() - deleteStart, details: error.details }
          );
          failedStep('delete_account', error);
        }
      } else {
        result.stepsSkipped.push('delete_account');
      }

      // Stopped while a deletion was being sent, and not everything is done: no other try.
      if (live.stopped && result.stepsFailed.length > 0) await stopIfOver();

      // Step 10: Notifications
      await recordedAsNotCarriedOut('notify_manager', 'notify_it_admin', 'notify_hr', 'notification_email_addresses');

      // The reason first, then every step it kept from being done.
      if (googleNotDone.length || googleSide.failed) {
        result.errors.unshift(googleNotDone.length ? `${googleReason} Not done: ${googleNotDone.join(', ')}.` : googleReason);
      }

      // Step 11: Finalize
      stepOrder++;
      await lifecycleLogService.logSuccess(
        organizationId,
        'offboard',
        'finalize',
        {
          ...logOptions,
          stepOrder,
          details: {
            steps_completed: result.stepsCompleted.length,
            steps_failed: result.stepsFailed.length,
            steps_skipped: result.stepsSkipped.length,
          },
        }
      );
      result.stepsCompleted.push('finalize');

      result.success = result.stepsFailed.length === 0 && !result.notDone;
      result.final = partlyDone.size > 0 && result.stepsFailed.every((s) => partlyDone.has(s) || s === 'resolve_account');
      // The Google account is gone: another try could only do something at Microsoft.
      if (result.stepsCompleted.includes('delete_account') && !result.stepsFailed.includes('m365_offboard')) result.final = true;
      // Their only account and the person are gone.
      if (result.stepsCompleted.includes('delete_helios_account')) result.final = true;
      if (microsoftGone && !deletes) await this.noteMicrosoftDeleted(organizationId, config.person_id, microsoftGone);

    } catch (error: any) {
      if (error instanceof StoppedError) {
        logger.warn('Offboarding stopped', { organizationId, email: config.person_email, reason: error.message });
        await lifecycleLogService.logFailure(organizationId, 'offboard', 'stop_offboarding', error, { ...logOptions, stepOrder: stepOrder + 1 });
        result.success = false;
        result.final = true;
        result.stepsFailed.push('stop_offboarding');
        result.errors.push(error.message);
        if (microsoftGone) await this.noteMicrosoftDeleted(organizationId, config.person_id, microsoftGone);
        await activityTracker.trackLifecycleRun(organizationId, 'offboarded', { userId: logOptions.userId, email: config.person_email }, result, options.triggeredByUserId);
        return result;
      }
      logger.error('Offboarding failed', {
        organizationId,
        email: config.person_email,
        error: error.message,
      });
      result.success = false;
      result.errors.push(`Offboarding failed: ${error.message}`);
    } finally {
      live.end();
    }

    await activityTracker.trackLifecycleRun(organizationId, 'offboarded', { userId: logOptions.userId, email: config.person_email }, result, options.triggeredByUserId);
    return result;
  }

  /**
   * The address of a person in this organization, or null. Never throws: it
   * is only used to label the audit row of an offboarding request.
   */
  async emailOfUser(organizationId: string, userId: string): Promise<string | null> {
    try {
      const r = await db.query(
        'SELECT email FROM person_directory WHERE id = $1 AND organization_id = $2',
        [userId, organizationId]
      );
      return r.rows[0]?.email || null;
    } catch {
      return null;
    }
  }

  /**
   * Execute offboarding from a template
   */
  async executeFromTemplate(
    organizationId: string,
    templateId: string,
    userId: string,
    options: {
      actionId?: string;
      triggeredBy?: string;
      triggeredByUserId?: string;
      lastDay?: Date;
      configOverrides?: Partial<OffboardingConfig>;
      /** Pre-resolved org policy; resolved from the DB when omitted. */
      policy?: OffboardingPolicy;
      actsFor?: string;
      recurredAt?: Date | null;
      attempt?: number;
    } = {}
  ): Promise<OffboardingResult> {
    const template = await this.getTemplate(templateId);
    if (!template) {
      return {
        success: false,
        errors: ['Template not found'],
        stepsCompleted: [],
        stepsFailed: ['validate_config'],
        stepsSkipped: [],
        final: true,
      };
    }

    // Get user details
    const userResult = await db.query(
      `SELECT email, reports_to_id FROM person_directory WHERE id = $1 AND organization_id = $2`,
      [userId, organizationId]
    );

    if (userResult.rows.length === 0) {
      return {
        success: false,
        errors: ['User not found'],
        stepsCompleted: [],
        stepsFailed: ['validate_config'],
        stepsSkipped: [],
      };
    }

    const user = userResult.rows[0];

    // Get manager email if needed
    let managerEmail: string | undefined;
    if (user.reports_to_id) {
      const managerResult = await db.query(
        'SELECT email FROM person_directory WHERE id = $1',
        [user.reports_to_id]
      );
      managerEmail = managerResult.rows[0]?.email;
    }

    // Build config from template + user details
    const config: OffboardingConfig = {
      reports_to_id: user.reports_to_id,
      manager_email: managerEmail,
      last_day: options.lastDay,

      // Drive
      drive_action: template.drive_action,
      drive_transfer_to_person_id: template.drive_transfer_to_person_id || undefined,
      drive_archive_shared_drive_id: template.drive_archive_shared_drive_id || undefined,

      // Email
      email_action: template.email_action,
      email_forward_to_person_id: template.email_forward_to_person_id || undefined,
      email_forward_duration_days: template.email_forward_duration_days ?? undefined,
      email_auto_reply_message: template.email_auto_reply_message,
      email_auto_reply_subject: template.email_auto_reply_subject,
      email_auto_reply_enabled: template.email_auto_reply_enabled,
      email_delegate_enabled: template.email_delegate_enabled,
      email_release_address: template.email_release_address,
      email_release_prefix: template.email_release_prefix,
      email_release_group_enabled: template.email_release_group_enabled,
      email_release_group_name: template.email_release_group_name,

      // Calendar
      calendar_decline_future_meetings: template.calendar_decline_future_meetings,
      calendar_transfer_meeting_ownership: template.calendar_transfer_meeting_ownership,
      calendar_transfer_to_manager: template.calendar_transfer_to_manager,
      calendar_transfer_to_person_id: template.calendar_transfer_to_person_id || undefined,

      // Revocation
      remove_from_all_groups: template.remove_from_all_groups,
      remove_from_shared_drives: template.remove_from_shared_drives,
      revoke_oauth_tokens: template.revoke_oauth_tokens,
      revoke_app_passwords: template.revoke_app_passwords,
      sign_out_all_devices: template.sign_out_all_devices,
      reset_password: template.reset_password,

      // Signature
      remove_signature: template.remove_signature,
      set_offboarding_signature: template.set_offboarding_signature,
      offboarding_signature_text: template.offboarding_signature_text,

      // Mobile
      wipe_mobile_devices: template.wipe_mobile_devices,

      // Account
      account_action: template.account_action,
      delete_account: template.delete_account,
      delete_after_days: template.delete_after_days,

      // License
      license_action: template.license_action,

      // Notifications
      notify_manager: template.notify_manager,
      notify_it_admin: template.notify_it_admin,
      notify_hr: template.notify_hr,
      notification_email_addresses: template.notification_email_addresses,
      notification_message: template.notification_message || undefined,

      ...options.configOverrides,

      // Last, so no setting decides who is offboarded.
      person_id: userId,
      person_email: user.email,
    };

    // Two-tier knobs: resolve the org policy (unless the caller pre-resolved it)
    // and hand it to the orchestrator, which fills any field the template/config
    // left unset. Template/config values always win over policy defaults.
    return this.runWithPolicy(organizationId, config, options);
  }

  /** Resolve the org policy (unless pre-resolved) and run. A policy that cannot be used stops the run before its first step. */
  private async runWithPolicy(
    organizationId: string,
    config: OffboardingConfig,
    options: { actionId?: string; triggeredBy?: string; triggeredByUserId?: string; actsFor?: string; policy?: OffboardingPolicy; recurredAt?: Date | null; attempt?: number },
  ): Promise<OffboardingResult> {
    let policy = options.policy;
    if (!policy) {
      try {
        policy = await this.resolveOffboardingPolicy(organizationId);
      } catch (error: any) {
        return { success: false, final: true, errors: [error.message], stepsCompleted: [], stepsFailed: ['validate_config'], stepsSkipped: [] };
      }
    }
    return this.executeOffboarding(organizationId, config, {
      actionId: options.actionId,
      triggeredBy: options.triggeredBy,
      triggeredByUserId: options.triggeredByUserId,
      actsFor: options.actsFor,
      policy,
      recurredAt: options.recurredAt,
      attempt: options.attempt,
    });
  }

  /**
   * Execute offboarding from a RAW config assembled by a caller (the developer
   * console's `gw offboard` command, or a direct API client) rather than from a
   * stored template. This is the single audited + guarded entrypoint the console
   * uses instead of running its own ad-hoc Google sequence.
   *
   * Only `person_email` is required on the input:
   *   - `person_id` is resolved from the email against person_directory when the
   *     caller omits it (the console works with Google emails). The account the
   *     run acts on is the one linked to that person; with no Helios row there
   *     is none, and the Google and Microsoft steps are recorded as not done.
   *   - every other field is defaulted by `normalizeConfig`, then org-policy
   *     defaults are applied (per-offboard override wins).
   */
  async executeOffboardingFromConfig(
    organizationId: string,
    input: OffboardingConfigInput,
    options: {
      actionId?: string;
      triggeredBy?: string;
      triggeredByUserId?: string;
      /** Pre-resolved org policy; resolved from the DB when omitted. */
      policy?: OffboardingPolicy;
    } = {}
  ): Promise<OffboardingResult> {
    if (!input || !input.person_email) {
      return {
        success: false,
        errors: ['User email is required'],
        stepsCompleted: [],
        stepsFailed: ['validate_config'],
        stepsSkipped: [],
      };
    }

    // The Helios person behind the email. A caller that knows the person (the
    // route does) names them, since the address may be one of their aliases.
    let userId = input.person_id;
    if (!userId) {
      try {
        const r = await db.query(
          'SELECT id FROM person_directory WHERE email = $1 AND organization_id = $2',
          [input.person_email, organizationId]
        );
        userId = r.rows[0]?.id;
      } catch {
        // Fall through to the email placeholder below.
      }
    }

    const config = this.normalizeConfig({
      ...input,
      person_id: userId || input.person_email,
    });

    return this.runWithPolicy(organizationId, config, options);
  }

  /**
   * Resolve an organization's OFFBOARDING POLICY from
   * `organization_settings` (key `offboarding.policy`), merged over the built-in
   * defaults. An unreadable or absent policy yields the defaults so offboarding
   * is never blocked by a missing policy row. A policy stored with the names of
   * an earlier build throws: its settings would otherwise be left out unseen.
   */
  async resolveOffboardingPolicy(organizationId: string): Promise<OffboardingPolicy> {
    let stored: Partial<OffboardingPolicy> | null = null;
    try {
      // organization_settings is a key/value store (key, value text) — not a
      // JSON blob. The policy lives in the row key='offboarding.policy'.
      const result = await db.query(
        "SELECT value FROM organization_settings WHERE organization_id = $1 AND key = 'offboarding.policy'",
        [organizationId]
      );
      const raw = result?.rows?.[0]?.value;
      stored = raw ? JSON.parse(raw) : null;
    } catch (error: any) {
      logger.warn('Failed to load offboarding policy; using defaults', {
        organizationId,
        error: error?.message,
      });
    }
    if (!stored || typeof stored !== 'object') return { ...DEFAULT_OFFBOARDING_POLICY };
    const oldName = retiredStoredName(stored, OFFBOARDING_POLICY_NAMES);
    if (oldName) {
      throw new Error(`The stored offboarding policy uses ${oldName}, which is no longer read; use ${OFFBOARDING_POLICY_NAMES[oldName]}. Nothing was done. Save the policy again with the new names.`);
    }
    return { ...DEFAULT_OFFBOARDING_POLICY, ...stored };
  }

  /**
   * Fill any policy-governed config field the caller left unset with the org
   * policy default. Per-offboard values always win (nullish-coalescing, so an
   * explicit `false`/`0` overrides the policy). Pure — no DB, no mutation of the
   * input.
   */
  private mergePolicyDefaults(
    config: OffboardingConfig,
    policy: OffboardingPolicy
  ): OffboardingConfig {
    return {
      ...config,
      org_unit_path: config.org_unit_path ?? policy.target_org_unit_path,
      offboarded_group_email: config.offboarded_group_email ?? policy.offboarded_group_email,
      email_auto_reply_message: config.email_auto_reply_message ?? policy.auto_reply_template,
      email_auto_reply_subject: config.email_auto_reply_subject ?? policy.auto_reply_subject,
      delete_after_days: config.delete_after_days ?? policy.delete_after_days,
      cancel_future_events: config.cancel_future_events ?? policy.cancel_future_events,
    };
  }

  /**
   * Turn a loose `OffboardingConfigInput` into a fully-populated
   * `OffboardingConfig` with conservative, suspend-by-default values. Deletion
   * stays opt-in (`delete_account` defaults false); the account action defaults to
   * immediate suspension.
   */
  private normalizeConfig(
    input: OffboardingConfigInput & { person_id: string }
  ): OffboardingConfig {
    return {
      person_id: input.person_id,
      person_email: input.person_email,
      reports_to_id: input.reports_to_id,
      manager_email: input.manager_email,
      last_day: input.last_day,

      // Drive
      drive_action: input.drive_action ?? 'keep',
      drive_transfer_to_person_id: input.drive_transfer_to_person_id,
      drive_archive_shared_drive_id: input.drive_archive_shared_drive_id,

      // Email
      email_action: input.email_action ?? 'keep',
      email_forward_to_person_id: input.email_forward_to_person_id,
      email_forward_duration_days: input.email_forward_duration_days,
      email_auto_reply_message: input.email_auto_reply_message,
      email_auto_reply_subject: input.email_auto_reply_subject,
      email_auto_reply_enabled: input.email_auto_reply_enabled,
      email_delegate_enabled: input.email_delegate_enabled,
      email_release_address: input.email_release_address,
      email_release_prefix: input.email_release_prefix,
      email_release_group_enabled: input.email_release_group_enabled,
      email_release_group_name: input.email_release_group_name,
      email_forward_address: input.email_forward_address,
      delegate_email: input.delegate_email,

      // Calendar
      calendar_decline_future_meetings: input.calendar_decline_future_meetings ?? false,
      calendar_transfer_meeting_ownership: input.calendar_transfer_meeting_ownership ?? false,
      calendar_transfer_to_manager: input.calendar_transfer_to_manager,
      calendar_transfer_to_person_id: input.calendar_transfer_to_person_id,
      cancel_future_events: input.cancel_future_events,

      // Access revocation
      remove_from_all_groups: input.remove_from_all_groups ?? false,
      remove_from_shared_drives: input.remove_from_shared_drives ?? false,
      revoke_oauth_tokens: input.revoke_oauth_tokens ?? false,
      revoke_app_passwords: input.revoke_app_passwords ?? false,
      sign_out_all_devices: input.sign_out_all_devices ?? false,
      reset_password: input.reset_password ?? false,
      offboarded_group_email: input.offboarded_group_email,

      // Signature
      remove_signature: input.remove_signature ?? false,
      set_offboarding_signature: input.set_offboarding_signature ?? false,
      offboarding_signature_text: input.offboarding_signature_text,

      // Mobile
      wipe_mobile_devices: input.wipe_mobile_devices ?? false,

      // Org unit
      org_unit_path: input.org_unit_path,

      // Data preservation (Vault) — opt-in, Business Plus+ gated at runtime
      preserve_with_vault: input.preserve_with_vault ?? false,
      vault_matter_name: input.vault_matter_name,

      // Account — suspend by default, delete opt-in
      account_action: input.account_action ?? 'suspend_immediately',
      delete_account: input.delete_account ?? false,
      delete_after_days: input.delete_after_days,
      delete_immediately: input.delete_immediately,

      // License
      license_action: input.license_action ?? 'remove_on_suspension',

      // Notifications
      notify_manager: input.notify_manager ?? false,
      notify_it_admin: input.notify_it_admin ?? false,
      notify_hr: input.notify_hr ?? false,
      notification_email_addresses: input.notification_email_addresses ?? [],
      notification_message: input.notification_message,
    };
  }

  // ==========================================
  // HELPER METHODS
  // ==========================================

  private validateConfig(config: OffboardingConfig): string[] {
    const errors: string[] = [];

    if (!config.person_id) errors.push('User ID is required');
    if (!config.person_email) errors.push('User email is required');
    errors.push(...unknownValues(config));

    // "A specific person" with nobody chosen, or someone since removed, must
    // not send the files or the mail to someone else.
    if (config.drive_action === 'transfer_user' && !config.drive_transfer_to_person_id) {
      errors.push('The settings transfer the Drive files to a specific person, but nobody is chosen. Choose who in the template.');
    }
    if (config.email_action === 'forward_user' && !config.email_forward_to_person_id && !config.email_forward_address) {
      errors.push('The settings forward the mail to a specific person, but nobody is chosen. Choose who in the template.');
    }

    // Fail BEFORE any step runs when the template relies on a manager the
    // user does not have (2026-09-08: the run got 13 steps in, then the Drive
    // transfer failed for want of a target).
    const needsManager: string[] = [];
    if (config.drive_action === 'transfer_manager') needsManager.push('Drive transfer');
    if (config.email_action === 'forward_manager' && !config.email_forward_address) needsManager.push('mail forwarding');
    if (config.calendar_transfer_meeting_ownership && !config.calendar_transfer_to_person_id && config.calendar_transfer_to_manager !== false) needsManager.push('calendar transfer');
    if (needsManager.length > 0 && !config.manager_email) {
      errors.push(`${config.person_email} has no reporting manager, but the template sends ${needsManager.join(', ')} to the manager. Set a manager first or pick a template with a named target.`);
    }

    return errors;
  }

  /**
   * Why the calendar is not transferred although the settings ask for it, or
   * null. The calendar goes in the Drive transfer, so only to the person who
   * gets the Drive files. The two may be chosen in different ways (the manager,
   * or a person by id), so they are compared as people. "The manager" is
   * `manager_email`, the address the Drive files go to.
   */
  private async calendarNotTransferredReason(organizationId: string, config: OffboardingConfig): Promise<string | null> {
    if (!config.calendar_transfer_meeting_ownership) return null;
    const manager = 'manager';
    const drive = { transfer_manager: manager, transfer_user: config.drive_transfer_to_person_id }[config.drive_action as string];
    const calendar = config.calendar_transfer_to_person_id || (config.calendar_transfer_to_manager === false ? null : manager);
    const left = 'The meetings this person organizes were NOT handed over; they stay in the account.';
    if (!calendar) return `Nobody is chosen to take over the meetings. ${left}`;
    if (!drive) return `Helios transfers a calendar only together with the Drive files, and those were not to be transferred. ${left}`;
    if (drive === calendar) return null;
    const personOf = (chosen: string) => this.personIdOf(organizationId, chosen === manager ? config.manager_email : chosen).catch((): null => null);
    const [forFiles, forMeetings] = await Promise.all([personOf(drive), personOf(calendar)]);
    if (forFiles && forFiles === forMeetings) return null;
    const why = forFiles && forMeetings
      ? 'someone else was chosen for the meetings'
      : 'Helios could not tell whether the one chosen for the meetings is the same person';
    return `Helios transfers a calendar only to the person who gets the Drive files, and ${why}. ${left}`;
  }

  /** The person an id, a Helios address or a Google Workspace address names; null unless it is exactly one. */
  private async personIdOf(organizationId: string, idOrAddress: string | undefined): Promise<string | null> {
    if (!idOrAddress) return null;
    const { rows } = await db.query(
      `SELECT DISTINCT p.id FROM person_directory p
         LEFT JOIN platform_accounts pa ON pa.person_id = p.id AND pa.organization_id = p.organization_id AND pa.source = 'google_workspace'
        WHERE p.organization_id = $1 AND p.deleted_at IS NULL
          AND (p.id::text = lower($2) OR lower(p.email) = lower($2) OR lower(pa.email) = lower($2))`,
      [organizationId, idOrAddress]
    );
    return rows.length === 1 ? rows[0].id : null;
  }

  /**
   * Transfer a departing user's Drive (and, when calendar-ownership transfer is
   * requested, Calendar) data to a new owner via the Admin SDK Data Transfer
   * API (`POST admin/datatransfer/v1/transfers`).
   *
   * Only for the `transfer_manager` / `transfer_user` actions.
   *
   * Correctness notes:
   *  - The Data Transfer API keys owners by the user's IMMUTABLE numeric ID, not
   *    their email. The old owner is the run's linked account; the new owner is
   *    their linked account, or whoever has the address at Google.
   *  - Application IDs come from the shared single source of truth
   *    (config/google-application-ids.ts): Drive = 55656082996,
   *    Calendar = 435070579839. These were historically swapped in
   *    data-transfer.service.ts.
   */
  private async handleDriveTransfer(
    organizationId: string,
    config: OffboardingConfig,
    account: GoogleAccount,
    withCalendar: boolean,
    by: TransferActor
  ): Promise<Record<string, unknown>> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) throw new Error('Google Workspace not configured');

    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) throw new Error('Admin email not configured');

    const newOwnerEmail =
      config.drive_action === 'transfer_user'
        ? await this.getUserEmail(config.drive_transfer_to_person_id)
        : config.manager_email;

    if (!newOwnerEmail) {
      throw new Error('No Drive transfer target available (manager or transfer user email missing)');
    }

    const { directory, datatransfer } = this.createDataTransferClients(credentials, adminEmail);

    // Data Transfer needs the immutable numeric user IDs, not emails. Someone in
    // Helios with a linked account is that account, whatever its address is now;
    // for anyone else Google looks the address up.
    const recipient = config.drive_action === 'transfer_user'
      ? config.drive_transfer_to_person_id!
      : await this.personIdOf(organizationId, config.manager_email);
    const linked = recipient ? await googleAccountIdOf(organizationId, recipient) : null;
    const answer = linked ? await readGoogleAccount(directory, linked) : null;
    if (answer?.ok === false) {
      throw new Error(`The account of the person who gets the files could not be used, so no transfer was asked for: ${answer.message}`);
    }

    const newOwnerUserId = linked ?? (await directory.users.get({ userKey: newOwnerEmail })).data.id;
    if (!newOwnerUserId) {
      throw new Error('Could not resolve the new owner\'s Google user ID for Drive transfer');
    }
    const asked = await this.askForTransfer(organizationId, datatransfer, account, newOwnerUserId, { by, withCalendar: !!config.calendar_transfer_meeting_ownership && withCalendar });
    return { action: config.drive_action, new_owner_email: newOwnerEmail, ...asked };
  }

  /**
   * Transfer the Drive files of an account and wait for Google to confirm it,
   * until `waitUntil` at the latest. For a request that offboards someone without a run:
   * `transfer_confirmed` alone says that the account may be deleted.
   */
  async transferDrive(organizationId: string, from: GoogleAccount, to: GoogleAccountId, waitUntil: number, by: TransferActor): Promise<TransferOutcome> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) throw new Error('Google Workspace not configured');
    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) throw new Error('Admin email not configured');
    const { datatransfer } = this.createDataTransferClients(credentials, adminEmail);
    return this.askForTransfer(organizationId, datatransfer, from, to, { by, withCalendar: false, waitUntil });
  }

  /**
   * `moving`: why this account must not be deleted now, as its transfers at Google go;
   * null when none of them may still be moving files. One read, for every deletion of
   * an offboarding.
   *
   * Without the permission for transfers a deletion that asks for none (`asked`) goes
   * on when Helios's own records have none that is not over: `notSeen` says what was
   * not looked at. `addresses`: what the account is called now, for those records.
   * Google has TRANSFER_LIST_MS to answer, retries and the token included, and no
   * longer than `waitUntil`.
   */
  async unfinishedTransfer(
    organizationId: string, id: GoogleAccountId, asked: boolean, addresses: string[], waitUntil = Infinity,
  ): Promise<{ moving: string | null; notSeen?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!credentials || !adminEmail) throw new Error('Google Workspace not configured');
      const { datatransfer } = this.createDataTransferClients(credentials, adminEmail, [TRANSFER_SCOPE]);
      const { data } = await withinTime(
        datatransfer.transfers.list({ customerId: 'my_customer', oldOwnerUserId: id, maxResults: 500 }, { timeout: TRANSFER_LIST_MS }),
        Math.max(0, Math.min(TRANSFER_LIST_MS, waitUntil - Date.now())), LATE);
      if (!data || typeof data !== 'object' || data.nextPageToken) throw new Error('Google did not list all of them');
      const moving = (data.dataTransfers ?? []).filter((t) => (!t.oldOwnerUserId || t.oldOwnerUserId === id) && mayStillMove(t));
      return { moving: moving.length === 0 ? null
        : `Google has not reported ${moving.length === 1 ? 'a transfer' : `${moving.length} transfers`} of files from this account (${moving.map((t) => t.id).join(', ')}) as finished yet. ${followTransfer(moving[0]!.id)}.` };
    } catch (error: any) {
      // Google's answer to the token request when the scope is not in the delegation list.
      if (!asked && error?.response?.data?.error === 'unauthorized_client') {
        logger.warn('Account transfers not looked at: the permission is not granted', { organizationId });
        const finish = 'Grant that permission in Google and try again, or delete the person in Helios with "Delete in Google".';
        const denied = 'Helios cannot ask Google, because the permission "Hand over Drive and Calendar" is not granted';
        try {
          const open = await transfersNotOver(organizationId, id, addresses);
          if (open.length === 0) return { moving: null, notSeen: TRANSFERS_NOT_SEEN };
          const which = (t: StartedTransfer) => `${t.id ? `${t.id}, ` : ''}asked for on ${new Date(t.asked_at).toISOString().slice(0, 10)}`;
          return { moving: `Helios started ${open.length === 1 ? 'a transfer' : `${open.length} transfers`} of files from this account, or from one that had its address before, (${open.map(which).join('; ')}) `
            + `and has no record that ${open.length === 1 ? 'it has' : 'they have'} finished. ${denied}. ${finish}` };
        } catch (unread: any) {
          logger.error('Records of transfers could not be read', { organizationId, error: unread.message });
          return { moving: `Helios could not read its own records of transfers of files from this account. ${denied}. ${finish}` };
        }
      }
      return { moving: `Helios could not ask Google whether files of this account are still being transferred: ${String(error?.message).replace(/\.$/, '')}.${error?.message === LATE ? '' : ' That needs the permission "Hand over Drive and Calendar".'}` };
    }
  }

  /**
   * Asks Google for the transfer and follows it. Throws when Google did not
   * take it or it failed; `PartlyDoneError` when Google has it and Helios could
   * not read how it went.
   */
  private async askForTransfer(
    organizationId: string,
    datatransfer: ReturnType<UserOffboardingService['createDataTransferClients']>['datatransfer'],
    from: GoogleAccount,
    newOwnerUserId: string,
    options: { by: TransferActor; withCalendar: boolean; waitUntil?: number }
  ): Promise<TransferOutcome> {
    const oldOwnerUserId = from.id;
    if (newOwnerUserId === oldOwnerUserId) {
      throw new Error('The files were to go to the account of the person who is leaving. Choose someone else.');
    }

    const applicationDataTransfers: Array<{
      applicationId: string;
      applicationTransferParams: Array<{ key: string; value: string[] }>;
    }> = [
      {
        applicationId: DATA_TRANSFER_APPLICATION_IDS.drive,
        applicationTransferParams: [{ key: 'PRIVACY_LEVEL', value: ['PRIVATE', 'SHARED'] }],
      },
    ];

    // Fold Calendar into the same transfer when calendar-ownership transfer is
    // requested, so both Drive and Calendar data move to the same successor.
    if (options.withCalendar) {
      applicationDataTransfers.push({
        applicationId: DATA_TRANSFER_APPLICATION_IDS.calendar,
        applicationTransferParams: [],
      });
    }

    const applicationIds = applicationDataTransfers.map((a) => a.applicationId);
    const record = await recordTransfer(organizationId, from, newOwnerUserId as GoogleAccountId, applicationIds, options.by);
    const transferResponse = await datatransfer.transfers.insert({
      requestBody: {
        oldOwnerUserId,
        newOwnerUserId,
        applicationDataTransfers,
      },
    }).catch(async (error: any) => {
      await record.notTaken(error);
      throw error;
    });
    await record.taken(transferResponse.data.id ?? null);

    logger.info('Data transfer initiated', {
      from: from.primaryEmail,
      to: newOwnerUserId,
      transferId: transferResponse.data.id,
      applicationIds,
    });

    // `transfers.insert` accepting the request is NOT the transfer completing.
    // Google runs it asynchronously; a transfer can still fail afterwards
    // (e.g. new owner suspended, quota). Poll `transfers.get` for a bounded
    // window so the audit log records what actually happened, never an assumed
    // success. Still-running after the window is recorded as UNCONFIRMED
    // (confirmed:false) with the transfer id so it can be re-checked — the one
    // honest state; it is not reported as completed.
    const transferId = transferResponse.data.id ?? null;
    const confirmation = transferId
      ? await this.awaitTransferCompletion(datatransfer, transferId, applicationIds, options.waitUntil).catch((error: any) => {
        // Google has the transfer: a second one is not asked for.
        throw new PartlyDoneError(
          `Google accepted the transfer (${transferId}), but Helios could not read whether it finished: ${error.message}. ${followTransfer(transferId)}.`,
          { transfer_id: transferId, ...NOT_AGAIN },
        );
      })
      : { status: 'unknown', confirmed: false, over: false, applications: [] as Array<{ applicationId: string; status: string }> };
    // One part can fail while another still moves files: on record it is over when none does.
    if (confirmation.over) await record.over(transferId, confirmation.status.toLowerCase());
    if (confirmation.status === 'failed') {
      throw new Error(
        `Data transfer ${transferId} FAILED (${confirmation.applications.map((a) => `${a.applicationId}:${a.status}`).join(', ') || 'no application status'})`
      );
    }
    if (!confirmation.confirmed) {
      logger.warn('Data transfer not yet confirmed complete within the polling window', {
        transferId,
        status: confirmation.status,
        applications: confirmation.applications,
      });
    }
    return {
      transferred: true,
      transfer_id: transferId,
      application_ids: applicationIds,
      transfer_status: confirmation.status,
      transfer_confirmed: confirmation.confirmed,
      application_statuses: confirmation.applications.map((a) => ({ application_id: a.applicationId, status: a.status })),
    };
  }

  /**
   * Poll the Data Transfer API until the transfer reports `completed` or
   * `failed`, or the bounded window elapses. Interval / window are env-tunable
   * (HELIOS_TRANSFER_POLL_INTERVAL_MS, HELIOS_TRANSFER_POLL_WINDOW_MS) so tests
   * and small tenants can shorten them; defaults 5 s / 120 s. `waitUntil`: for a
   * caller who has less time than the window.
   *
   * Confirmed means that Google says so of the transfer as a whole, of each
   * application asked for (`applicationIds`) and of every other one it lists. An
   * empty or missing list says nothing about the applications: not confirmed.
   * `over`: no part of it still moves files.
   */
  private async awaitTransferCompletion(
    datatransfer: { transfers: { get: (p: { dataTransferId: string }) => Promise<{ data: any }> } },
    transferId: string,
    applicationIds: string[],
    waitUntil = Infinity
  ): Promise<{ status: string; confirmed: boolean; over: boolean; applications: Array<{ applicationId: string; status: string }> }> {
    const intervalMs = Math.max(0, parseInt(process.env.HELIOS_TRANSFER_POLL_INTERVAL_MS || '5000', 10));
    const windowMs = Math.max(0, parseInt(process.env.HELIOS_TRANSFER_POLL_WINDOW_MS || '120000', 10));
    const deadline = Math.min(Date.now() + windowMs, waitUntil);
    const is = (status: string, what: string) => status.toLowerCase() === what;
    for (;;) {
      const res = await datatransfer.transfers.get({ dataTransferId: transferId });
      const status = String(res?.data?.overallTransferStatusCode || 'unknown');
      const applications: Array<{ applicationId: string; status: string }> = (res?.data?.applicationDataTransfers || []).map((a: any) => ({
        applicationId: String(a.applicationId),
        status: String(a.applicationTransferStatus || 'unknown'),
      }));
      const completed = applications.filter((a) => is(a.status, 'completed')).map((a) => a.applicationId);
      if (is(status, 'failed') || applications.some((a) => is(a.status, 'failed'))) {
        return { status: 'failed', confirmed: false, over: !mayStillMove(res?.data), applications };
      }
      if (is(status, 'completed') && completed.length === applications.length && applicationIds.every((id) => completed.includes(id))) {
        return { status, confirmed: true, over: true, applications };
      }
      const left = deadline - Date.now();
      if (left <= 0) return { status, confirmed: false, over: false, applications };
      await new Promise((r) => setTimeout(r, Math.min(intervalMs, left)));
    }
  }
  /**
   * Configure Gmail auto-forwarding for the departing user's mailbox.
   *
   * Gmail settings are PER-MAILBOX, so domain-wide delegation must impersonate
   * the departing user (`subject` = the account's primary address) — impersonating the admin
   * (as the old stub did) cannot change another user's forwarding. Two calls:
   *   1. forwardingAddresses.create — register the target (auto-verified for a
   *      domain user via DWD).
   *   2. updateAutoForwarding — enable forwarding to it, keeping a copy in the
   *      inbox (disposition `leaveInInbox`).
   */
  private async setupEmailForwarding(
    organizationId: string,
    config: OffboardingConfig,
    mailbox: GooglePrimaryAddress
  ): Promise<Record<string, unknown>> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) throw new Error('Google Workspace not configured');

    const forwardTo = await this.resolveForwardTarget(config);
    if (!forwardTo) {
      throw new Error('No forwarding address available');
    }

    const gmail = await this.createGmailClient(organizationId, credentials, mailbox);

    // 1. Register the forwarding address on the departing user's mailbox.
    //    Google answers 409 "already exists" when it is already registered;
    //    that IS the desired state (a re-run on 2026-09-08 reported the whole
    //    step failed because of it), so treat it as done.
    try {
      await gmail.users.settings.forwardingAddresses.create({
        userId: mailbox,
        requestBody: { forwardingEmail: forwardTo },
      });
    } catch (error: any) {
      if (!isAlreadyExists(error)) throw error;
      logger.info('Forwarding address already registered', { from: mailbox, to: forwardTo });
    }

    // 2. Enable auto-forwarding to it (leave a copy in the inbox).
    await gmail.users.settings.updateAutoForwarding({
      userId: mailbox,
      requestBody: {
        enabled: true,
        emailAddress: forwardTo,
        disposition: 'leaveInInbox',
      },
    });

    logger.info('Email forwarding configured', {
      from: mailbox,
      to: forwardTo,
    });

    return {
      from: mailbox,
      forward_to: forwardTo,
    };
  }

  /**
   * Grant `delegate_email` Gmail delegate access to the departing user's mailbox
   * (`users.settings.delegates.create`). Like forwarding, this operates on the
   * mailbox owner, so DWD impersonates the departing user; unlike forwarding it
   * needs the `gmail.settings.sharing` scope (both are minted by
   * `createGmailClient`).
   */
  private async setupMailboxDelegation(
    organizationId: string,
    mailbox: GooglePrimaryAddress,
    delegateEmail: GooglePrimaryAddress
  ): Promise<Record<string, unknown>> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) throw new Error('Google Workspace not configured');

    const gmail = await this.createGmailClient(organizationId, credentials, mailbox);

    try {
      await gmail.users.settings.delegates.create({
        userId: mailbox,
        requestBody: { delegateEmail },
      });
    } catch (error: any) {
      // "Delegate already exists (with any verification status)" — desired state.
      if (!isAlreadyExists(error)) throw error;
      logger.info('Mailbox delegate already present', { mailbox, delegate: delegateEmail });
    }

    logger.info('Mailbox delegation configured', {
      mailbox,
      delegate: delegateEmail,
    });

    return { mailbox, delegate: delegateEmail };
  }

  /**
   * Resolve the email the departing user's mail is forwarded to, in precedence
   * order: the explicit `email_forward_address` (the `--forward=` console flag),
   * then the looked-up `email_forward_to_person_id` (`forward_user`), then the
   * manager's email.
   */
  /**
   * Release the departing user's address:
   *   1. rename the Google account to <prefix>.<local>@domain (Google keeps the
   *      old address as an alias),
   *   2. delete that alias so the old address is free,
   *   3. when the template asks for it, create a group on the old address,
   *      named from the template's pattern, add the forwarding target, then
   *      apply RELEASED_ADDRESS_GROUP_SETTINGS, so mail keeps arriving after
   *      the account is deleted. A setting Google does not take is reported in
   *      `group_settings` and does not fail the step,
   *   4. move the Helios row and the sync cache to the new address.
   *
   * What the account's address looks like decides nothing: a person's own
   * address may start with the prefix. Whether an earlier run released this
   * account is read from this step's own log records (see `releaseRecord`):
   *   - a record whose new address is the account's address, from a run that
   *     finished: nothing is done, the step succeeds;
   *   - such a record from a run that stopped part way: the rename is skipped
   *     and the rest finished, with the old address taken from the record;
   *   - no such record, and the account's newest one is from a run that
   *     stopped part way at another address: nothing is done and the step
   *     fails, saying how to finish that release;
   *   - otherwise (no record, or renamed outside Helios since a finished
   *     release, a re-hire say): a first release.
   * A group already on the old address is used only if its description is
   * the one this step writes; any other group there is left untouched and
   * the step fails.
   */
  async releaseAddress(
    organizationId: string,
    config: OffboardingConfig,
    account: GoogleAccount,
    /** Who and what the step's log record belongs to (the executor's log options). */
    logContext: {
      actionId?: string; userId?: string; userEmail?: string; stepOrder?: number;
      triggeredBy?: TriggeredBy; triggeredByUserId?: string; runDetails?: Record<string, unknown>;
    } = {},
  ): Promise<{
    success: boolean; old_email?: string; new_email?: string; group_email?: string | null; group_member?: string | null;
    /** The Google account's id: how a later run finds this record. */
    google_workspace_id?: string;
    /** The step's log row written right after the rename; the caller settles it with the outcome. */
    recordId?: string;
    /** Something the run did not do that the admin should know, without failing the step. */
    note?: string;
    /** True when this run renamed the account; false when an earlier run had. */
    renamed?: boolean;
    /** True when an earlier run had already finished and this one did nothing. */
    already_released?: boolean;
    /** With `already_released`: that run finished with something left undone. */
    left_undone?: boolean;
    /** The group's display name, as sent to Google (absent when the group was already there). */
    group_name?: string;
    /** True when Google answered this run's create; false when the group was already there. */
    group_created?: boolean;
    /** Each group setting and whether Google holds it. */
    group_settings?: SettingOutcome[];
    /** True once the forwarding target is a member; false if it could not be added; null when there was none to add. */
    group_member_added?: boolean | null;
    /** After the alias delete: true once Google no longer lists the old address on the account (or the group took it); false if it was still listed when the wait ended. */
    address_free?: boolean;
    error?: string;
  }> {
    const currentEmail = account.primaryEmail.toLowerCase();
    const googleId = account.id;
    const prefix = trimTrailing((config.email_release_prefix || 'deprovisioned').trim(), '.') || 'deprovisioned';
    const [currentLocal, domain] = currentEmail.split('@');
    if (!currentLocal || !domain) return { success: false, google_workspace_id: googleId, error: `Not a mailbox address: ${currentEmail}` };
    const wantGroup = config.email_release_group_enabled !== false;

    const record = await this.releaseRecord(organizationId, googleId, currentEmail);
    if (record.kind === 'old_names') {
      return { success: false, google_workspace_id: googleId, error: `An earlier build of Helios released an address of this account, and this build does not read that record. Helios changed nothing. Check ${currentEmail} in Google and finish the release there if anything is missing.` };
    }
    if (record.kind === 'finished') {
      // Nothing is done after a finished release. If that release made no
      // group and this template asks for one, no group is made now either:
      // the address may have been given to someone or something else since.
      const note = wantGroup && !record.groupEmail
        ? `${record.oldEmail} was released earlier without a group, so no group was made on it now. Create one in Google if mail to that address should still arrive.`
        : undefined;
      return { success: true, google_workspace_id: googleId, old_email: record.oldEmail, new_email: currentEmail, renamed: false, already_released: true, group_email: record.groupEmail, group_member: null, ...(record.leftUndone ? { left_undone: true } : {}), ...(note ? { note } : {}) };
    }
    if (record.kind === 'elsewhere') {
      return { success: false, google_workspace_id: googleId, error: `An earlier release of this account stopped part way: it was renamed to ${record.newEmail}, and ${record.oldEmail} may still have no group. The account is now ${currentEmail}, so Helios changed nothing. To finish that release, rename the account back to ${record.newEmail} in Google and run this step again. Until then this step will not release ${currentEmail}.` };
    }

    const resuming = record.kind === 'unfinished';
    const oldEmail = resuming ? record.oldEmail : currentEmail;
    const local = oldEmail.split('@')[0];
    const newEmail = resuming ? currentEmail : `${prefix}.${currentLocal}@${domain}`;

    if (!resuming) {
      const renamed = await googleWorkspaceService.renameUserPrimaryEmail(organizationId, googleId, newEmail);
      if (!renamed.success) return { success: false, google_workspace_id: googleId, error: `Rename refused: ${renamed.error}` };
    }
    const base = { google_workspace_id: googleId, old_email: oldEmail, new_email: newEmail, renamed: !resuming };
    let recordId: string | undefined;
    // From here the result always carries the addresses, a thrown error
    // included, so the step's log record lets a later run carry on.
    try {
      if (!resuming) {
        // The step's record, written the moment Google accepted the rename:
        // if the process stops before the end, the next run finds it
        // (pending reads as unfinished) and resumes instead of renaming
        // again. The caller settles this row with the outcome.
        const pending = await lifecycleLogService.createLog(organizationId, {
          actionType: 'offboard', actionStep: 'release_address', status: 'pending',
          actionId: logContext.actionId, userId: logContext.userId, userEmail: logContext.userEmail ?? currentEmail,
          stepOrder: logContext.stepOrder, triggeredBy: logContext.triggeredBy, triggeredByUserId: logContext.triggeredByUserId,
          runDetails: logContext.runDetails, details: { ...base, phase: 'renamed' },
        });
        recordId = pending?.id;

        // The account's address changed the moment Google accepted the rename.
        // Record it now, before anything below can fail, and return newEmail on
        // every path from here: later steps (the suspend above all) must use it.
        // On 2026-12-01 a failure further down returned before this was recorded,
        // the suspend looked up the old address, got "not found", and left the
        // leaver's account active.
        await updatePerson(config.person_id, { email: newEmail });
        await upsertPlatformAccount({ organization_id: organizationId, source: 'google_workspace', external_id: googleId, person_id: config.person_id, email: newEmail });
        await db.query('UPDATE gw_synced_users SET email = $3, updated_at = NOW() WHERE organization_id = $1 AND google_id = $2', [organizationId, googleId, newEmail]);
      }
      const done = await this.finishRelease(organizationId, config, base, local, wantGroup, resuming);
      return recordId ? { ...done, recordId } : done;
    } catch (error: any) {
      return { success: false, ...base, ...(recordId ? { recordId } : {}), error: error?.message || String(error) };
    }
  }

  /**
   * The rest of releaseAddress once the account has the new address: free the
   * old address and, when asked, put this step's group on it, add the member
   * and apply the settings.
   */
  private async finishRelease(
    organizationId: string,
    config: OffboardingConfig,
    base: { google_workspace_id: GoogleAccountId; old_email: string; new_email: string; renamed: boolean },
    local: string,
    wantGroup: boolean,
    resuming: boolean,
  ): Promise<Awaited<ReturnType<UserOffboardingService['releaseAddress']>>> {
    const { google_workspace_id: googleId, old_email: oldEmail, new_email: newEmail } = base;
    const description = releasedGroupDescription(oldEmail);
    const foreign = (): Awaited<ReturnType<UserOffboardingService['releaseAddress']>> => ({
      success: false, ...base, group_email: null, group_member: null,
      error: `A different group already uses ${oldEmail}. Helios left it unchanged; mail to ${oldEmail} goes to that group.`,
    });

    // On a re-run this step's group may already be there; it then holds the
    // address and there is no alias left to remove.
    let existing: { exists: boolean; description?: string } | null = null;
    if (resuming && wantGroup) {
      existing = await googleWorkspaceService.readGroup(organizationId, oldEmail);
      if (existing?.exists && existing.description !== description) return foreign();
    }
    const groupThere = !!existing?.exists;

    let addressFree = groupThere;
    if (!groupThere) {
      const freed = await this.freeOldAddress(organizationId, googleId, oldEmail, newEmail, wantGroup);
      if (!freed.ok) return { success: false, ...base, error: freed.error };
      addressFree = freed.addressFree;
    }

    if (!wantGroup) {
      logger.info('Address released during offboarding', { organizationId, oldEmail, newEmail, addressFree });
      return { success: true, ...base, group_email: null, group_member: null, address_free: addressFree };
    }

    const groupEmail = oldEmail;
    const groupMember = await this.resolveForwardTarget(config);
    let groupName: string | undefined;
    let groupCreated = false;
    if (!groupThere) {
      groupName = releaseGroupName(config.email_release_group_name, await this.autoReplyVariables(organizationId, config), local);
      let ready = false;
      let lastError = '';
      for (let attempt = 0; attempt < 12 && !ready; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 5000));
        const g = await googleWorkspaceService.createGroup(organizationId, oldEmail, groupName, description);
        lastError = String(g?.error || g?.message || '');
        if (g?.success) { ready = true; groupCreated = true; break; }
        // "Entity already exists" right after a rename means the old address
        // is still held by the account, not that the group exists (seen live
        // 2026-12-01: treated as created, then a minute of "groupKey not
        // found"). Only a group Google can read counts, and only this step's
        // own group may be used.
        if (/already exists|entity already/i.test(lastError)) {
          const there = await googleWorkspaceService.readGroup(organizationId, oldEmail);
          if (there?.exists) {
            if (there.description !== description) return foreign();
            ready = true;
          }
        }
      }
      if (!ready) return { success: false, ...base, group_name: groupName, address_free: addressFree, error: `The account was renamed to ${newEmail}, but no group could be created on the old address (${lastError}), so mail to ${oldEmail} is not delivered. Run the step again to retry. A group or alias you create on that address yourself is left to you: Helios will not change it.` };
      // The group holds the address now, so the account no longer does.
      addressFree = true;
    }

    let groupMemberAdded: boolean | null = null;
    let memberError = '';
    if (groupMember) {
      // A group created seconds ago answers "Resource Not Found: groupKey"
      // to member writes until Google's reads catch up (observed live).
      let added = false;
      for (let attempt = 0; attempt < 10 && !added; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 6000));
        const m = await googleWorkspaceService.addGroupMember(organizationId, oldEmail, groupMember);
        added = !!m?.success || /already exists|member already/i.test(String(m?.error || m?.message || ''));
        memberError = String(m?.error || m?.message || '');
        if (!added && !/not found/i.test(memberError)) break;
      }
      groupMemberAdded = added;
    }

    // Settings go after the member add: by then Google has had the member
    // loop's time to make the new group readable. They are applied whether or
    // not the member could be added.
    const groupSettings = await this.applyReleasedGroupSettings(organizationId, oldEmail);

    const group: Partial<Awaited<ReturnType<UserOffboardingService['releaseAddress']>>> = {
      group_email: groupEmail, group_member: groupMember, group_name: groupName,
      group_created: groupCreated, group_settings: groupSettings, group_member_added: groupMemberAdded,
    };
    if (groupMember && !groupMemberAdded) {
      return { success: false, ...base, ...group, address_free: addressFree, error: `The group on ${oldEmail} ${groupCreated ? 'was created' : 'is there'} but ${groupMember} could not be added: ${memberError}` };
    }
    logger.info('Address released during offboarding', { organizationId, ...base, resuming, ...group, addressFree });
    return { success: true, ...base, ...group, address_free: addressFree };
  }

  /**
   * This step's own log records for a Google account (`details.google_workspace_id`),
   * newest first, read against the account's current address:
   *   - `finished`: the newest record whose new address is the current one
   *     is from a run that succeeded;
   *   - `unfinished`: that record is from a run that failed after the rename,
   *     or that stopped (`pending`, written at the rename and never settled);
   *     it carries the old address;
   *   - `elsewhere`: no record has the current address, and the newest one is
   *     unfinished;
   *   - `none`: no record of a rename, or the newest is finished and the
   *     account was renamed outside Helios since.
   * A run that failed before renaming records no new address and does not
   * count. A record with the names an earlier build wrote is not read, and not
   * passed over either (that would release the address a second time):
   * `old_names`, and the step fails with nothing changed.
   */
  private async releaseRecord(organizationId: string, googleId: GoogleAccountId, currentEmail: string): Promise<
    | { kind: 'none' }
    | { kind: 'old_names' }
    | { kind: 'elsewhere'; newEmail: string; oldEmail: string }
    | { kind: 'finished' | 'unfinished'; oldEmail: string; groupEmail: string | null; leftUndone: boolean }
  > {
    const rows = await db.query(
      `SELECT status, details FROM user_lifecycle_logs
        WHERE organization_id = $1 AND action_step = 'release_address'
          AND ((details->>'google_workspace_id' = $2 AND COALESCE(details->>'new_email', '') <> '')
            OR (details->>'googleId' = $2 AND COALESCE(details->>'newEmail', '') <> ''))
        ORDER BY executed_at DESC, created_at DESC
        LIMIT 50`,
      [organizationId, googleId],
    );
    const list = rows.rows as Array<{ status: string; details: any }>;
    if (!list.length) return { kind: 'none' };
    if (list.some((r) => r.details?.googleId)) return { kind: 'old_names' };
    const isFinished = (r: { status: string }) => r.status === 'success' || r.status === 'warning';
    const forThis = list.filter((r) => String(r.details?.new_email).toLowerCase() === currentEmail && r.details?.old_email);
    const mine = forThis[0];
    if (mine) {
      return {
        kind: isFinished(mine) ? 'finished' : 'unfinished', oldEmail: String(mine.details.old_email).toLowerCase(), groupEmail: mine.details.group_email ?? null,
        // Runs after the one that released it only say that it was.
        leftUndone: forThis.find((r) => !r.details.already_released)?.status === 'warning',
      };
    }
    // The account has an address no record gave it: it was renamed outside
    // Helios since. After a finished release that is a new start (a person
    // re-hired under their old address, say). After a release that stopped
    // part way, its old address may still be half done: refuse.
    const newest = list[0];
    if (isFinished(newest)) return { kind: 'none' };
    return { kind: 'elsewhere', newEmail: String(newest.details.new_email).toLowerCase(), oldEmail: String(newest.details?.old_email ?? '').toLowerCase() };
  }

  /**
   * Remove the alias Google keeps on the old address after the rename, then
   * wait until reads no longer list it.
   *
   * Google turns the old address into an alias as part of the rename, so the
   * alias delete is always sent. Google's reads lag its writes by seconds: a
   * read straight after the rename can still show the account as it was
   * before, with no alias. Until 2026-12-06 such a read was taken as "alias
   * already gone", the delete was never sent, and the group could not take the
   * address. Two rules follow:
   *   - a read counts only if it already shows the rename, and only after a
   *     delete has been sent;
   *   - "not found" means the alias is gone only as Google's answer to a
   *     delete.
   * Observed live 2026-09-10: the delete can be refused for a while right
   * after the rename, then succeeds, and reads keep listing the alias for up
   * to ~2 minutes after that. The group cannot be created while the address
   * is taken, so: delete (retrying a refusal), then wait until a read no
   * longer lists the alias. Both waits are bounded and run inside the
   * request; there is no background runner for a single offboarding step.
   */
  private async freeOldAddress(
    organizationId: string,
    googleId: GoogleAccountId,
    oldEmail: string,
    newEmail: string,
    groupNext: boolean,
  ): Promise<{ ok: boolean; addressFree: boolean; error?: string }> {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const aliasListed = async (): Promise<boolean | null> => {
      const read = await googleWorkspaceService.getUserRaw(organizationId, googleId);
      if (!read.success) return null;
      if (String(read.user?.primaryEmail || '').toLowerCase() !== newEmail.toLowerCase()) return null;
      return (read.user?.aliases || []).map((x: string) => x.toLowerCase()).includes(oldEmail);
    };
    const sendAliasDelete = async (): Promise<{ answer: 'deleted' | 'not_found' | null; error: string }> => {
      const del = await googleWorkspaceService.deleteUserAlias(organizationId, googleId, oldEmail);
      if (del.success) return { answer: 'deleted', error: '' };
      const error = String(del.error || '');
      return { answer: /not found/i.test(error) ? 'not_found' : null, error };
    };
    const releaseStart = Date.now();
    let deleteAnswer: 'deleted' | 'not_found' | null = null;
    let lastDeleteError = '';
    for (let attempt = 0; attempt < 12 && !deleteAnswer; attempt++) {
      if (attempt) {
        await wait(5000);
        // A delete was sent and refused. Once the alias is gone Google refuses
        // a further delete with an error that is not "not found", so a read
        // that shows the rename and no alias means an earlier delete went
        // through.
        if ((await aliasListed()) === false) { deleteAnswer = 'deleted'; break; }
      }
      const del = await sendAliasDelete();
      deleteAnswer = del.answer;
      if (!deleteAnswer) {
        lastDeleteError = del.error;
        logger.warn('Alias delete refused, retrying', { organizationId, oldEmail, attempt: attempt + 1, error: lastDeleteError });
      }
    }
    if (!deleteAnswer) return { ok: false, addressFree: false, error: `Old address is still an alias of the renamed account (${lastDeleteError})` };
    logger.info('Alias delete answered by Google; waiting for the old address to be free', { organizationId, oldEmail, answer: deleteAnswer });

    let addressFree = false;
    let resent = false;
    for (let attempt = 0; attempt < 24 && !addressFree; attempt++) {
      if (attempt) await wait(5000);
      const listed = await aliasListed();
      if (listed === false) { addressFree = true; break; }
      // Google answered "not found" to the delete, yet a read that shows the
      // rename lists the alias: the delete arrived before Google had recorded
      // the alias. Send it once more.
      if (listed === true && deleteAnswer === 'not_found' && !resent) {
        resent = true;
        const again = await sendAliasDelete();
        if (again.answer) deleteAnswer = again.answer;
        logger.info('Alias still listed after a "not found" answer; delete sent again', { organizationId, oldEmail, answer: again.answer, error: again.error || undefined });
      }
    }
    if (addressFree) {
      logger.info('Old address is free', { organizationId, oldEmail, waitedMs: Date.now() - releaseStart });
    } else {
      logger.warn('Alias delete answered but reads still list the alias after the wait', { organizationId, oldEmail, waitedMs: Date.now() - releaseStart, groupNext });
    }
    return { ok: true, addressFree };
  }

  /**
   * Apply RELEASED_ADDRESS_GROUP_SETTINGS to the group on a released address
   * through the Groups Settings gateway. Never throws: when Google is not
   * connected or the call fails, every setting is reported as not applied with
   * the reason. A group created a moment ago can answer "not found" for about a
   * minute (Google's Directory guide says to wait a minute before using a new
   * group), so this caller retries for longer than group scenarios do.
   */
  private async applyReleasedGroupSettings(organizationId: string, groupEmail: string): Promise<SettingOutcome[]> {
    const settings = releasedAddressGroupSettings();
    const notApplied = (reason: string): SettingOutcome[] =>
      Object.entries(settings).map(([field, value]) => ({ field, value: String(value), status: 'not_applied', reason }));
    let outcomes: SettingOutcome[];
    try {
      const gateway = await gatewayForOrganization(organizationId);
      outcomes = gateway
        ? await applyGroupSettings(gateway, groupEmail, settings, { retryDelaysMs: RELEASED_GROUP_SETTINGS_RETRY_MS, readRetryDelaysMs: RELEASED_GROUP_SETTINGS_READ_RETRY_MS })
        : notApplied('Google Workspace is not connected.');
    } catch (error: any) {
      outcomes = notApplied(`Could not apply the group settings: ${error?.message || error}`);
    }
    const missed = outcomes.filter((o) => o.status !== 'applied');
    if (missed.length) logger.warn('Group on a released address: settings not all applied', { organizationId, groupEmail, missed });
    return outcomes;
  }

  /**
   * Sentences for the admin about the group on a released address, in plain
   * words with what it means, Google's reason last. Settings that failed for
   * the same reason (the optional Groups Settings scope not authorised, say)
   * share one sentence. Empty when every setting was applied.
   */
  static groupSettingsProblems(groupEmail: string | null | undefined, outcomes: SettingOutcome[] | undefined): string[] {
    if (!groupEmail || !outcomes) return [];
    const missed = outcomes.filter((o) => o.status !== 'applied');
    const byCause = new Map<string, SettingOutcome[]>();
    for (const o of missed) {
      const key = `${o.status}\u0000${o.reason ?? ''}`;
      byCause.set(key, [...(byCause.get(key) ?? []), o]);
    }
    const fields = GROUP_SETTING_FIELDS as Record<string, { label: string; values: Readonly<Record<string, string>> | null }>;
    const named = (o: SettingOutcome) => {
      const def = fields[o.field];
      return `"${def?.label ?? o.field}: ${def?.values?.[o.value] ?? o.value}"`;
    };
    const setting = (o: SettingOutcome) => RELEASED_ADDRESS_GROUP_SETTINGS.find((s) => s.field === o.field);
    const meaning = (o: SettingOutcome) => setting(o)?.ifNotApplied ?? '';
    const lines: string[] = [];
    for (const group of byCause.values()) {
      const unconfirmed = group[0].status === 'unconfirmed';
      const reason = group[0].reason ? ` Google: ${group[0].reason}` : '';
      if (group.length === 1) {
        const o = group[0];
        lines.push(unconfirmed
          ? `The group on ${groupEmail} was sent ${named(o)} but Helios could not check that it took. ${meaning(o)}${reason}`
          : `The group on ${groupEmail} was not set to ${named(o)}. ${meaning(o)}${reason}`);
        continue;
      }
      const list = group.map(named).join(', ');
      // Catching mail is what the group is for: say what the settings that can
      // lose mail mean, even in a shared sentence.
      const mailMeaning = group.filter((o) => setting(o)?.affectsMail).map((o) => ` ${meaning(o)}`).join('');
      lines.push(unconfirmed
        ? `The group on ${groupEmail} was sent ${group.length} settings (${list}) but Helios could not check that they took.${mailMeaning}${reason}`
        : `The group on ${groupEmail} was not set to ${list}, so it keeps Google's defaults for them.${mailMeaning}${reason}`);
    }
    return lines;
  }

  private async resolveForwardTarget(config: OffboardingConfig): Promise<string | null> {
    if (config.email_forward_address) {
      return config.email_forward_address;
    }
    // A stale email_forward_to_person_id left on the template must not win over
    // "forward to manager" (2026-09-08: it silently forwarded to a previous
    // named user). The named target counts only when the action asks for it.
    if (config.email_action === 'forward_user' && config.email_forward_to_person_id) {
      return this.getUserEmail(config.email_forward_to_person_id);
    }
    if (config.email_action === 'forward_manager') {
      return config.manager_email ?? null;
    }
    return config.email_forward_to_person_id
      ? this.getUserEmail(config.email_forward_to_person_id)
      : (config.manager_email ?? null);
  }

  /**
   * Resolve the Gmail delegate target, in precedence order: the explicit
   * `delegate_email` (the `--delegate=` console flag), then whatever the mail is
   * forwarded to (so the successor who receives forwarded mail can also read the
   * historical mailbox).
   */
  private async resolveDelegateTarget(config: OffboardingConfig): Promise<string | null> {
    if (config.delegate_email) {
      return config.delegate_email;
    }
    return this.resolveForwardTarget(config);
  }

  /**
   * Set the departing user's Gmail vacation responder (auto-reply) to the stored
   * offboarding message. Delegates to the working, user-impersonating
   * googleWorkspaceService.setVacationResponder — Gmail
   * users.settings.updateVacation IS supported, so the previous stub was a wiring
   * gap, not an API gap. The vacation responder impersonates the departing user
   * (their mailbox owns the setting). Throws on failure so the orchestrator
   * records the step as failed.
   */
  /** Values for the auto-reply template and the released address's group name: the leaver, the company and the manager. */
  private async autoReplyVariables(organizationId: string, config: OffboardingConfig): Promise<Record<string, string>> {
    const vars: Record<string, string> = { manager_email: config.manager_email || '' };
    try {
      const u = await db.query(
        'SELECT first_name, last_name FROM person_directory WHERE organization_id = $1 AND (id = $2 OR lower(email) = lower($3)) LIMIT 1',
        [organizationId, config.person_id || null, config.person_email]
      );
      vars.first_name = u.rows[0]?.first_name || '';
      vars.last_name = u.rows[0]?.last_name || '';
      const o = await db.query('SELECT name FROM organizations WHERE id = $1', [organizationId]);
      vars.company_name = o.rows[0]?.name || '';
      if (config.manager_email) {
        const m = await db.query(
          'SELECT first_name, last_name FROM person_directory WHERE organization_id = $1 AND lower(email) = lower($2) LIMIT 1',
          [organizationId, config.manager_email]
        );
        vars.manager_name = [m.rows[0]?.first_name, m.rows[0]?.last_name].filter(Boolean).join(' ');
      }
    } catch (error: any) {
      logger.warn('Auto-reply variables could not all be read', { organizationId, error: error.message });
    }
    vars.full_name = [vars.first_name, vars.last_name].filter(Boolean).join(' ');
    return vars;
  }

  private async setAutoReply(
    organizationId: string,
    config: OffboardingConfig,
    mailbox: GooglePrimaryAddress
  ): Promise<void> {
    // Fill the template's variables. Until 2026-12-01 the text went to Gmail as
    // written, so outside senders got "{{first_name}} {{last_name}} is no
    // longer with {{company_name}}".
    const variables = await this.autoReplyVariables(organizationId, config);
    const res = await googleWorkspaceService.setVacationResponder(
      organizationId,
      mailbox,
      {
        subject: fillTemplateVariables(config.email_auto_reply_subject || 'Out of office', variables),
        body: fillTemplateVariables(config.email_auto_reply_message || '', variables),
      }
    );

    if (!res.success) {
      throw new Error(res.error || 'Failed to set vacation responder');
    }

    logger.info('Auto-reply (vacation responder) set', {
      userEmail: mailbox,
      subject: config.email_auto_reply_subject,
    });
  }

  private async removeFromAllGroups(
    organizationId: string,
    googleId: GoogleAccountId
  ): Promise<void> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) throw new Error('Google Workspace not configured');

    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) throw new Error('Admin email not configured');

    const adminClient = this.createAdminClient(credentials, adminEmail, ['admin/directory/v1/groups', 'admin/directory/v1/groups/{groupKey}/members']);

    // Every group the user belongs to, all pages, before removing any. A page
    // that fails fails the step: removing from part of the list and calling it
    // done would leave the user in the rest.
    const groups = await readAllPages(async (pageToken) => {
      const res = await adminClient.groups.list({ userKey: googleId, maxResults: 200, pageToken });
      return { items: res.data.groups, next: res.data.nextPageToken };
    }, 'groups');

    const notRemoved: string[] = [];
    for (const group of groups) {
      try {
        await adminClient.members.delete({
          groupKey: group.id!,
          memberKey: googleId,
        });
        logger.info('Removed user from group', {
          googleId,
          groupId: group.id,
          groupEmail: group.email,
        });
      } catch (error: any) {
        logger.error('Failed to remove user from group', {
          googleId,
          groupId: group.id,
          error: error.message,
        });
        notRemoved.push(group.email || group.id || 'unknown group');
      }
    }

    if (notRemoved.length > 0) {
      throw new Error(
        `Removed from ${groups.length - notRemoved.length} of ${groups.length} groups; ` +
        `still a member of ${notRemoved.join(', ')}`
      );
    }
  }

  private async revokeOAuthTokens(
    organizationId: string,
    googleId: GoogleAccountId
  ): Promise<void> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) throw new Error('Google Workspace not configured');

    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) throw new Error('Admin email not configured');

    const adminClient = this.createAdminClient(credentials, adminEmail, ['admin/directory/v1/users/{userKey}/tokens']);

    // Get all tokens
    const tokensResponse = await adminClient.tokens.list({
      userKey: googleId,
    });

    const tokens = tokensResponse.data.items || [];
    const notRevoked: string[] = [];

    for (const token of tokens) {
      try {
        await adminClient.tokens.delete({
          userKey: googleId,
          clientId: token.clientId!,
        });
        logger.info('Revoked OAuth token', {
          googleId,
          clientId: token.clientId,
        });
      } catch (error: any) {
        // Gone already: that is what was asked for.
        if ((error?.code ?? error?.response?.status) === 404) continue;
        logger.error('Failed to revoke token', {
          googleId,
          clientId: token.clientId,
          error: error.message,
        });
        notRevoked.push(token.displayText || token.clientId || 'unknown app');
      }
    }

    if (notRevoked.length > 0) {
      throw new PartlyDoneError(
        `Revoked ${tokens.length - notRevoked.length} of ${tokens.length} apps; still connected: ${notRevoked.join(', ')}`
      );
    }
  }

  private async signOutAllDevices(
    organizationId: string,
    googleId: GoogleAccountId
  ): Promise<void> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) throw new Error('Google Workspace not configured');

    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) throw new Error('Admin email not configured');

    const adminClient = this.createAdminClient(credentials, adminEmail, ['admin/directory/v1/users/{userKey}/signOut']);

    await adminClient.users.signOut({
      userKey: googleId,
    });

    logger.info('Signed out user from all devices', { googleId });
  }

  /**
   * `forceChange` = ask for a new password at next sign-in. Confirmed live
   * 2026-09-10: a mailbox in that state answers delegates with Gmail's
   * "temporary error" (401), while an admin-set password WITHOUT the forced
   * change locks the person out and keeps the mailbox open to delegates. So
   * when the template grants delegation, the reset must not force a change.
   */
  private async resetPassword(
    organizationId: string,
    googleId: GoogleAccountId,
    forceChange: boolean = true
  ): Promise<void> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) throw new Error('Google Workspace not configured');

    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) throw new Error('Admin email not configured');

    const adminClient = this.createAdminClient(credentials, adminEmail, ['admin/directory/v1/users']);

    // Generate a random password
    const newPassword = this.generateRandomPassword();

    await adminClient.users.update({
      userKey: googleId,
      requestBody: {
        password: newPassword,
        changePasswordAtNextLogin: forceChange,
      },
    });

    logger.info('Reset password for user', { googleId, forceChange });
  }

  private async suspendUser(
    organizationId: string,
    googleId: GoogleAccountId
  ): Promise<void> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) throw new Error('Google Workspace not configured');

    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) throw new Error('Admin email not configured');

    const adminClient = this.createAdminClient(credentials, adminEmail, ['admin/directory/v1/users']);

    await adminClient.users.update({
      userKey: googleId,
      requestBody: {
        suspended: true,
      },
    });

    logger.info('Suspended user', { googleId });
  }

  private async updateHeliosUserStatus(
    userId: string,
    status: 'suspended' | 'deleted',
    by: string | null = null
  ): Promise<void> {
    // Helios shows the person suspended (or deleted) as soon as Google has
    // done it, without waiting for the next directory sync. Until 2026-09-08
    // this threw, the suspend step was reported failed, and Helios kept
    // showing the user Active after Google had suspended them.
    if (status === 'deleted') {
      // Marks the person deleted, suspends their Helios account and removes
      // their Google sign-in link.
      await deletePerson(userId, by, 'offboarding');
    } else {
      await suspendAccount(userId, by, 'offboarding');
      await setPlatformState(userId, 'google_workspace', 'suspended');
    }
    await endSessions(userId);
    if (status === 'deleted') await cancelUnusedSetupLinks(userId);
  }

  /** The Helios account alone, for a person with no Google account to suspend with it. */
  private async suspendHeliosAccount(personId: string, by: string | null): Promise<void> {
    await suspendAccount(personId, by, 'offboarding');
    await endSessions(personId);
  }

  /** Records that the Microsoft 365 account of a person who stays is deleted, unless it is back by now. */
  private async noteMicrosoftDeleted(organizationId: string, personId: string, microsoftId: MicrosoftAccountId): Promise<void> {
    try {
      if ((await this.standing(organizationId, personId)).status === 'deleted') return;
      const { state } = await microsoftStanding(microsoftId);
      if (state === 'deleted' || state === 'gone') await recordMicrosoftDeleted(personId);
    } catch (error: any) {
      logger.warn('Could not record that a Microsoft 365 account is deleted', { personId, error: error.message });
    }
  }

  /** What a run was asked to do, as one short text: the same for the next try unless something changed. */
  private settingsKey(config: OffboardingConfig): string {
    // The address changes in a run that releases it.
    const { person_email: _address, ...asked } = config;
    return createHash('sha256').update(JSON.stringify(asked)).digest('hex').slice(0, 32);
  }

  /** Where the person and the scheduled action stand now, as far as that can stop a run. */
  private async standing(
    organizationId: string, personId?: string, actionId?: string,
  ): Promise<{ status?: string; google?: string; google_id?: string; microsoft_id?: string; action?: string; attempt?: number }> {
    if (!personId) return {};
    const r = await db.query(
      `SELECT pd.status, pd.google_workspace_state AS google, pd.google_workspace_id AS google_id, pd.microsoft_365_id AS microsoft_id,
              (SELECT a.status FROM scheduled_user_actions a WHERE a.id = $3) AS action,
              (SELECT a.retry_count FROM scheduled_user_actions a WHERE a.id = $3) AS attempt
         FROM person_directory pd WHERE pd.id = $1 AND pd.organization_id = $2`,
      [personId, organizationId, actionId ?? null],
    );
    return r?.rows?.[0] ?? {};
  }

  /**
   * What earlier tries of this scheduled run did, from its own log: the steps
   * that succeeded, and those that failed but must not be done again. Every row
   * says which settings, which occurrence and which try it belongs to, so the
   * time it was written plays no part. A step counts as its latest try left it,
   * and not at all when a try with other settings came after.
   */
  private async earlierTries(
    organizationId: string, actionId: string, run: { settings: string; recurred_at?: string },
  ): Promise<EarlierTries> {
    const rows = (await lifecycleLogService.getLogsForAction(actionId, organizationId))
      .filter((row) => row.details?.settings && row.details.recurred_at === run.recurred_at && row.status !== 'skipped')
      .sort((a, b) => a.retry_attempt - b.retry_attempt);
    const found: EarlierTries = { steps: new Map() };
    for (const attempt of new Set(rows.map((row) => row.retry_attempt))) {
      const ofTry = rows.filter((row) => row.retry_attempt === attempt);
      if (ofTry.some((row) => row.details?.settings !== run.settings)) found.steps.clear();
      for (const step of new Set(ofTry.map((row) => row.action_step))) {
        const ofStep = ofTry.filter((row) => row.action_step === step);
        // Suspended in Google but not in Helios, say: one row of each kind, and not done.
        const undone = ofStep.some((row) => row.status !== 'success' && row.details?.repeat !== false);
        if (!undone && step === 'suspend_account') found.suspended = String(ofStep[0].details?.google_account_id);
        if (undone) found.steps.delete(step);
        else if (ofStep[0].details?.settings === run.settings) found.steps.set(step, ofStep.find((row) => row.details?.repeat === false) ?? ofStep[0]);
      }
    }
    return found;
  }

  /**
   * The person's linked Google Workspace account, read from Google by its id
   * and cleared by the self-lockout guard: Helios never offboards the
   * Workspace admin it connects with. Without an answer from Google that this
   * is another account, the run stops before its first step. `deletes`: the
   * person may be deleted for having no Google account, so any other link counts.
   */
  private async resolveGoogleSide(organizationId: string, personId: string, deletes: boolean): Promise<GoogleSide> {
    const id = await googleAccountIdOf(organizationId, personId);
    if (!id) {
      const left = deletes ? await this.otherGoogleAccount(organizationId, personId) : null;
      return left ? { account: null, failed: true, reason: left } : { account: null, reason: NO_GOOGLE_ACCOUNT };
    }

    const credentials = await this.getCredentials(organizationId);
    const adminEmail = await this.getAdminEmail(organizationId);
    if (!credentials || !adminEmail) {
      return { account: null, failed: true, reason: 'Google Workspace is not configured, so nothing was done in Google.' };
    }
    const directory = this.createAdminClient(credentials, adminEmail, ['admin/directory/v1/users']);
    const answer = await readGoogleAccount(directory, id);
    if (answer.ok === false) {
      return answer.code === 'account_gone'
        ? { account: null, failed: true, reason: answer.message }
        : { account: null, stop: 'resolve_account', reason: answer.message };
    }
    try {
      await assertNotProtectedAdmin(directory, answer.account.id, adminEmail, 'offboard');
    } catch (guardErr: any) {
      return { account: null, stop: 'admin_protection_guard', reason: guardErr.message };
    }
    return { account: answer.account, addresses: answer.addresses };
  }

  /**
   * For a person with no usable Google link: why they may have a Google account
   * all the same, or null. A link that is marked deleted, or is not an account
   * id, is looked up at Google: by its id, and by the addresses that go with it,
   * for an account made again has another id. One that is someone else's is not theirs.
   */
  private async otherGoogleAccount(organizationId: string, personId: string): Promise<string | null> {
    const links = (await db.query(
      `SELECT pa.external_id, pa.email, pd.email AS person_email
         FROM platform_accounts pa JOIN person_directory pd ON pd.id = pa.person_id
        WHERE pa.organization_id = $1 AND pa.person_id::text = $2 AND pa.source = 'google_workspace'`,
      [organizationId, personId],
    ))?.rows ?? [];
    if (links.length === 0) return null;
    const kept = 'Nothing was done in Google. Link the account to this person again, or run a sync, and try again.';
    const credentials = await this.getCredentials(organizationId);
    const adminEmail = await this.getAdminEmail(organizationId);
    if (!credentials || !adminEmail) {
      return `Helios has a Google Workspace account on record for this person and no connection to Google to tell whether it still exists. ${kept}`;
    }
    const directory = this.createAdminClient(credentials, adminEmail, ['admin/directory/v1/users']);
    for (const link of links) {
      const id = asGoogleAccountId(link.external_id);
      const addresses = [link.external_id, link.email, link.person_email].filter((a) => /^[^\s@]+@[^\s@]+$/.test(a ?? ''));
      const answers = await Promise.all([
        ...(id ? [readGoogleAccount(directory, id)] : []), ...[...new Set(addresses)].map((address) => readGoogleAccountAt(directory, address))]);
      for (const live of answers) {
        if (live.ok !== true) continue;
        const others = await db.query(
          `SELECT 1 FROM platform_accounts WHERE organization_id = $1 AND source = 'google_workspace' AND external_id = $2
              AND person_id::text <> $3 AND platform_state <> 'deleted'`, [organizationId, live.account.id, personId]);
        if (others?.rows?.length) continue;
        return id && live.account.id !== id
          ? `Google has another account at this person's address (${live.account.primaryEmail}), which is not linked to them in Helios. ${kept}`
          : `Google still has an account for this person (${live.account.primaryEmail}), which Helios has on record only as ${id ? 'deleted' : 'something that is not an account id'}. ${kept}`;
      }
      if (answers.length === 0 || answers.some((a) => a.ok === false && a.code !== 'account_gone')) {
        return `Helios has a Google Workspace account on record for this person and could not tell whether it still exists. ${kept}`;
      }
    }
    return null;
  }

  private async getUserEmail(userId: string): Promise<string | null> {
    const result = await db.query(
      'SELECT email FROM person_directory WHERE id = $1',
      [userId]
    );
    return result.rows[0]?.email || null;
  }

  private generateRandomPassword(): string {
    const chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const specialChars = '!@#$%^&*';
    let password = '';

    for (let i = 0; i < 16; i++) {
      password += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    password += specialChars.charAt(Math.floor(Math.random() * specialChars.length));

    return password;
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

  /**
   * Directory client for one offboarding step, carrying only the scopes the
   * Google paths it calls need. Each step asks for its own: a workspace that left
   * out "Connected apps and sign-out" (admin.directory.user.security) loses the
   * token and sign-out steps, while suspending and leaving groups still work.
   */
  private createAdminClient(credentials: ServiceAccountCredentials, adminEmail: string, paths: string[]) {
    const jwtClient = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: googleScopesForPaths('POST', paths),
      subject: adminEmail,
    });

    return google.admin({ version: 'directory_v1', auth: jwtClient });
  }

  /**
   * Gmail client bound to a specific mailbox owner (impersonated via DWD).
   * Mints BOTH gmail settings scopes: `.basic` (forwarding / vacation) and
   * `.sharing` (delegation), so one client serves forwarding + delegation.
   */
  private async createGmailClient(organizationId: string, credentials: ServiceAccountCredentials, subjectEmail: string) {
    // Refused (no token) unless the mailbox is in the workspace's domains.
    const jwtClient = await userClient(organizationId, credentials, subjectEmail, [
      'https://www.googleapis.com/auth/gmail.settings.basic',
      'https://www.googleapis.com/auth/gmail.settings.sharing',
    ]);

    return google.gmail({ version: 'v1', auth: jwtClient });
  }

  /**
   * Directory + Data Transfer clients for the offboarding data transfer, sharing
   * one admin-impersonated JWT. The token carries both the directory scope (to
   * resolve owner emails → immutable user IDs) and the datatransfer scope (to
   * create the transfer).
   */
  private createDataTransferClients(
    credentials: ServiceAccountCredentials, adminEmail: string,
    scopes = [TRANSFER_SCOPE, 'https://www.googleapis.com/auth/admin.directory.user'],
  ) {
    const jwtClient = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes,
      subject: adminEmail,
    });

    return {
      directory: google.admin({ version: 'directory_v1', auth: jwtClient }),
      datatransfer: google.admin({ version: 'datatransfer_v1', auth: jwtClient }),
    };
  }

  // ==========================================
  // ROW MAPPING
  // ==========================================

  private mapRowToTemplate(row: any): OffboardingTemplate {
    return {
      id: row.id,
      organization_id: row.organization_id,
      timeline: timelineFromRow(row.timeline),
      name: row.name,
      description: row.description,

      // Drive
      drive_action: row.drive_action,
      drive_transfer_to_person_id: row.drive_transfer_to_user_id,
      drive_archive_shared_drive_id: row.drive_archive_shared_drive_id,
      drive_delete_after_days: row.drive_delete_after_days,

      // Email
      email_action: row.email_action,
      email_forward_to_person_id: row.email_forward_to_user_id,
      email_forward_duration_days: row.email_forward_duration_days,
      email_auto_reply_message: row.email_auto_reply_message,
      email_auto_reply_subject: row.email_auto_reply_subject,
      email_auto_reply_enabled: row.email_auto_reply_enabled ?? false,
      email_delegate_enabled: row.email_delegate_enabled ?? true,
      email_release_address: row.email_release_address ?? false,
      email_release_prefix: row.email_release_prefix || 'deprovisioned',
      email_release_group_enabled: row.email_release_group_enabled ?? true,
      email_release_group_name: row.email_release_group_name || DEFAULT_RELEASE_GROUP_NAME,

      // Calendar
      calendar_decline_future_meetings: row.calendar_decline_future_meetings,
      calendar_transfer_meeting_ownership: row.calendar_transfer_meeting_ownership,
      calendar_transfer_to_manager: row.calendar_transfer_to_manager,
      calendar_transfer_to_person_id: row.calendar_transfer_to_user_id,

      // Revocation
      remove_from_all_groups: row.remove_from_all_groups,
      remove_from_shared_drives: row.remove_from_shared_drives,
      revoke_oauth_tokens: row.revoke_oauth_tokens,
      revoke_app_passwords: row.revoke_app_passwords,
      sign_out_all_devices: row.sign_out_all_devices,
      reset_password: row.reset_password,

      // Signature
      remove_signature: row.remove_signature,
      set_offboarding_signature: row.set_offboarding_signature,
      offboarding_signature_text: row.offboarding_signature_text,

      // Mobile
      wipe_mobile_devices: row.wipe_mobile_devices,
      wipe_requires_confirmation: row.wipe_requires_confirmation,

      // Account
      account_action: row.account_action,
      delete_account: row.delete_account,
      delete_after_days: row.delete_after_days,

      // License
      license_action: row.license_action,

      // Notifications
      notify_manager: row.notify_manager,
      notify_it_admin: row.notify_it_admin,
      notify_hr: row.notify_hr,
      notification_email_addresses: row.notification_email_addresses || [],
      notification_message: row.notification_message,

      // Status
      is_active: row.is_active,
      is_default: row.is_default,

      // Audit
      created_by: row.created_by,
      created_at: new Date(row.created_at),
      updated_at: new Date(row.updated_at),
    };
  }
}

export const userOffboardingService = new UserOffboardingService();
export default userOffboardingService;
