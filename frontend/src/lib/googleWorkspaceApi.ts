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

const GW = '/api/v1/google-workspace';
const EXTERNAL_SHARING_PATH = '/api/v1/external-sharing';
const PAGE = 500;

// ---- Google Workspace connection ----

export const googleModuleStatus = <T = any>(organizationId: string): Promise<T> =>
  api<T>(googleModuleStatusPath(organizationId));

/** The scopes and features to delegate (the setup screen lists them). */
export const googleDelegationInfo = <T = any>(): Promise<T> => api<T>(`${GW}/delegation-info`);

export const testGoogleCredentials = (body: { serviceAccount: unknown; adminEmail: string; domain: string }) =>
  api(`${GW}/test-credentials`, { method: 'POST', json: body });

export const setupGoogleWorkspace = (body: Record<string, unknown>) =>
  api(`${GW}/setup`, { method: 'POST', json: body });

export const testGoogleConnection = <T = any>(body: { organizationId?: string; domain?: string }): Promise<T> =>
  api<T>(`${GW}/test-connection`, { method: 'POST', json: body });

/** Turn the module back on from the stored credentials (400 `not_configured` when there are none). */
export const enableGoogleWorkspace = (organizationId?: string) =>
  api(`${GW}/enable`, { method: 'POST', json: { organizationId } });

export const disableGoogleWorkspace = (organizationId: string) =>
  api(googleDisablePath(organizationId), { method: 'POST' });

/** A manual sync: `{ message, stats }`; a failed sync throws (502 `sync_failed`). */
export const syncGoogleNow = <T = any>(organizationId?: string): Promise<T> =>
  api<T>(`${GW}/sync-now`, { method: 'POST', json: organizationId ? { organizationId } : {} });

export const googlePermissions = <T = any>(): Promise<T> => api<T>(`${GW}/permissions`);
export const checkGooglePermissions = <T = any>(): Promise<T> =>
  api<T>(`${GW}/permissions/check`, { method: 'POST' });

/** Every organizational unit. */
export const listGoogleOrgUnits = <T = any>(organizationId: string): Promise<T[]> =>
  apiAll<T>(`${googleOrgUnitsPath(organizationId)}?limit=${PAGE}`);

/** Read the organizational units from Google into Helios again. */
export const syncGoogleOrgUnits = <T = any>(organizationId: string): Promise<T> =>
  api<T>(`${GW}/sync-org-units`, { method: 'POST', json: { organizationId } });

const id = encodeURIComponent;

/** Every person in the last sync (Helios's copy), every page. */
export const listCachedGoogleUsers = <T = any>(organizationId: string): Promise<T[]> =>
  apiAll<T>(`${GW}/cached-users/${id(organizationId)}?limit=${PAGE}`);

/** Every group in Google Workspace, every page. */
export const listGoogleGroups = <T = any>(organizationId: string): Promise<T[]> =>
  apiAll<T>(`${GW}/groups/${id(organizationId)}?limit=${PAGE}`);

/** Every member of a group (its email or id), every page. */
export const listGoogleGroupMembers = <T = any>(groupKey: string, organizationId: string): Promise<T[]> =>
  apiAll<T>(`${GW}/groups/${id(groupKey)}/members?organizationId=${id(organizationId)}&limit=${PAGE}`);

/** Every building, every page. */
export const listGoogleBuildings = <T = any>(organizationId: string): Promise<T[]> =>
  apiAll<T>(`${GW}/resources/buildings/${id(organizationId)}?limit=${PAGE}`);

/** Every calendar resource (rooms, equipment), optionally in one building or of one type. */
export const listGoogleCalendarResources = <T = any>(
  organizationId: string,
  filter: { buildingId?: string; resourceType?: string } = {},
): Promise<T[]> => {
  const query = [`limit=${PAGE}`];
  if (filter.buildingId) query.push(`buildingId=${id(filter.buildingId)}`);
  if (filter.resourceType) query.push(`resourceType=${id(filter.resourceType)}`);
  return apiAll<T>(`${GW}/resources/calendars/${id(organizationId)}?${query.join('&')}`);
};

/** Create a person's account in Google Workspace (201). */
export const createGoogleUser = (body: Record<string, unknown>) =>
  api(`${GW}/users`, { method: 'POST', json: body });

export const createGoogleGroup = <T = any>(body: Record<string, unknown>): Promise<T> =>
  api<T>(`${GW}/groups`, { method: 'POST', json: body });

export const syncGoogleGroups = (organizationId: string) =>
  api(`${GW}/sync-groups`, { method: 'POST', json: { organizationId } });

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
