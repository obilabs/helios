import type { Organization } from '@obilabs/core';
import { api } from '../config/api';

/**
 * Reads of the organization and settings routes, which answer in
 * @obilabs/core's shapes: `{ data }` on success, `{ error: { code, message } }`
 * on a refusal (api() throws an ApiError carrying the message).
 */
export const ORGANIZATION_BASE = '/api/v1/organization';

/** The signed-in session's organization: core's organization item (organization.get). */
export function loadOrganization(): Promise<Organization> {
  return api<Organization>(`${ORGANIZATION_BASE}/current`);
}

export type DeletionDefault = 'keep' | 'suspend' | 'delete';

/** Which system wins for each profile field the sync compares. */
export type FieldOwnership = Record<
  'job_title' | 'department' | 'manager' | 'mobile_phone' | 'work_phone' | 'location', // vocabulary-allow: job_title is the ownership field's own name
  'google' | 'helios'
>;

export interface SyncSettings {
  interval_seconds: number;
  auto_sync_enabled: boolean;
  deletion_default: DeletionDefault;
  field_ownership?: Partial<FieldOwnership>;
}

/**
 * What the server answers. While `needs_saving` is true the stored settings could
 * not be read in full: every setting is null and only a save of all of them is taken.
 */
export type SyncSettingsReply =
  | (SyncSettings & { needs_saving: false })
  | ({ [K in keyof Required<SyncSettings>]: null } & { needs_saving: true });

export function loadSyncSettings(): Promise<SyncSettingsReply> {
  return api<SyncSettingsReply>(`${ORGANIZATION_BASE}/sync-settings`);
}

/**
 * The deletion default the server answered. When it answered none (the settings need
 * saving again, or could not be loaded) nothing is assumed: 'keep' changes nothing in Google.
 */
export function deletionDefaultOf(settings: { deletion_default?: DeletionDefault | null } | null | undefined): DeletionDefault {
  const v = settings?.deletion_default;
  return v === 'keep' || v === 'suspend' || v === 'delete' ? v : 'keep';
}

export interface LicenseLimits {
  google: number | null;
  microsoft: number | null;
}

export function loadLicenseLimits(): Promise<LicenseLimits> {
  return api<LicenseLimits>(`${ORGANIZATION_BASE}/license-limits`);
}

/** What adding or removing a mail delegate sends. */
export interface DelegationChange {
  mailbox: string;
  delegate_email: string;
}

export interface DelegationList {
  delegations: Array<{ mailbox: string; delegates: Array<{ email: string; verification_status: string }> }>;
  /** The mailboxes whose delegates were read. */
  mailboxes_checked: number;
  /** The mailboxes that could not be read, and why. */
  errors?: Array<{ mailbox: string; error: string }>;
}

export function loadDelegations(): Promise<DelegationList> {
  return api<DelegationList>(`${ORGANIZATION_BASE}/delegations`);
}

export function loadAdmins<T = Record<string, unknown>>(): Promise<T[]> {
  return api<T[]>(`${ORGANIZATION_BASE}/admins`);
}
