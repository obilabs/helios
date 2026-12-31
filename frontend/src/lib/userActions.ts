import { api, apiAll, apiPage, ApiError } from '../config/api';
import { PEOPLE_PATH } from '../config/apiPaths';
import { peopleTabQuery, type PeopleTab } from './peopleTabs';

/**
 * Calls to the /organization/users routes Helios serves itself, which answer
 * in @obilabs/core's shapes: `{ data }`, lists as `{ data, next_cursor }`, a
 * refusal as `{ error: { code, message } }` (api() throws an ApiError with
 * the message). The guard and target-rule refusals keep their own body;
 * api() reads that too.
 */
export const USERS_BASE = PEOPLE_PATH;

const one = (userId: string) => `${USERS_BASE}/${encodeURIComponent(userId)}`;

/** People of one Users tab who are not deleted. A refused count is 0, except a lapsed session. */
export async function loadUserCount(tab: PeopleTab): Promise<number> {
  try {
    const data = await api<{ count: number }>(`${USERS_BASE}/count?${new URLSearchParams(peopleTabQuery(tab))}`);
    return Number(data?.count) || 0;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) throw new Error('Session expired. Please log in again.');
    return 0;
  }
}

export interface UserStats {
  total: number;
  /** People holding each built-in role (lib/userRoles.ts BUILT_IN_ROLES). */
  by_role: Record<string, number>;
}

export function loadUserStats(): Promise<UserStats> {
  return api<UserStats>(`${USERS_BASE}/stats`);
}

export function changeUserRole<T = Record<string, unknown>>(userId: string, role: string): Promise<T> {
  return api<T>(`${one(userId)}/role`, { method: 'PUT', json: { role } });
}

export interface StatusChange {
  person_id: string;
  status: string;
  is_active: boolean;
  reassigned: unknown;
  platforms: unknown[];
  /** The offboardings under way that making the person active stopped (ids of scheduled actions). */
  cancelled_offboardings: string[];
  /** Whether it stopped any, one asked for at once included. */
  offboarding_cancelled: boolean;
  /** Whether one had already sent the deletion of an account, which cannot be stopped. */
  offboarding_deletion_sent?: boolean;
  /** The offboardings that are planned for later and stay, the next one first. */
  planned_offboardings: Array<{ id: string; scheduled_for: string }>;
}

/** What to tell the admin who made people active about their offboardings: the ones stopped, and the ones still planned. */
export function offboardingsNote(changes: StatusChange[]): string | null {
  const one = changes.length === 1;
  const stopped = changes.filter((c) => c.offboarding_cancelled).length;
  const sent = changes.filter((c) => c.offboarding_deletion_sent).length;
  const planned = changes.filter((c) => c.planned_offboardings?.length > 0);
  const next = planned.map((c) => c.planned_offboardings[0].scheduled_for).sort()[0];
  const notes = [
    stopped > 0 && `The offboarding that was under way for ${one ? 'this person' : `${stopped} of them`} was cancelled.`,
    sent > 0 && `An offboarding had already sent the deletion of an account of ${one ? 'this person' : `${sent} of them`}, which cannot be stopped.`,
    planned.length > 0 && `An offboarding of ${one ? 'this person' : `${planned.length} of them`} is still planned${one ? '' : ', the first'} for `
      + `${new Date(next).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}. If they are to stay, cancel it under Scheduled Actions.`,
  ].filter(Boolean);
  return notes.length > 0 ? notes.join(' ') : null;
}

/**
 * Active, staged or suspended. A blocked account answers 409 with code
 * `account_blocked` until it is sent again with `unblock`.
 */
export function changeUserStatus(userId: string, status: string, options: { unblock?: boolean } = {}): Promise<StatusChange> {
  const json = options.unblock ? { status, unblock: true } : { status };
  return api<StatusChange>(`${one(userId)}/status`, { method: 'PATCH', json });
}

export interface ResetLinkOutcome {
  /** `queued`: not sent yet; the outgoing queue keeps trying (Settings > Email). */
  email_state: 'sent' | 'queued';
  message: string;
}

