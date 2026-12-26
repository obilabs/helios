/**
 * The names lifecycle fields had before they became snake_case (old -> new).
 * A request that uses one is refused (`lib/retired-names.ts`), and so is
 * stored settings JSON written by an earlier build: `retiredStoredName` finds
 * the old key, and the caller fails the run before its first step rather than
 * run with the setting left out.
 */
import { retiredName } from './retired-names.js';

type Names = Readonly<Record<string, string>>;

/** One entry of `shared_drive_access`. */
export const SHARED_DRIVE_NAMES: Names = { driveId: 'drive_id', driveName: 'drive_name' };

/** What onboarding templates and onboarding settings share. */
const ONBOARDING_SETTING_NAMES: Names = {
  departmentId: 'department_id', // vocabulary-allow: the retired name, quoted to refuse it
  googleLicenseSku: 'google_license_sku',
  googleOrgUnitPath: 'google_org_unit_path',
  googleServices: 'google_services',
  createInMicrosoft: 'create_in_microsoft',
  microsoftLicenseSku: 'microsoft_license_sku',
  groupIds: 'group_ids',
  sharedDriveAccess: 'shared_drive_access',
  calendarSubscriptions: 'calendar_subscriptions',
  signatureTemplateId: 'signature_template_id',
  sendWelcomeEmail: 'send_welcome_email',
  welcomeEmailSubject: 'welcome_email_subject',
  welcomeEmailBody: 'welcome_email_body',
};

const TEMPLATE_STATUS_NAMES: Names = { isActive: 'is_active', isDefault: 'is_default' };

export const ONBOARDING_TEMPLATE_NAMES: Names = {
  ...ONBOARDING_SETTING_NAMES,
  defaultJobTitle: 'default_job_title',
  defaultManagerId: 'default_manager_id',
  ...TEMPLATE_STATUS_NAMES,
};

/** An onboarding's `config_overrides`, and the `action_config` stored for a scheduled one. */
export const ONBOARDING_CONFIG_NAMES: Names = {
  firstName: 'first_name',
  lastName: 'last_name',
  personalEmail: 'personal_email',
  ...ONBOARDING_SETTING_NAMES,
  tempPassword: 'temp_password',
};

/** The body of POST /lifecycle/onboard. */
export const ONBOARD_NAMES: Names = {
  templateId: 'template_id',
  firstName: 'first_name',
  lastName: 'last_name',
  personalEmail: 'personal_email',
  departmentId: 'department_id', // vocabulary-allow: the retired name, quoted to refuse it
  scheduledFor: 'scheduled_for',
  configOverrides: 'config_overrides',
};

/** What offboarding templates and offboarding settings share. */
const OFFBOARDING_SETTING_NAMES: Names = {
  driveAction: 'drive_action',
  driveTransferToUserId: 'drive_transfer_to_person_id',
  driveArchiveSharedDriveId: 'drive_archive_shared_drive_id',
  emailAction: 'email_action',
  emailForwardToUserId: 'email_forward_to_person_id',
  emailForwardDurationDays: 'email_forward_duration_days',
  emailAutoReplyMessage: 'email_auto_reply_message',
  emailAutoReplySubject: 'email_auto_reply_subject',
  emailAutoReplyEnabled: 'email_auto_reply_enabled',
  emailDelegateEnabled: 'email_delegate_enabled',
  emailReleaseAddress: 'email_release_address',
  emailReleasePrefix: 'email_release_prefix',
  emailReleaseGroupEnabled: 'email_release_group_enabled',
  emailReleaseGroupName: 'email_release_group_name',
  calendarDeclineFutureMeetings: 'calendar_decline_future_meetings',
  calendarTransferMeetingOwnership: 'calendar_transfer_meeting_ownership',
  calendarTransferToUserId: 'calendar_transfer_to_person_id',
  removeFromAllGroups: 'remove_from_all_groups',
  removeFromSharedDrives: 'remove_from_shared_drives',
  revokeOauthTokens: 'revoke_oauth_tokens',
  revokeAppPasswords: 'revoke_app_passwords',
  signOutAllDevices: 'sign_out_all_devices',
  resetPassword: 'reset_password',
  removeSignature: 'remove_signature',
  setOffboardingSignature: 'set_offboarding_signature',
  offboardingSignatureText: 'offboarding_signature_text',
  wipeMobileDevices: 'wipe_mobile_devices',
  accountAction: 'account_action',
  deleteAccount: 'delete_account',
  deleteAfterDays: 'delete_after_days',
  licenseAction: 'license_action',
  notifyManager: 'notify_manager',
  notifyItAdmin: 'notify_it_admin',
  notifyHr: 'notify_hr',
  notificationEmailAddresses: 'notification_email_addresses',
  notificationMessage: 'notification_message',
};

export const OFFBOARDING_TEMPLATE_NAMES: Names = {
  ...OFFBOARDING_SETTING_NAMES,
  driveDeleteAfterDays: 'drive_delete_after_days',
  calendarTransferToManager: 'calendar_transfer_to_manager',
  wipeRequiresConfirmation: 'wipe_requires_confirmation',
  ...TEMPLATE_STATUS_NAMES,
};

/** An offboarding's `config` or `config_overrides`, sent or stored. */
export const OFFBOARDING_CONFIG_NAMES: Names = {
  userId: 'person_id',
  userEmail: 'person_email',
  platformHint: 'platform_hint',
  managerEmail: 'manager_email',
  lastDay: 'last_day',
  ...OFFBOARDING_SETTING_NAMES,
  emailForwardAddress: 'email_forward_address',
  delegateEmail: 'delegate_email',
  cancelFutureEvents: 'cancel_future_events',
  offboardedGroupEmail: 'offboarded_group_email',
  orgUnitPath: 'org_unit_path',
  preserveWithVault: 'preserve_with_vault',
  vaultMatterName: 'vault_matter_name',
  deleteImmediately: 'delete_immediately',
};

/** The body of POST /lifecycle/offboard. */
export const OFFBOARD_NAMES: Names = {
  userId: 'person_id',
  templateId: 'template_id',
  scheduledFor: 'scheduled_for',
  lastDay: 'last_day',
  configOverrides: 'config_overrides',
};

/** The body of PUT /lifecycle/scheduled-actions/:id. */
export const SCHEDULED_ACTION_NAMES: Names = {
  scheduledFor: 'scheduled_for',
  configOverrides: 'config_overrides',
  requiresApproval: 'requires_approval',
  approvalNotes: 'approval_notes',
};

/** The organization's offboarding policy (organization_settings, key `offboarding.policy`). */
export const OFFBOARDING_POLICY_NAMES: Names = {
  targetOrgUnitPath: 'target_org_unit_path',
  offboardedGroupEmail: 'offboarded_group_email',
  autoReplyTemplate: 'auto_reply_template',
  autoReplySubject: 'auto_reply_subject',
  deleteAfterDays: 'delete_after_days',
  cancelFutureEvents: 'cancel_future_events',
};

/**
 * The first old name in settings JSON read back from the database, or null.
 * With `shared_drive_access` in it, its entries are looked at too.
 */
export function retiredStoredName(stored: unknown, retired: Names): string | null {
  const name = retiredName(stored, retired);
  if (name !== null) return name;
  const drives = (stored as { shared_drive_access?: unknown } | null | undefined)?.shared_drive_access;
  if (!Array.isArray(drives)) return null;
  return drives.map((d) => retiredName(d, SHARED_DRIVE_NAMES)).find((n) => n !== null) ?? null;
}
