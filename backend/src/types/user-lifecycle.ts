/**
 * User Lifecycle Management Types
 *
 * Types for onboarding templates, offboarding templates, scheduled actions,
 * and lifecycle logs.
 */

// ==========================================
// COMMON TYPES
// ==========================================

export type ActionType = 'onboard' | 'offboard' | 'suspend' | 'unsuspend' | 'delete' | 'restore' | 'manual';
export type ActionStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'skipped';
export type LogStatus = 'success' | 'failed' | 'skipped' | 'warning' | 'pending';
export type TriggeredBy = 'system' | 'user' | 'api';

// Drive handling options
export type DriveAction = 'transfer_manager' | 'transfer_user' | 'archive' | 'keep' | 'delete';

// Email handling options
export type EmailAction = 'forward_manager' | 'forward_user' | 'auto_reply' | 'archive' | 'keep';

// Account handling options
export type AccountAction = 'suspend_immediately' | 'suspend_on_last_day' | 'keep_active';

// License handling options
export type LicenseAction = 'remove_immediately' | 'remove_on_suspension' | 'keep';

// Recurrence intervals
export type RecurrenceInterval = 'daily' | 'weekly' | 'monthly';

// ==========================================
// GOOGLE WORKSPACE TYPES
// ==========================================

export interface GoogleServices {
  gmail?: boolean;
  drive?: boolean;
  calendar?: boolean;
  meet?: boolean;
  chat?: boolean;
  docs?: boolean;
  sheets?: boolean;
  slides?: boolean;
  [key: string]: boolean | undefined;
}

export interface SharedDriveAccess {
  drive_id: string;
  drive_name?: string;
  role: 'reader' | 'commenter' | 'writer' | 'fileOrganizer' | 'organizer';
}

// ==========================================
// ONBOARDING TEMPLATES
// ==========================================

export interface OnboardingTemplate {
  id: string;
  organization_id: string;
  timeline: unknown[];

  // Template identification
  name: string;
  description?: string | null;

  // Department association
  department_id?: string | null;

  // Google Workspace settings
  google_license_sku?: string | null;
  google_org_unit_path?: string | null;
  google_services: GoogleServices;

  // Microsoft 365 settings
  create_in_microsoft?: boolean;
  microsoft_license_sku?: string | null;

  // Memberships
  group_ids: string[];
  shared_drive_access: SharedDriveAccess[];
  calendar_subscriptions: string[];

  // Signature
  signature_template_id?: string | null;

  // Defaults
  default_job_title?: string | null;
  default_manager_id?: string | null;

  // Welcome email
  send_welcome_email: boolean;
  welcome_email_subject: string;
  welcome_email_body: string;

  // Status
  is_active: boolean;
  is_default: boolean;

  // Audit
  created_by?: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateOnboardingTemplateDTO {
  name: string;
  description?: string;
  department_id?: string;
  google_license_sku?: string;
  google_org_unit_path?: string;
  google_services?: GoogleServices;
  create_in_microsoft?: boolean;
  microsoft_license_sku?: string;
  group_ids?: string[];
  shared_drive_access?: SharedDriveAccess[];
  calendar_subscriptions?: string[];
  signature_template_id?: string;
  default_job_title?: string;
  default_manager_id?: string;
  send_welcome_email?: boolean;
  welcome_email_subject?: string;
  welcome_email_body?: string;
  is_active?: boolean;
  is_default?: boolean;
  /** Trigger points and actions; see lib/template-timeline.ts. */
  timeline?: unknown[];
}

export interface UpdateOnboardingTemplateDTO extends Partial<CreateOnboardingTemplateDTO> {}

// ==========================================
// OFFBOARDING TEMPLATES
// ==========================================

export interface OffboardingTemplate {
  id: string;
  organization_id: string;
  timeline: unknown[];

  // Template identification
  name: string;
  description?: string | null;

  // Drive handling
  drive_action: DriveAction;
  drive_transfer_to_person_id?: string | null;
  drive_archive_shared_drive_id?: string | null;
  drive_delete_after_days: number;

