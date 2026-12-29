/**
 * The fields of the onboarding and offboarding templates, as
 * /lifecycle/onboarding-templates and /lifecycle/offboarding-templates send and
 * take them.
 */
import type { AccountAction, DriveAction, EmailAction } from './offboardConfig';

export type { AccountAction, DriveAction, EmailAction };
export type LicenseAction = 'remove_immediately' | 'remove_on_suspension' | 'keep';

export interface GoogleServices {
  gmail?: boolean;
  drive?: boolean;
  calendar?: boolean;
  meet?: boolean;
  chat?: boolean;
  docs?: boolean;
  sheets?: boolean;
  slides?: boolean;
}

export interface SharedDriveAccess {
  drive_id: string;
  drive_name?: string;
  role: 'reader' | 'commenter' | 'writer' | 'fileOrganizer' | 'organizer';
}

export interface OnboardingTemplateFields {
  id?: string;
  name: string;
  description: string;
  department_id: string;
  google_license_sku: string;
  google_org_unit_path: string;
  google_services: GoogleServices;
  create_in_microsoft: boolean;
  microsoft_license_sku: string;
  group_ids: string[];
  shared_drive_access: SharedDriveAccess[];
  calendar_subscriptions: string[];
  signature_template_id: string;
  default_job_title: string;
  default_manager_id: string;
  send_welcome_email: boolean;
  welcome_email_subject: string;
  welcome_email_body: string;
  is_active: boolean;
  is_default: boolean;
  timeline: unknown[];
}

export interface OffboardingTemplateFields {
  id?: string;
  name: string;
  description: string;

  // Drive handling
  drive_action: DriveAction;
  drive_transfer_to_person_id: string;
  drive_archive_shared_drive_id: string;
  drive_delete_after_days: number;

  // Email handling
  email_action: EmailAction;
  email_forward_to_person_id: string;
  /** Null: until someone turns it off. */
  email_forward_duration_days: number | null;
  email_auto_reply_message: string;
  email_auto_reply_subject: string;
  email_auto_reply_enabled: boolean;
  email_delegate_enabled: boolean;
  email_release_address: boolean;
  email_release_prefix: string;
  email_release_group_enabled: boolean;
  /** The group's display name: a pattern with {{full_name}}, {{first_name}}, {{last_name}}. Empty means the default. */
  email_release_group_name: string;

  // Calendar handling
  calendar_decline_future_meetings: boolean;
  calendar_transfer_meeting_ownership: boolean;
  calendar_transfer_to_manager: boolean;
  calendar_transfer_to_person_id: string;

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
  notification_message: string;

  // Status
  is_active: boolean;
  is_default: boolean;

  // Timeline
  timeline: unknown[];
}
