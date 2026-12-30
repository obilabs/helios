/**
 * The Google Workspace routes, Sign in with Google settings, the API relay
 * settings and external sharing, on core's reply shapes: `{ data }`,
 * `{ data, next_cursor }` and `{ error: { code, message } }` (read by `api()`,
 * which throws ApiError on a refusal). The one place the screens call them.
 */
import { api, apiAll } from '../config/api';
import {
  GOOGLE_SIGN_IN_SETTINGS_PATH,
  RELAY_CONFIG_PATH,
  RELAY_RULES_PATH,
  googleDisablePath,
  googleModuleStatusPath,
  googleOrgUnitsPath,
  relayRulePath,
} from '../config/apiPaths';
import type { PermissionFeature, PermissionStatus } from '../components/modules/googlePermissions';

const GW = '/api/v1/google-workspace';
const EXTERNAL_SHARING_PATH = '/api/v1/external-sharing';
const PAGE = 500;

// ---- Google Workspace connection ----

/** The connection's settings, without its key. */
export interface GoogleConnectionSettings {
  domain?: string;
  /** The administrator Helios acts as. */
  admin_email?: string;
  project_id?: string;
  client_email?: string;
}

export interface GoogleModuleStatus {
  is_enabled: boolean;
  is_configured: boolean;
  has_credentials: boolean;
  /** Google accounts Helios holds a synced copy of. */
  platform_account_count: number;
  last_sync: string | null;
  sync_status: string | null;
  configuration: GoogleConnectionSettings | null;
  updated_at: string | null;
}

export const googleModuleStatus = (organizationId: string): Promise<GoogleModuleStatus> =>
  api<GoogleModuleStatus>(googleModuleStatusPath(organizationId));

/** The scopes and features to delegate (the setup screen lists them). */
export const googleDelegationInfo = (): Promise<{ features?: PermissionFeature[] }> =>
  api<{ features?: PermissionFeature[] }>(`${GW}/delegation-info`);

export const testGoogleCredentials = (body: { service_account: unknown; admin_email: string; domain: string }) =>
  api(`${GW}/test-credentials`, { method: 'POST', json: body });

export interface GoogleSetupRequest {
  organization_id: string | null;
  organization_name: string;
  domain: string;
  admin_email: string;
  /** The service account's JSON key, as downloaded. */
  credentials: unknown;
}

export const setupGoogleWorkspace = (body: GoogleSetupRequest) =>
  api(`${GW}/setup`, { method: 'POST', json: body });

export interface GoogleConnectionTest {
  message?: string;
  details?: { project_id?: string; domain?: string };
}

export const testGoogleConnection = (body: { organization_id?: string; domain?: string }): Promise<GoogleConnectionTest> =>
  api<GoogleConnectionTest>(`${GW}/test-connection`, { method: 'POST', json: body });

/** Turn the module back on from the stored credentials (400 `not_configured` when there are none). */
export const enableGoogleWorkspace = (organizationId?: string) =>
  api(`${GW}/enable`, { method: 'POST', json: { organization_id: organizationId } });

export const disableGoogleWorkspace = (organizationId: string) =>
  api(googleDisablePath(organizationId), { method: 'POST' });

/** A manual sync: `{ message, stats, not_linked }` (`not_linked`: accounts whose addresses belong to more than one person); a failed sync throws (502 `sync_failed`). */
export const syncGoogleNow = <T = any>(organizationId?: string): Promise<T> =>
  api<T>(`${GW}/sync-now`, { method: 'POST', json: organizationId ? { organization_id: organizationId } : {} });

export const googlePermissions = (): Promise<PermissionStatus> => api<PermissionStatus>(`${GW}/permissions`);
export const checkGooglePermissions = (): Promise<PermissionStatus> =>
  api<PermissionStatus>(`${GW}/permissions/check`, { method: 'POST' });

/** An organizational unit, read from Google. */
export interface GoogleOrgUnit {
  id: string;
  name: string;
  path: string;
  parent_path: string | null;
  description: string;
  block_inheritance: boolean;
  /** Google accounts in this unit, not the units under it. */
  platform_account_count: number;
}

/** Every organizational unit. */
export const listGoogleOrgUnits = (organizationId: string): Promise<GoogleOrgUnit[]> =>
  apiAll<GoogleOrgUnit>(`${googleOrgUnitsPath(organizationId)}?limit=${PAGE}`);

/** Read the organizational units from Google into Helios again. */
export const syncGoogleOrgUnits = <T = any>(organizationId: string): Promise<T> =>
  api<T>(`${GW}/sync-org-units`, { method: 'POST', json: { organization_id: organizationId } });

const id = encodeURIComponent;

/** A Google account as the last sync stored it. */
export interface CachedGoogleUser {
  id: string;
  google_id: string;
  email: string;
  full_name: string | null;
  given_name: string | null;
  family_name: string | null;
  org_unit_path: string | null;
  department: string | null;
  job_title_name: string | null;
  is_admin: boolean | null;
  is_suspended: boolean | null;
  last_login_time: string | null;
  creation_time: string | null;
  last_sync_at: string | null;
}

/** Every person in the last sync (Helios's copy), every page. */
export const listCachedGoogleUsers = (organizationId: string): Promise<CachedGoogleUser[]> =>
  apiAll<CachedGoogleUser>(`${GW}/cached-users/${id(organizationId)}?limit=${PAGE}`);