  // Email handling
  email_action: EmailAction;
  email_forward_to_person_id?: string | null;
  email_forward_duration_days: number;
  email_auto_reply_message: string;
  email_auto_reply_subject: string;
  /** Send the auto-reply in ADDITION to forwarding / archiving (not only when email_action is auto_reply). */
  email_auto_reply_enabled: boolean;
  /** Grant the forwarding target Gmail delegate access to the mailbox (default true). */
  email_delegate_enabled: boolean;
  /**
   * Release the address: rename the account to <prefix>.<user>@domain, drop the
   * alias Google keeps on the old address, and (optionally) create a group on
   * the old address that delivers to the forwarding target. Gmail forwarding
   * dies with the account; the group survives it.
   */
  email_release_address: boolean;
  email_release_prefix: string;
  email_release_group_enabled: boolean;
  /**
   * Display name of the group left on the old address: a pattern with the
   * auto-reply's placeholders ({{full_name}}, {{first_name}}, {{last_name}}),
   * default "{{full_name}} (offboarded)".
   */
  email_release_group_name: string;

  // Calendar handling
  calendar_decline_future_meetings: boolean;
  calendar_transfer_meeting_ownership: boolean;
  calendar_transfer_to_manager: boolean;
  calendar_transfer_to_person_id?: string | null;

  // Access revocation
  remove_from_all_groups: boolean;
  remove_from_shared_drives: boolean;
  revoke_oauth_tokens: boolean;
  revoke_app_passwords: boolean;
  sign_out_all_devices: boolean;
  reset_password: boolean;

  // Signature
  remove_signature: boolean;
  set_offboarding_signature: boolean;
  offboarding_signature_text: string;

  // Mobile devices
  wipe_mobile_devices: boolean;
  wipe_requires_confirmation: boolean;

  // Account handling
  account_action: AccountAction;
  delete_account: boolean;
  delete_after_days: number;

  // License handling
  license_action: LicenseAction;

  // Notifications
  notify_manager: boolean;
  notify_it_admin: boolean;
  notify_hr: boolean;
  notification_email_addresses: string[];
  notification_message?: string | null;

  // Status
  is_active: boolean;
  is_default: boolean;

  // Audit
  created_by?: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateOffboardingTemplateDTO {
  name: string;
  /** Trigger points and actions; see lib/template-timeline.ts. */
  timeline?: unknown[];
  description?: string;

  // Drive handling
  drive_action?: DriveAction;
  drive_transfer_to_person_id?: string;
  drive_archive_shared_drive_id?: string;
  drive_delete_after_days?: number;

  // Email handling
  email_action?: EmailAction;
  email_forward_to_person_id?: string;
  email_forward_duration_days?: number;
  email_auto_reply_message?: string;
  email_auto_reply_subject?: string;
  email_auto_reply_enabled?: boolean;
  email_delegate_enabled?: boolean;
  email_release_address?: boolean;
  email_release_prefix?: string;
  email_release_group_enabled?: boolean;
  email_release_group_name?: string;

  // Calendar handling
  calendar_decline_future_meetings?: boolean;
  calendar_transfer_meeting_ownership?: boolean;
  calendar_transfer_to_manager?: boolean;
  calendar_transfer_to_person_id?: string;

  // Access revocation
  remove_from_all_groups?: boolean;
  remove_from_shared_drives?: boolean;
  revoke_oauth_tokens?: boolean;
  revoke_app_passwords?: boolean;
  sign_out_all_devices?: boolean;
  reset_password?: boolean;

  // Signature
  remove_signature?: boolean;
  set_offboarding_signature?: boolean;
  offboarding_signature_text?: string;

  // Mobile devices
  wipe_mobile_devices?: boolean;
  wipe_requires_confirmation?: boolean;

  // Account handling
  account_action?: AccountAction;
  delete_account?: boolean;
  delete_after_days?: number;

  // License handling
  license_action?: LicenseAction;

  // Notifications
  notify_manager?: boolean;
  notify_it_admin?: boolean;
  notify_hr?: boolean;
  notification_email_addresses?: string[];
  notification_message?: string;

  // Status
  is_active?: boolean;
  is_default?: boolean;
}

export interface UpdateOffboardingTemplateDTO extends Partial<CreateOffboardingTemplateDTO> {}

// ==========================================
// SCHEDULED USER ACTIONS
// ==========================================

export interface ScheduledUserAction {
  id: string;
  organization_id: string;

  // Target user
  person_id?: string | null;
  target_email?: string | null;
  target_first_name?: string | null;
  target_last_name?: string | null;
  target_personal_email?: string | null;

  // Action definition
  action_type: ActionType;
  onboarding_template_id?: string | null;
  offboarding_template_id?: string | null;
  action_config: Record<string, unknown>;
  config_overrides: Record<string, unknown>;

  // Scheduling
  scheduled_for: Date;
  is_recurring: boolean;
  recurrence_interval?: RecurrenceInterval | null;
  recurrence_until?: Date | null;
  last_recurrence_at?: Date | null;