export function sendPasswordReset(userId: string): Promise<ResetLinkOutcome> {
  return api<ResetLinkOutcome>(`${one(userId)}/reset-password`, { method: 'POST' });
}

/** Every group the person is in (all pages). */
export function loadUserGroups<T = Record<string, unknown>>(userId: string): Promise<T[]> {
  return apiAll<T>(`${one(userId)}/groups`);
}

/** One row of GET /organization/users/:id/activity. */
export interface PersonActivity {
  id: string;
  action: string | null;
  title: string | null;
  description: string | null;
  severity: string | null;
  metadata: unknown;
  ip_address: string | null;
  timestamp: string;
  actor_email: string | null;
  actor_name: string | null;
  actor_first_name: string | null;
  actor_last_name: string | null;
}

/** The person's most recent activity: one page, newest first. */
export async function loadUserActivity(userId: string, limit = 50): Promise<PersonActivity[]> {
  return (await apiPage<PersonActivity>(`${one(userId)}/activity?limit=${limit}`)).data;
}

export interface EmailSettings {
  person_id: string;
  email: string;
  forwarding?: unknown;
  vacation?: unknown;
  delegates?: Array<{ email: string; verification_status?: string }>;
  delegate_count?: number;
  max_delegates?: number;
}

export function loadEmailSettings(userId: string): Promise<EmailSettings> {
  return api<EmailSettings>(`${one(userId)}/email-settings`);
}

type PartResult = { success: boolean; error?: string };
export interface EmailSettingsResults {
  forwarding?: PartResult;
  vacation?: PartResult;
  delegates_added?: Array<{ email: string } & PartResult>;
  delegates_removed?: Array<{ email: string } & PartResult>;
}

/** The parts of a person's Gmail settings a save changes; only what is sent is changed. */
export interface EmailSettingsChange {
  forwarding?: { enabled: boolean; forward_to?: string; disposition?: string };
  vacation?: { enabled: boolean; subject?: string; message?: string };
  add_delegates?: string[];
  remove_delegates?: string[];
}

/** Each part's outcome: a part Google refused is in the results, not thrown. */
export async function saveEmailSettings(userId: string, payload: EmailSettingsChange): Promise<EmailSettingsResults> {
  const data = await api<{ results?: EmailSettingsResults }>(`${one(userId)}/email-settings`, { method: 'POST', json: payload });
  return data?.results ?? {};
}

export interface GoogleLicence {
  product_id: string;
  sku_id: string;
  sku_name: string;
}

export async function loadGoogleLicenses(userId: string): Promise<GoogleLicence[]> {
  const data = await api<{ licenses?: GoogleLicence[] }>(`${one(userId)}/google-license`);
  return data?.licenses ?? [];
}

/** What PUT /organization/users/:id/google-license takes. */
export interface LicenceChoice {
  sku_id: string;
  product_id?: string;
}

export function assignGoogleLicense(userId: string, skuId: string): Promise<{ action?: string }> {
  return api<{ action?: string }>(`${one(userId)}/google-license`, { method: 'PUT', json: { sku_id: skuId } satisfies LicenceChoice });
}

export function removeGoogleLicense(userId: string, licence: { product_id: string; sku_id: string }): Promise<unknown> {
  const query = `sku_id=${encodeURIComponent(licence.sku_id)}&product_id=${encodeURIComponent(licence.product_id)}`;
  return api(`${one(userId)}/google-license?${query}`, { method: 'DELETE' });
}

export type ReassignPayload =
  | { mode: 'all_to_one'; target_manager_id: string }
  | { mode: 'individual'; assignments: Array<{ report_id: string; new_manager_id: string }> };

export interface ReassignOutcome {
  total_reports: number;
  reassigned_count: number;
  results: unknown[];
  message: string;
}

export function reassignReports(userId: string, payload: ReassignPayload): Promise<ReassignOutcome> {
  return api<ReassignOutcome>(`${one(userId)}/reassign-reports`, { method: 'POST', json: payload });
}
