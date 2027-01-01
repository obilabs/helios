/**
 * The Microsoft 365 routes, the licence overview and workspaces, on core's
 * reply shapes: `{ data }`, `{ data, next_cursor }` and
 * `{ error: { code, message } }` (read by `api()`, which throws ApiError on a
 * refusal). The one place the screens call them.
 */
import { api, apiAll } from '../config/api';
import {
  LICENSES_PATH,
  MICROSOFT_CONNECT_PATH,
  MICROSOFT_GROUPS_PATH,
  MICROSOFT_MIGRATION_PLAN_PATH,
  MICROSOFT_MIGRATION_PROVISION_PATH,
  MICROSOFT_MIGRATION_STATUS_PATH,
  MICROSOFT_STATUS_PATH,
  MICROSOFT_SYNC_PATH,
  MICROSOFT_TEST_PATH,
  MICROSOFT_USERS_PATH,
  WORKSPACES_PATH,
  licenseUsersPath,
  microsoftGroupMemberPath,
  microsoftGroupMembersPath,
  microsoftGroupPath,
} from '../config/apiPaths';

const PAGE = 500;

// ---- Connection ----

export interface MicrosoftStatus {
  is_configured: boolean;
  is_active: boolean;
  sync_status: string;
  last_sync_at: string | null;
  sync_error?: string | null;
  stats: { users: number; groups: number; licenses: number };
}

export const microsoftStatus = (): Promise<MicrosoftStatus> => api<MicrosoftStatus>(MICROSOFT_STATUS_PATH);

/** `microsoft_tenant_id` is Microsoft's Directory (tenant) ID. */
export interface MicrosoftCredentials { microsoft_tenant_id: string; client_id: string; client_secret: string }

/** Test credentials without saving them; a refusal throws (400 `connection_failed`, the reason for people). */
export const testMicrosoftConnection = (creds: MicrosoftCredentials): Promise<{ message: string; details?: { display_name?: string; missing_permissions?: string[] } }> =>
  api(MICROSOFT_TEST_PATH, { method: 'POST', json: creds });

/** Save the credentials and start the first sync. */
export const connectMicrosoft = (creds: MicrosoftCredentials) =>
  api(MICROSOFT_CONNECT_PATH, { method: 'POST', json: creds });

/** Start a sync; it runs in the background (`{ started: true }`). */
export const startMicrosoftSync = () => api<{ started: boolean }>(MICROSOFT_SYNC_PATH, { method: 'POST' });

// ---- Helios's copy of the tenant ----

/** A Microsoft 365 user as the last sync stored it. */
export interface MicrosoftUserRow {
  id: string;
  ms_id: string;
  upn: string | null;
  display_name: string | null;
  email: string | null;
  job_title_name?: string | null;
  [field: string]: unknown;
}

/** A Microsoft 365 group as the last sync stored it. */
export interface MicrosoftGroupRow {
  id: string;
  ms_id: string;
  display_name: string;
  description: string | null;
  mail: string | null;
  group_types: string[] | null;
  member_count: number | string | null;
  last_sync_at: string | null;
  [field: string]: unknown;
}

/** A group with the members Helios knows of. */
export interface MicrosoftGroupDetail extends MicrosoftGroupRow {
  members: Array<Pick<MicrosoftUserRow, 'id' | 'display_name' | 'email'> & { job_title_name?: string | null }>;
}

/** Every Microsoft 365 user in the last sync, every page. */
export const listMicrosoftUsers = (): Promise<MicrosoftUserRow[]> =>
  apiAll<MicrosoftUserRow>(`${MICROSOFT_USERS_PATH}?limit=${PAGE}`);

/** Every Microsoft 365 group in the last sync, every page. */
export const listMicrosoftGroups = (): Promise<MicrosoftGroupRow[]> =>
  apiAll<MicrosoftGroupRow>(`${MICROSOFT_GROUPS_PATH}?limit=${PAGE}`);

/** One group with its members. */
export const microsoftGroup = (id: string): Promise<MicrosoftGroupDetail> =>
  api<MicrosoftGroupDetail>(microsoftGroupPath(id));

/** The fields of a group Helios sets in Microsoft 365. */
export interface MicrosoftGroupChanges {
  display_name?: string;
  description?: string | null;
  mail_nickname?: string;
}

export interface NewMicrosoftGroup extends MicrosoftGroupChanges {
  display_name: string;
  security_enabled?: boolean;
  mail_enabled?: boolean;
  group_types?: string[];
}

/** The group Microsoft created; `ms_id` is Microsoft's id for it. */
export interface CreatedMicrosoftGroup { ms_id: string; display_name: string; mail: string | null }

export const createMicrosoftGroup = (body: NewMicrosoftGroup): Promise<CreatedMicrosoftGroup> =>
  api<CreatedMicrosoftGroup>(MICROSOFT_GROUPS_PATH, { method: 'POST', json: body });

export const updateMicrosoftGroup = (id: string, body: MicrosoftGroupChanges) =>
  api(microsoftGroupPath(id), { method: 'PATCH', json: body });

export const deleteMicrosoftGroup = (id: string) => api(microsoftGroupPath(id), { method: 'DELETE' });

export const addMicrosoftGroupMember = (groupId: string, accountId: string) =>
  api(microsoftGroupMembersPath(groupId), { method: 'POST', json: { microsoft_account_id: accountId } });

export const removeMicrosoftGroupMember = (groupId: string, accountId: string) =>
  api(microsoftGroupMemberPath(groupId, accountId), { method: 'DELETE' });