/** A group, read from Google. */
export interface GoogleGroupRow {
  id: string;
  name: string;
  email: string;
  description: string;
  /** Google's own count of direct members (it sends text). */
  member_count: number | string;
  is_admin_created: boolean;
}

/** Every group in Google Workspace, every page. */
export const listGoogleGroups = (organizationId: string): Promise<GoogleGroupRow[]> =>
  apiAll<GoogleGroupRow>(`${GW}/groups/${id(organizationId)}?limit=${PAGE}`);

/** Every member of a group (its email or id), every page. */
export const listGoogleGroupMembers = <T = any>(groupKey: string, organizationId: string): Promise<T[]> =>
  apiAll<T>(`${GW}/groups/${id(groupKey)}/members?organization_id=${id(organizationId)}&limit=${PAGE}`);

export interface GoogleBuilding {
  building_id?: string | null;
  building_name?: string | null;
  description?: string | null;
  floor_names?: string[] | null;
  address?: { address_lines?: string[] | null; locality?: string | null; postal_code?: string | null } | null;
}

/** Every building, every page. */
export const listGoogleBuildings = (organizationId: string): Promise<GoogleBuilding[]> =>
  apiAll<GoogleBuilding>(`${GW}/resources/buildings/${id(organizationId)}?limit=${PAGE}`);

export interface GoogleCalendarResource {
  resource_id?: string | null;
  resource_name?: string | null;
  generated_resource_name?: string | null;
  resource_email?: string | null;
  resource_type?: string | null;
  capacity?: number | null;
  building_id?: string | null;
}

/** Every calendar resource (rooms, equipment), optionally in one building or of one type. */
export const listGoogleCalendarResources = (
  organizationId: string,
  filter: { buildingId?: string; resourceType?: string } = {},
): Promise<GoogleCalendarResource[]> => {
  const query = [`limit=${PAGE}`];
  if (filter.buildingId) query.push(`building_id=${id(filter.buildingId)}`);
  if (filter.resourceType) query.push(`resource_type=${id(filter.resourceType)}`);
  return apiAll<GoogleCalendarResource>(`${GW}/resources/calendars/${id(organizationId)}?${query.join('&')}`);
};

/** Create a person's account in Google Workspace (201). */
export interface NewGoogleUser {
  /** The person the account belongs to. */
  person_id: string;
  email: string;
  first_name: string;
  last_name: string;
  job_title_name?: string;
  department?: string;
  org_unit_path?: string;
}

export const createGoogleUser = (body: NewGoogleUser) =>
  api(`${GW}/users`, { method: 'POST', json: body });

export interface NewGoogleGroup {
  organization_id: string;
  email: string;
  name: string;
  description?: string;
}

export const createGoogleGroup = <T = unknown>(body: NewGoogleGroup): Promise<T> =>
  api<T>(`${GW}/groups`, { method: 'POST', json: body });

export const syncGoogleGroups = (organizationId: string) =>
  api(`${GW}/sync-groups`, { method: 'POST', json: { organization_id: organizationId } });

// ---- Sign in with Google ----

export const googleSignInSettings = <T = any>(): Promise<T> => api<T>(GOOGLE_SIGN_IN_SETTINGS_PATH);
export const saveGoogleSignInClient = <T = any>(file: string): Promise<T> =>
  api<T>(GOOGLE_SIGN_IN_SETTINGS_PATH, { method: 'PUT', json: { file } });
export const removeGoogleSignInClient = <T = any>(): Promise<T> =>
  api<T>(GOOGLE_SIGN_IN_SETTINGS_PATH, { method: 'DELETE' });

// ---- API relay ----

export const relayConfig = <T = any>(): Promise<T> => api<T>(RELAY_CONFIG_PATH);
export const saveRelayConfig = <T = any>(body: Record<string, boolean>): Promise<T> =>
  api<T>(RELAY_CONFIG_PATH, { method: 'PUT', json: body });
/** Every relay rule. */
export const listRelayRules = <T = any>(): Promise<T[]> => apiAll<T>(`${RELAY_RULES_PATH}?limit=${PAGE}`);
export const createRelayRule = <T = any>(body: Record<string, unknown>): Promise<T> =>
  api<T>(RELAY_RULES_PATH, { method: 'POST', json: body });
export const deleteRelayRule = (id: string) => api(relayRulePath(id), { method: 'DELETE' });

// ---- External sharing ----

export const externalSharingSummary = <T = any>(): Promise<T> => api<T>(`${EXTERNAL_SHARING_PATH}/summary`);
export const scanExternalSharing = <T = any>(body: Record<string, unknown> = {}): Promise<T> =>
  api<T>(`${EXTERNAL_SHARING_PATH}/scan`, { method: 'POST', json: body });
export const revokeExternalShare = (body: { file_id: string; permission_id: string; owner_email?: string }) =>
  api(`${EXTERNAL_SHARING_PATH}/revoke`, { method: 'POST', json: body });
/** Always answers (200): `succeeded` is false when any share was not revoked. */
export const bulkRevokeExternalShares = <T = any>(shares: unknown[]): Promise<T> =>
  api<T>(`${EXTERNAL_SHARING_PATH}/bulk-revoke`, { method: 'POST', json: { shares } });