  // Status
  status: ActionStatus;
  started_at?: Date | null;
  completed_at?: Date | null;
  total_steps: number;
  completed_steps: number;
  current_step?: string | null;

  // Error handling
  error_message?: string | null;
  error_details?: Record<string, unknown> | null;
  retry_count: number;
  max_retries: number;
  next_retry_at?: Date | null;

  // Approval
  requires_approval: boolean;
  approved_by?: string | null;
  approved_at?: Date | null;
  approval_notes?: string | null;
  rejected_by?: string | null;
  rejected_at?: Date | null;
  rejection_reason?: string | null;

  // Dependencies
  depends_on_action_id?: string | null;

  // Audit
  created_by?: string | null;
  created_at: Date;
  updated_at: Date;
  cancelled_by?: string | null;
  cancelled_at?: Date | null;
  cancellation_reason?: string | null;
}

export interface CreateScheduledActionDTO {
  // Target - either person_id (for existing user) or new user details
  person_id?: string;
  target_email?: string;
  target_first_name?: string;
  target_last_name?: string;
  target_personal_email?: string;

  // Action definition
  action_type: ActionType;
  onboarding_template_id?: string;
  offboarding_template_id?: string;
  config_overrides?: Record<string, unknown>;

  // Scheduling
  scheduled_for: string | Date; // ISO string or Date
  is_recurring?: boolean;
  recurrence_interval?: RecurrenceInterval;
  recurrence_until?: string | Date;

  // Approval
  requires_approval?: boolean;

  // Dependencies
  depends_on_action_id?: string;
}

export interface UpdateScheduledActionDTO {
  scheduled_for?: string | Date;
  config_overrides?: Record<string, unknown>;
  requires_approval?: boolean;
  approval_notes?: string;
}

// ==========================================
// USER LIFECYCLE LOGS
// ==========================================

export interface UserLifecycleLog {
  id: string;
  organization_id: string;

  // References
  action_id?: string | null;
  person_id?: string | null;
  person_email?: string | null;

  // Action details
  action_type: ActionType;
  action_step: string;
  step_description?: string | null;
  step_order: number;

  // Status
  status: LogStatus;
  duration_ms?: number | null;

  // Details
  details: Record<string, unknown>;
  api_request?: {
    method?: string;
    endpoint?: string;
    body?: Record<string, unknown>;
  } | null;
  api_response?: {
    status?: number;
    body?: Record<string, unknown>;
  } | null;

  // Target resource
  target_resource_type?: string | null;
  target_resource_id?: string | null;
  target_resource_name?: string | null;

  // Error handling
  error_message?: string | null;
  error_code?: string | null;
  error_details?: Record<string, unknown> | null;
  is_retry: boolean;
  retry_attempt: number;

  // Audit
  triggered_by: TriggeredBy;
  triggered_by_person_id?: string | null;
  executed_at: Date;
  ip_address?: string | null;
  user_agent?: string | null;
}

export interface CreateLifecycleLogDTO {
  actionId?: string;
  userId?: string;
  userEmail?: string;
  actionType: ActionType;
  actionStep: string;
  stepDescription?: string;
  stepOrder?: number;
  status: LogStatus;
  durationMs?: number;
  details?: Record<string, unknown>;
  apiRequest?: {
    method?: string;
    endpoint?: string;
    body?: Record<string, unknown>;
  };
  apiResponse?: {
    status?: number;
    body?: Record<string, unknown>;
  };
  targetResourceType?: string;
  targetResourceId?: string;
  targetResourceName?: string;
  errorMessage?: string;
  errorCode?: string;
  errorDetails?: Record<string, unknown>;
  isRetry?: boolean;
  retryAttempt?: number;
  triggeredBy?: TriggeredBy;
  triggeredByUserId?: string;
  ipAddress?: string;
  userAgent?: string;
}

// ==========================================
// ONBOARDING CONFIG (for action execution)
// ==========================================

export interface OnboardingConfig {
  // User info
  email: string;
  first_name: string;
  last_name: string;
  personal_email?: string;
  job_title_name?: string;
  /** The person the new person reports to. */
  reports_to_id?: string;
  department_id?: string;

  // Google Workspace settings
  google_license_sku?: string;
  google_org_unit_path?: string;
  google_services?: GoogleServices;

  // Microsoft 365 settings
  create_in_microsoft?: boolean;
  microsoft_license_sku?: string;

  // Memberships
  group_ids: string[];
  shared_drive_access: SharedDriveAccess[];
  calendar_subscriptions: string[];