// ---- Migration to Google Workspace ----

/** Where one Microsoft 365 mailbox goes. */
export interface MigrationTarget {
  source_microsoft_365_id: string;
  source_upn: string | null;
  source_email: string;
  source_name: string;
  target_google_email: string | null;
  target_exists: boolean;
  transfer: { mail: boolean; drive: boolean; calendar: boolean; contacts: boolean };
  destination_type: 'mailbox' | 'group' | 'delegated';
  status: 'unmapped' | 'ready';
}

export interface MigrationPlan {
  organization_id: string;
  generated_at: string;
  targets: MigrationTarget[];
}

export interface MigrationPlanValidation {
  ok: boolean;
  unmapped: string[];
  missing_destination: string[];
  ready_count: number;
}

export interface MigrationPlanReply {
  plan: MigrationPlan;
  validation: MigrationPlanValidation;
  /**
   * A plan is saved, but an earlier version of Helios saved it and it can no
   * longer be read: `plan` is a fresh default until one is saved again.
   */
  saved_plan_outdated: boolean;
}

export interface MigrationProvisionResult {
  execute: boolean;
  created: number;
  would_create: number;
  results: Array<{ source: string; target?: string; action: string; error?: string }>;
}

export interface MigrationUserProgress {
  user: string;
  execution_id: string | null;
  total: number;
  failures: number;
  by_name: Record<string, number>;
  first_activity?: string;
  last_activity?: string;
}

export interface MigrationFailure {
  timestamp?: string;
  execution_id?: string;
  user?: string;
  source?: string;
  target?: string;
  reason?: string;
}

/** What Google's Data Migration service reports. */
export interface MigrationStatus {
  /** The window the server actually searched, in days. */
  window_days?: number;
  summary?: {
    total: number;
    failures: number;
    by_name: Record<string, number>;
    window_start: string;
    window_end: string;
    pages_fetched?: number;
    truncated?: boolean;
  };
  failures?: MigrationFailure[];
  by_user?: MigrationUserProgress[];
}

export const migrationPlan = (): Promise<MigrationPlanReply> => api<MigrationPlanReply>(MICROSOFT_MIGRATION_PLAN_PATH);
export const saveMigrationPlan = (plan: MigrationPlan): Promise<Pick<MigrationPlanReply, 'plan' | 'validation'>> =>
  api<Pick<MigrationPlanReply, 'plan' | 'validation'>>(MICROSOFT_MIGRATION_PLAN_PATH, { method: 'PUT', json: { plan } });
export const migrationStatus = (): Promise<MigrationStatus> => api<MigrationStatus>(MICROSOFT_MIGRATION_STATUS_PATH);
/** A dry run unless `execute`. */
export const provisionMigration = (execute: boolean): Promise<MigrationProvisionResult> =>
  api<MigrationProvisionResult>(`${MICROSOFT_MIGRATION_PROVISION_PATH}${execute ? '?execute=true' : ''}`, { method: 'POST' });

// ---- Licences (Google Workspace and Microsoft 365) ----

/**
 * One licence in the overview: what Google Workspace or Microsoft 365 reports
 * for the tenant (`platform_licenses`), as the last sync stored it. Seat
 * fields are null when the vendor does not report them.
 */
export interface LicenseRow {
  id: string;
  source: 'google_workspace' | 'microsoft_365';
  /** The vendor's product ID: Microsoft skuId, or `productId/skuId` for Google. */
  external_id: string;
  name: string;
  sku_code: string | null;
  seat_unit: string;
  seat_count: number | null;
  seats_assigned: number | null;
  seats_available: number | null;
  /** The day (YYYY-MM-DD) `seat_count` is for, when it is for a past day (Google's usage report). */
  seat_count_reported_on: string | null;
  last_synced_at: string;
  features: string[];
}

/** How the last licence sync from Google went. */
export interface GoogleLicensesSync {
  status: 'never' | 'completed' | 'partial' | 'failed';
  last_synced_at: string | null;
  /** What was not read, for people. */
  error: string | null;
}

export interface LicenseOverview {
  licenses: LicenseRow[];
  summary: { total: number; google_workspace: number; microsoft_365: number };
  /** Null when Google Workspace is not connected. */
  google_workspace_sync: GoogleLicensesSync | null;
}

/**
 * The Google licences a person can be given, for a picker: the SKU (the part
 * of `external_id` after the product) and the licence's name.
 */
export function googleLicenseChoices(licenses: LicenseRow[]): Array<{ skuId: string; displayName: string }> {
  const choices: Array<{ skuId: string; displayName: string }> = [];
  for (const license of licenses) {
    if (license.source !== 'google_workspace') continue;
    const skuId = license.external_id.split('/')[1];
    if (skuId) choices.push({ skuId, displayName: license.name });
  }
  return choices;
}

/** Every licence across the connected platforms, with counts per platform. */
export const licenseOverview = (): Promise<LicenseOverview> => api<LicenseOverview>(LICENSES_PATH);

/** Everyone holding a Google licence, every page. */
export const listLicenseUsers = (productId: string, skuId: string): Promise<Array<{ email: string }>> =>
  apiAll<{ email: string }>(`${licenseUsersPath(productId, skuId)}?limit=${PAGE}`);

// ---- Workspaces ----

/** Every active workspace, every page. */
export const listWorkspaces = <T = unknown>(): Promise<T[]> => apiAll<T>(`${WORKSPACES_PATH}?limit=${PAGE}`);
