/**
 * API paths that more than one screen calls. They live here so a renamed route
 * is changed in one place; `frontend-route-coverage.test.ts` checks each one
 * against the backend's routes.
 */

/** The Groups routes (core's groups; read them through lib/groupLists). */
export const GROUPS_LIST_PATH = '/api/v1/organization/access-groups';

/** The people routes (core's people; read them through lib/people). */
export const PEOPLE_PATH = '/api/v1/organization/users';

/** Active people who can be picked as a manager or a preview user (a query for lib/people). */
export const PEOPLE_PICKER_QUERY = 'status=active&person_type=staff&purpose=person';

/** Signatures: templates, assignments, deployment and campaigns (read them through lib/signaturesApi). */
export const SIGNATURE_TEMPLATES_PATH = '/api/v1/signatures/templates';
export const SIGNATURE_TEMPLATE_PREVIEW_PATH = '/api/v1/signatures/templates/preview';
export const signatureTemplatePath = (id: string): string =>
  `/api/v1/signatures/templates/${encodeURIComponent(id)}`;
export const SIGNATURE_MERGE_FIELDS_LIST_PATH = '/api/v1/signatures/merge-fields/list';
export const signaturePersonPath = (userId: string): string =>
  `/api/v1/signatures/users/${encodeURIComponent(userId)}`;
export const SIGNATURE_ASSIGNMENTS_PATH = '/api/v1/signatures/v2/assignments';
export const SIGNATURE_ASSIGNMENT_PREVIEW_PATH = '/api/v1/signatures/v2/assignments/preview';
export const signatureAssignmentPath = (id: string): string =>
  `/api/v1/signatures/v2/assignments/${encodeURIComponent(id)}`;
export const signatureTargetsPath = (type: string): string =>
  `/api/v1/signatures/v2/assignments/targets/${encodeURIComponent(type)}`;
export const signatureEffectivePath = (userId: string): string =>
  `/api/v1/signatures/v2/assignments/user/${encodeURIComponent(userId)}/effective`;
export const SIGNATURE_SYNC_STATUS_PATH = '/api/v1/signatures/sync/status';
export const SIGNATURE_DEPLOY_PATH = '/api/v1/signatures/sync/deploy';
export const SIGNATURE_DEPLOY_ALL_PATH = '/api/v1/signatures/sync/deploy/all';
export const SIGNATURE_RETRY_PATH = '/api/v1/signatures/sync/retry';
export const SIGNATURE_CAMPAIGNS_PATH = '/api/v1/signatures/campaigns';
/** One campaign; its actions and lists are below it (`${signatureCampaignPath(id)}/launch`). */
export const signatureCampaignPath = (id: string): string =>
  `/api/v1/signatures/campaigns/${encodeURIComponent(id)}`;

/** Re-sync one person's email signature to Gmail. */
export const signatureResyncPath = (userId: string): string =>
  `/api/v1/signatures/sync/users/${encodeURIComponent(userId)}`;

/** The media library: files, folders, storage settings and setup (read them through lib/signaturesApi). */
export const MEDIA_FILES_PATH = '/api/v1/media-files';
export const mediaFilePath = (id: string): string => `/api/v1/media-files/${encodeURIComponent(id)}`;
export const MEDIA_UPLOAD_PATH = '/api/v1/media-files/upload';
export const MEDIA_FOLDERS_PATH = '/api/v1/media-files/folders';
export const MEDIA_SETTINGS_PATH = '/api/v1/media-files/settings';
export const MEDIA_STATUS_PATH = '/api/v1/media-files/status';
export const MEDIA_SETUP_PATH = '/api/v1/media-files/setup';

/** Signature open tracking: the person's own figures and the organization's settings (read them through lib/signaturesApi). */
export const TRACKING_MY_STATS_PATH = '/api/v1/tracking/my-stats';
export const TRACKING_MY_DAILY_PATH = '/api/v1/tracking/my-stats/daily';
export const TRACKING_SETTINGS_PATH = '/api/v1/settings/tracking';

/** Lifecycle templates (read them through lib/lifecycleApi). */
export const onboardingTemplatesPath = (id?: string): string =>
  id ? `/api/v1/lifecycle/onboarding-templates/${encodeURIComponent(id)}` : '/api/v1/lifecycle/onboarding-templates';
export const offboardingTemplatesPath = (id?: string): string =>
  id ? `/api/v1/lifecycle/offboarding-templates/${encodeURIComponent(id)}` : '/api/v1/lifecycle/offboarding-templates';

/** Lifecycle requests (read them through lib/lifecycleApi). */
export const LIFECYCLE_REQUESTS_PATH = '/api/v1/lifecycle/requests';
export const LIFECYCLE_REQUEST_COUNTS_PATH = '/api/v1/lifecycle/requests/counts';
export const lifecycleRequestPath = (id: string, step?: 'approve' | 'reject'): string =>
  `/api/v1/lifecycle/requests/${encodeURIComponent(id)}${step ? `/${step}` : ''}`;