  // Signature
  signature_template_id?: string;

  // Welcome email
  send_welcome_email: boolean;
  welcome_email_subject?: string;
  welcome_email_body?: string;

  // Generated
  temp_password?: string;
}

// ==========================================
// OFFBOARDING CONFIG (for action execution)
// ==========================================

export interface OffboardingConfig {
  // User info
  person_id: string;
  person_email: string;
  /**
   * Which platforms the Helios row is linked to, resolved by the entrypoints
   * from person_directory (google_workspace_id / microsoft_365_id). Lets the
   * orchestrator SKIP Google steps for a Microsoft-only user instead of failing
   * them. Absent = unknown = run every step (fail open).
   */
  platform_hint?: { google: boolean; microsoft: boolean };
  /** The person the departing person reports to. */
  reports_to_id?: string;
  manager_email?: string;
  last_day?: Date;

  // Drive handling
  drive_action: DriveAction;
  drive_transfer_to_person_id?: string;
  drive_archive_shared_drive_id?: string;

  // Email handling
  email_action: EmailAction;
  email_forward_to_person_id?: string;
  email_forward_duration_days: number;
  email_auto_reply_message?: string;
  email_auto_reply_subject?: string;
  email_auto_reply_enabled?: boolean;
  email_delegate_enabled?: boolean;
  email_release_address?: boolean;
  email_release_prefix?: string;
  email_release_group_enabled?: boolean;
  email_release_group_name?: string;
  /**
   * Explicit forwarding target email. Overrides the manager / forward-user
   * resolution when set — lets the caller (e.g. the `gw offboard --forward=`
   * console flag) forward mail to an arbitrary address that is independent of
   * the drive-transfer manager target.
   */
  email_forward_address?: string;
  /**
   * Explicit Gmail delegate target email. Overrides the forward-target-derived
   * delegate when set (the `gw offboard --delegate=` console flag). Lets the
   * delegate differ from both the forwarding address and the manager.
   */
  delegate_email?: string;

  // Calendar handling
  calendar_decline_future_meetings: boolean;
  calendar_transfer_meeting_ownership: boolean;
  calendar_transfer_to_person_id?: string;
  /**
   * Cancel/decline the departing user's FUTURE calendar events (organizer events
   * are deleted; attendee events are declined). Also honored via the pre-existing
   * `calendar_decline_future_meetings` flag — either one activates the calendar sweep.
   */
  cancel_future_events?: boolean;

  // Access revocation
  remove_from_all_groups: boolean;
  remove_from_shared_drives: boolean;
  revoke_oauth_tokens: boolean;
  revoke_app_passwords: boolean;
  sign_out_all_devices: boolean;
  reset_password: boolean;
  /**
   * Add the departing user to this group (e.g. an "offboarded users" group) — runs
   * IN ADDITION to `remove_from_all_groups`. Accepts a group email or group id.
   */
  offboarded_group_email?: string;

  // Signature
  remove_signature: boolean;
  set_offboarding_signature: boolean;
  offboarding_signature_text?: string;

  // Mobile devices
  wipe_mobile_devices: boolean;

  // Org unit
  /** Move the departing user into this org unit (e.g. "/Offboarded"). */
  org_unit_path?: string;

  // Data preservation
  /**
   * Preserve the departing user's Mail + Drive with Google Vault (retention hold)
   * BEFORE any deletion, so the data survives account removal. Business Plus and
   * above only — gated at runtime; on lower editions it is skipped with a reason
   * rather than failing the offboard.
   */
  preserve_with_vault?: boolean;
  /** Optional Vault matter name for the preservation hold. */
  vault_matter_name?: string;

  // Account handling
  account_action: AccountAction;
  delete_account: boolean;
  /**
   * Days after which a delete-flagged account is deleted (deferred deletion).
   * Optional so the org OFFBOARDING POLICY default can fill it when a per-offboard
   * config leaves it unset (two-tier resolution); the deferred-deletion step
   * falls back to 90 at the point of use.
   */
  delete_after_days?: number;
  /**
   * When true, the departing user is HARD-DELETED inline during offboarding
   * (opt-in, on top of `delete_account`, and guarded by the admin self-lockout
   * check). When false, deletion is DEFERRED: the intent and its scheduled date
   * (now + `delete_after_days`) are recorded in the audit log, and suspension
   * remains the safe default.
   */
  delete_immediately?: boolean;

  // License
  license_action: LicenseAction;

