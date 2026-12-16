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
