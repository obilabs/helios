/**
 * API paths that more than one screen calls. They live here so a renamed route
 * is changed in one place; `frontend-route-coverage.test.ts` checks each one
 * against the backend's routes.
 */

/** Every group Helios knows (Google and Microsoft): `{ id, name, email, platform, ... }`. */
export const GROUPS_LIST_PATH = '/api/v1/organization/access-groups';

/**
 * Active people who can be picked as a manager or a preview user:
 * `{ id, firstName, lastName, email, jobTitle, ... }`.
 */
export const peopleListPath = (limit = 200): string =>
  `/api/v1/organization/users?status=active&userType=staff&purpose=person&limit=${limit}`;

/** Re-sync one person's email signature to Gmail. */
export const signatureResyncPath = (userId: string): string =>
  `/api/v1/signatures/sync/users/${encodeURIComponent(userId)}`;

/** Upload a file to the media library; answers `{ success, data: { publicUrl, ... } }`. */
export const ASSET_UPLOAD_PATH = '/api/v1/media-files/upload';
