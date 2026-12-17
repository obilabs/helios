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
export const PEOPLE_PICKER_QUERY = 'status=active&userType=staff&purpose=person';

/** Re-sync one person's email signature to Gmail. */
export const signatureResyncPath = (userId: string): string =>
  `/api/v1/signatures/sync/users/${encodeURIComponent(userId)}`;

/** Upload a file to the media library; answers `{ success, data: { publicUrl, ... } }`. */
export const ASSET_UPLOAD_PATH = '/api/v1/media-files/upload';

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
