/**
 * What every table holds about a person, and what helios_erase_person() does
 * with it. A new table, and a new column that names or points at a person in a
 * table that is not emptied, fails db/erase-person.db.test.ts until it is
 * listed here, and in the function when it has to be.
 *
 *   erase  the rows about the person go
 *   blank  the rows stay without who it was; `left` = the columns that stay
 *   keep   nothing is changed; `left` = the columns that name or point at people
 *   core   @obilabs/core's table, handled by core's erase_person()
 *   none   holds nothing about a person
 *
 * A column that points at the person's own row or account is kept: that row
 * stays, empty.
 */
export type Handling = 'erase' | 'blank' | 'keep' | 'core' | 'none';
export interface Held { how: Handling; why: string; left?: string[] }

const settings = (why = 'settings of the organization', ...left: string[]): Held => (left.length ? { how: 'keep', why, left } : { how: 'none', why });

export const PERSONAL_DATA: Record<string, Held> = {
  // ---- Emptied of the person ----
  ai_chat_history: { how: 'erase', why: 'what they wrote to the assistant' },
  app_access_events: { how: 'erase', why: 'what they allowed apps to do, as Google reported it' },
  auth_verifications: { how: 'erase', why: 'codes sent to their address' },
  campaign_assignments: { how: 'erase', why: 'the campaigns given to them by name' },
  gw_synced_users: { how: 'erase', why: 'the copy of their Google Workspace account' },
  helios_account_preferences: { how: 'erase', why: 'their settings' },
  helios_account_suspensions: { how: 'erase', why: 'why they could not sign in' },
  helios_person_details: { how: 'erase', why: 'their profile' },
  login_activity: { how: 'erase', why: 'where they signed in from' },
  ms_group_memberships: { how: 'erase', why: 'goes with the copy of their Microsoft 365 account' },
  ms_synced_users: { how: 'erase', why: 'the copy of their Microsoft 365 account' },
  password_setup_tokens: { how: 'erase', why: 'links to set their password' },
  platform_accounts: { how: 'erase', why: 'which Google and Microsoft accounts were theirs' },
  rule_evaluation_log: { how: 'erase', why: 'their details as a rule saw them' },
  signature_assignments: { how: 'erase', why: 'the signatures given to them by name' },
  template_assignments: { how: 'erase', why: 'the templates given to them by name' },
  training_completions: { how: 'erase', why: 'the statements a training provider sent about them' },
  training_webhook_deliveries: { how: 'erase', why: 'copies of their training records' },
  user_dashboard_widgets: { how: 'erase', why: 'their dashboard' },
  user_expertise_topics: { how: 'erase', why: 'their profile' },
  user_field_drift: { how: 'erase', why: 'their details in two places' },
  user_field_visibility: { how: 'erase', why: 'their settings' },
  user_fun_facts: { how: 'erase', why: 'their profile' },
  user_google_snapshots: { how: 'erase', why: 'copies of their Google Workspace account' },
  user_initial_passwords: { how: 'erase', why: 'their first password' },
  user_interests: { how: 'erase', why: 'their profile' },
  user_media: { how: 'erase', why: 'their recordings; the files are listed in helios_erased_files and removed after it' },
  user_oauth_tokens: { how: 'erase', why: 'the apps they allowed' },
  user_signature_assignments: { how: 'erase', why: 'the campaigns they were in' },
  user_signature_status: { how: 'erase', why: 'their signature, with their name and phone numbers' },
  workspace_members: { how: 'erase', why: 'their membership' },

  // ---- Kept without who it was ----
  ai_usage_log: { how: 'blank', why: 'the use of the assistant is counted', left: ['endpoint_used', 'model_used', 'request_type', 'tools_invoked', 'error_code', 'user_id'] },
  bulk_operations: { how: 'blank', why: 'what was done to many people; the rows that name them go once it is finished', left: ['operation_type', 'status', 'created_by'] },
  email_attempts: { how: 'blank', why: 'how many emails were sent and failed', left: ['provider', 'purpose', 'error_code', 'provider_message_id', 'queue_job_id', 'status'] },
  lifecycle_tasks: {
    how: 'blank', why: 'the tasks of a request are counted',
    left: ['category', 'assignee_type', 'assignee_role', 'trigger_type', 'status', 'action_type', 'user_id', 'assignee_id', 'completed_by'],
  },
  mail_search_jobs: { how: 'blank', why: 'that a search ran, and what it removed', left: ['search_by', 'status', 'created_by'] },
  mail_search_matches: { how: 'blank', why: 'mail found in the mailboxes of others; matches in their own go', left: ['mailbox', 'gmail_message_id', 'rfc822_message_id', 'subject', 'message_date', 'state', 'last_error', 'trashed_by', 'restored_by'] },
  offboarding_templates: {
    how: 'blank', why: 'only their address among the ones to tell',
    left: ['created_by', 'drive_transfer_to_user_id', 'email_forward_to_user_id', 'calendar_transfer_to_user_id'],
  },
  onboarding_requests: { how: 'blank', why: 'that a request was made and decided', left: ['type', 'status', 'requester_id', 'approver_id'] },
  scheduled_user_actions: {
    how: 'blank', why: 'the ones for them go; finished ones for others lose what names them; waiting ones for others stay as asked for',
    left: ['approved_by', 'rejected_by', 'created_by', 'cancelled_by', 'user_id', 'target_email', 'target_first_name', 'target_last_name', 'target_personal_email'],
  },
  security_events: {
    how: 'blank', why: 'that something happened, and when',
    left: ['event_type', 'severity', 'source', 'user_id', 'actor_id', 'resolved_by', 'acknowledged_by'],
  },
  signature_sync_logs: { how: 'blank', why: 'how a run went', left: ['sync_type', 'triggered_by'] },
  training_requirements: {
    how: 'blank', why: 'who still has to do what is counted',
    left: ['provider', 'external_course_id', 'title', 'reason', 'status', 'user_id', 'waived_by', 'created_by'],
  },
  user_lifecycle_logs: {
    how: 'blank', why: 'which steps ran, and how they ended',
    left: ['step_name', 'step_type', 'status', 'action_type', 'action_step', 'target_resource_type', 'error_code', 'triggered_by', 'user_id', 'triggered_by_user_id'],
  },
  user_requests: {
    how: 'blank', why: 'that a request was made and decided',
    left: ['request_type', 'status', 'user_id', 'reports_to_id', 'requested_by', 'approved_by'],
  },
  user_training_progress: { how: 'blank', why: 'how far people got is counted', left: ['status', 'user_id', 'assigned_by'] },

  // ---- Kept, with the columns that name or point at people ----
  api_key_usage_logs: { how: 'keep', why: 'goes with the key when the key was theirs', left: ['ip_address', 'user_agent'] },
  automation_rules: settings('a rule of the organization', 'created_by', 'updated_by'),
  bulk_operation_templates: settings(undefined, 'created_by'),
  custom_field_definitions: settings(undefined, 'created_by'),
  custom_labels: settings(undefined, 'created_by', 'updated_by'),
  google_sign_in_settings: settings(undefined, 'updated_by'),
  group_scenario_builtin_state: settings(undefined, 'updated_by'),
  group_scenarios: settings(undefined, 'created_by'),
  gw_credentials: settings('the connection acts as this administrator; without the address it stops working', 'admin_email'),
  gw_groups: { how: 'keep', why: 'the address of a group, also one that was theirs before', left: ['email'] },
  helios_audit_reviews: { how: 'keep', why: 'append-only, like the entries it is about', left: ['reviewed_by', 'recorded_by', 'note'] },
  helios_erased_files: { how: 'keep', why: 'files still to be removed', left: ['person_id'] },
  helios_erased_names: { how: 'keep', why: 'salted hashes, to hide audit entries', left: ['person_id'] },
  helios_erased_people: { how: 'keep', why: 'ids, to hide audit entries', left: ['person_id', 'account_id'] },
  helios_group_member_roles: { how: 'erase', why: 'goes with the membership in core' },
  helios_organization_details: settings('the address of the organization', 'address'),
  helios_person_holds: { how: 'keep', why: 'a person on hold is not erased', left: ['person_id', 'held_by', 'reason'] },
  media_assets: settings('files of the organization', 'created_by'),
  ms_credentials: settings(undefined, 'created_by'),
  ms_synced_groups: { how: 'keep', why: 'the address of a group, also one that was theirs before', left: ['mail'] },
  named_conditions: settings('a condition of the organization', 'created_by', 'updated_by'),
  onboarding_templates: settings(undefined, 'created_by', 'default_manager_id'),
  public_assets: settings('files of the organization', 'uploaded_by'),
  relay_rules: settings(undefined, 'created_by'),
  signature_campaigns: settings(undefined, 'created_by'),
  signature_templates: settings(undefined, 'created_by'),
  signature_tracking_events: { how: 'keep', why: 'who opened mail they sent, without who that was; counts of a campaign', left: ['user_id', 'ip_address_hash', 'user_agent', 'user_tracking_id'] },
  signature_tracking_pixels: { how: 'keep', why: 'counts of a campaign', left: ['user_id'] },
  signature_user_tracking: { how: 'keep', why: 'counts of a campaign', left: ['user_id'] },
  training_content: settings(undefined, 'created_by'),
  training_webhook_endpoints: settings(undefined, 'created_by'),
  workspaces: { how: 'keep', why: 'the address of a team space', left: ['email', 'created_by'] },

  // ---- Nothing about a person ----
  ai_config: settings(), app_access_policy_state: settings(), app_access_pull_state: settings('when Google was asked'),
  connected_apps: settings('apps, with how many people use each'), default_custom_fields: settings(), email_templates: settings(),
  google_api_status: settings('what the connection may do'), google_scope_grants: settings('what the connection may do'),
  gw_org_units: settings('the organizational units'), helios_api_key_details: settings('goes with the key'),
  helios_department_details: settings(), helios_erase_salts: settings('a random value'), helios_group_details: settings('details of groups'),
  helios_group_rule_options: settings(), helios_location_details: settings(), login_activity_pull_state: settings('when Google was asked'),
  media_asset_folders: settings(), media_asset_settings: settings(), modules: settings(), organization_modules: settings(),
  organization_settings: settings(), platform_licenses: settings('licences, with how many are used'), relay_config: settings(),
  system_settings: settings(), training_quiz_questions: settings(),
};

/** Core's tables; helios_erase_person() ends in core's erase_person(). */
export const CORE_TABLES = [
  'account_role_versions', 'account_roles', 'accounts', 'api_keys', 'audit_logs', 'auth_accounts', 'auth_sessions', 'companies', 'cost_centers',
  'departments', 'email_settings', 'employment_types', 'feature_flags', 'group_members', 'group_rules', 'groups', 'job_titles', 'locations',
  'organizations', 'passkeys', 'people', 'role_permissions', 'roles', 'schema_migrations', 'sign_in_domains', 'sign_in_known_addresses',
  'sign_in_providers', 'sign_in_settings', 'sign_in_throttles', 'telemetry_settings', 'two_factor',
];

/** A column that by its name holds something that names a person, or points at one. */
export const PERSONAL_COLUMN = /(^|_)(person|user|account|actor|approver|requester|assignee|manager)_id$|_by$|_by_user_id$|_user_id$|e?mail(_address(es)?)?$|(^|_)(first|last|given|family|full|sur)_?name$|phone|^ip_|_ip$|user_agent|^address$|birth|^mailbox$/;