  // Notifications
  notify_manager: boolean;
  notify_it_admin: boolean;
  notify_hr: boolean;
  notification_email_addresses: string[];
  notification_message?: string;
}

// ==========================================
// OFFBOARDING POLICY (org-level defaults)
// ==========================================

/**
 * Org-level offboarding policy: the DEFAULT knobs applied to every offboard,
 * overridable per-offboard (two-tier resolution — a per-offboard config value
 * always wins over the policy default). Persisted per organization in
 * `organization_settings` (key `offboarding.policy`); organizations without a
 * stored policy fall back to DEFAULT_OFFBOARDING_POLICY.
 *
 * A dedicated Settings UI for editing this policy is an intentional follow-up;
 * for now it is seedable via organization_settings and always honored by the
 * orchestrator.
 */
export interface OffboardingPolicy {
  /** Default org unit offboarded users are moved into (e.g. "/Offboarded"). */
  target_org_unit_path?: string;
  /** Default group offboarded users are added to (group email or id). */
  offboarded_group_email?: string;
  /** Default Gmail auto-reply (vacation responder) body for offboarded users. */
  auto_reply_template?: string;
  /** Default Gmail auto-reply subject. */
  auto_reply_subject?: string;
  /** Default number of days after which a delete-flagged account is deleted. */
  delete_after_days: number;
  /**
   * Default handling for the departing user's FUTURE calendar events:
   * true = cancel/decline them, false = keep them (safer default).
   */
  cancel_future_events: boolean;
}

/**
 * Sensible built-in defaults used when an organization has no stored policy.
 * Deliberately conservative: no OU move, no group, no auto-reply, keep future
 * events, and a 90-day deferred-deletion window.
 */
export const DEFAULT_OFFBOARDING_POLICY: OffboardingPolicy = {
  target_org_unit_path: undefined,
  offboarded_group_email: undefined,
  auto_reply_template: undefined,
  auto_reply_subject: undefined,
  delete_after_days: 90,
  cancel_future_events: false,
};

/**
 * Loose offboarding input accepted by the console / API raw-config path (as
 * opposed to the template path): only `person_email` is required. `person_id` is
 * resolved from the email when omitted, and every other field is defaulted (and
 * policy-filled) before the audited + guarded orchestrator runs.
 */
export interface OffboardingConfigInput extends Partial<Omit<OffboardingConfig, 'userEmail'>> {
  person_email: string;
}

// ==========================================
// API RESPONSE TYPES
// ==========================================

export interface LifecycleActivityFeedItem {
  id: string;
  organization_id: string;
  action_id?: string;
  person_id?: string;
  person_email?: string;
  person_display_name: string;
  action_type: ActionType;
  action_step: string;
  step_description?: string;
  status: LogStatus;
  executed_at: Date;
  triggered_by: TriggeredBy;
  triggered_by_name?: string;
}

export interface ActionSummary {
  action_id: string;
  organization_id: string;
  person_id?: string;
  target_email?: string;
  action_type: ActionType;
  action_status: ActionStatus;
  scheduled_for: Date;
  started_at?: Date;
  completed_at?: Date;
  total_steps: number;
  successful_steps: number;
  failed_steps: number;
  skipped_steps: number;
  total_duration_ms?: number;
  last_error?: string;
}

// ==========================================
// STEP DEFINITIONS
// ==========================================

// Onboarding steps (in order)
export const ONBOARDING_STEPS = [
  'validate_config',
  'create_helios_user',
  'create_google_account',
  'set_org_unit',
  'assign_license',
  'add_to_groups',
  'add_to_shared_drives',
  'subscribe_to_calendars',
  'set_signature',
  'send_welcome_email',
  'finalize',
] as const;

export type OnboardingStep = typeof ONBOARDING_STEPS[number];

// Offboarding steps (in order)
export const OFFBOARDING_STEPS = [
  'validate_config',
  'snapshot_account',
  'transfer_drive_files',
  'setup_email_forwarding',
  'setup_mailbox_delegation',
  'set_auto_reply',
  'decline_future_meetings',
  'transfer_calendar_events',
  'remove_from_groups',
  'remove_from_shared_drives',
  'revoke_oauth_tokens',
  'revoke_app_passwords',
  'sign_out_devices',
  'reset_password',
  'remove_signature',
  'set_offboarding_signature',
  'wipe_mobile_devices',
  'release_address',
  'suspend_account',
  'schedule_deletion',
  'send_notifications',
  'finalize',
] as const;

export type OffboardingStep = typeof OFFBOARDING_STEPS[number];