/** Lifecycle runs, scheduled actions, logs, tasks and dashboards (read them through lib/lifecycleApi). */
export const LIFECYCLE_ONBOARD_PATH = '/api/v1/lifecycle/onboard';
export const LIFECYCLE_OFFBOARD_PATH = '/api/v1/lifecycle/offboard';
export const LIFECYCLE_SCHEDULED_ACTIONS_PATH = '/api/v1/lifecycle/scheduled-actions';
export const scheduledActionPath = (id: string, step?: 'approve' | 'reject'): string =>
  `/api/v1/lifecycle/scheduled-actions/${encodeURIComponent(id)}${step ? `/${step}` : ''}`;
export const LIFECYCLE_LOGS_PATH = '/api/v1/lifecycle/logs';
export const LIFECYCLE_TASKS_PATH = '/api/v1/lifecycle/tasks';
export const LIFECYCLE_MY_TASKS_PATH = '/api/v1/lifecycle/tasks/my';
export const lifecycleTaskPath = (id: string, step: 'complete' | 'skip' | 'start'): string => {
  const task = encodeURIComponent(id);
  // Each step spelled out, so frontend-route-coverage can check it.
  if (step === 'complete') return `/api/v1/lifecycle/tasks/${task}/complete`;
  if (step === 'skip') return `/api/v1/lifecycle/tasks/${task}/skip`;
  return `/api/v1/lifecycle/tasks/${task}/start`;
};
export const LIFECYCLE_DASHBOARD_PATH = '/api/v1/lifecycle/dashboard';
export const LIFECYCLE_DASHBOARD_METRICS_PATH = '/api/v1/lifecycle/dashboard/metrics';
export const LIFECYCLE_ACTIVE_ONBOARDINGS_PATH = '/api/v1/lifecycle/dashboard/active-onboardings';
export const LIFECYCLE_ATTENTION_PATH = '/api/v1/lifecycle/dashboard/attention';
export const LIFECYCLE_MANAGER_DASHBOARD_PATH = '/api/v1/lifecycle/dashboard/manager';

/** Google Workspace connection, sync, groups and permissions (read them through lib/googleWorkspaceApi). */
export const googleModuleStatusPath = (organizationId: string): string =>
  `/api/v1/google-workspace/module-status/${encodeURIComponent(organizationId)}`;
export const googleDisablePath = (organizationId: string): string =>
  `/api/v1/google-workspace/disable/${encodeURIComponent(organizationId)}`;
export const googleOrgUnitsPath = (organizationId: string): string =>
  `/api/v1/google-workspace/org-units/${encodeURIComponent(organizationId)}`;

/** Settings > Security > Sign in with Google. */
export const GOOGLE_SIGN_IN_SETTINGS_PATH = '/api/v1/settings/google-sign-in';

/** API relay settings. */
export const RELAY_CONFIG_PATH = '/api/v1/organization/relay/config';
export const RELAY_RULES_PATH = '/api/v1/organization/relay/rules';
export const relayRulePath = (id: string): string =>
  `/api/v1/organization/relay/rules/${encodeURIComponent(id)}`;

/** Microsoft 365 connection, Helios's copy of the tenant, group changes and migration (read them through lib/microsoftApi). */
export const MICROSOFT_STATUS_PATH = '/api/v1/microsoft/status';
export const MICROSOFT_TEST_PATH = '/api/v1/microsoft/test';
export const MICROSOFT_CONNECT_PATH = '/api/v1/microsoft/connect';
export const MICROSOFT_SYNC_PATH = '/api/v1/microsoft/sync';
export const MICROSOFT_USERS_PATH = '/api/v1/microsoft/users';
export const MICROSOFT_GROUPS_PATH = '/api/v1/microsoft/groups';
export const microsoftGroupPath = (id: string): string =>
  `/api/v1/microsoft/groups/${encodeURIComponent(id)}`;
export const microsoftGroupMembersPath = (id: string): string =>
  `/api/v1/microsoft/groups/${encodeURIComponent(id)}/members`;
export const microsoftGroupMemberPath = (id: string, userId: string): string =>
  `/api/v1/microsoft/groups/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`;
export const MICROSOFT_MIGRATION_PLAN_PATH = '/api/v1/microsoft/migration/plan';
export const MICROSOFT_MIGRATION_PLAN_CSV_PATH = '/api/v1/microsoft/migration/plan/csv';
export const MICROSOFT_MIGRATION_STATUS_PATH = '/api/v1/microsoft/migration/status';
export const MICROSOFT_MIGRATION_PROVISION_PATH = '/api/v1/microsoft/migration/provision';

/** Licences across Google Workspace and Microsoft 365 (read them through lib/microsoftApi). */
export const LICENSES_PATH = '/api/v1/organization/licenses';
export const licenseUsersPath = (productId: string, skuId: string): string =>
  `/api/v1/organization/licenses/${encodeURIComponent(productId)}/${encodeURIComponent(skuId)}/users`;

/** Workspaces (spaces). */
export const WORKSPACES_PATH = '/api/v1/organization/workspaces';
