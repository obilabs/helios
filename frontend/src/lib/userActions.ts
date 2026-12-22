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

export function loadUserStats<T = { total: number; byRole: Record<string, number> }>(): Promise<T> {
  return api<T>(`${USERS_BASE}/stats`);
}

export function changeUserRole<T = Record<string, unknown>>(userId: string, role: string): Promise<T> {
  return api<T>(`${one(userId)}/role`, { method: 'PUT', json: { role } });
}

export interface StatusChange {
  userId: string;
  status: string;
  isActive: boolean;
  reassigned: unknown;
  platforms: unknown[];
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
  emailState: 'sent' | 'queued';
  message: string;
}

export function sendPasswordReset(userId: string): Promise<ResetLinkOutcome> {
  return api<ResetLinkOutcome>(`${one(userId)}/reset-password`, { method: 'POST' });
}

/** Every group the person is in (all pages). */
export function loadUserGroups<T = Record<string, unknown>>(userId: string): Promise<T[]> {
  return apiAll<T>(`${one(userId)}/groups`);
}

/** The person's most recent activity: one page, newest first. */
export async function loadUserActivity<T = Record<string, unknown>>(userId: string, limit = 50): Promise<T[]> {
  return (await apiPage<T>(`${one(userId)}/activity?limit=${limit}`)).data;
}

export interface EmailSettings {
  userId: string;
  email: string;
  forwarding?: unknown;
  vacation?: unknown;
  delegates?: Array<{ email?: string; delegateEmail?: string; verificationStatus?: string }>;
  delegateCount?: number;
  maxDelegates?: number;
}

export function loadEmailSettings(userId: string): Promise<EmailSettings> {
  return api<EmailSettings>(`${one(userId)}/email-settings`);
}

type PartResult = { success: boolean; error?: string };
export interface EmailSettingsResults {
  forwarding?: PartResult;
  vacation?: PartResult;
  delegatesAdded?: Array<{ email: string } & PartResult>;
  delegatesRemoved?: Array<{ email: string } & PartResult>;
}

/** Each part's outcome: a part Google refused is in the results, not thrown. */
export async function saveEmailSettings(userId: string, payload: Record<string, unknown>): Promise<EmailSettingsResults> {
  const data = await api<{ results?: EmailSettingsResults }>(`${one(userId)}/email-settings`, { method: 'POST', json: payload });
  return data?.results ?? {};
}

export interface GoogleLicence {
  productId: string;
  skuId: string;
  skuName: string;
}

export async function loadGoogleLicenses(userId: string): Promise<GoogleLicence[]> {
  const data = await api<{ licenses?: GoogleLicence[] }>(`${one(userId)}/google-license`);
  return data?.licenses ?? [];
}

export function assignGoogleLicense(userId: string, skuId: string): Promise<{ action?: string }> {
  return api<{ action?: string }>(`${one(userId)}/google-license`, { method: 'PUT', json: { skuId } });
}

export function removeGoogleLicense(userId: string, licence: { productId: string; skuId: string }): Promise<unknown> {
  const query = `skuId=${encodeURIComponent(licence.skuId)}&productId=${encodeURIComponent(licence.productId)}`;
  return api(`${one(userId)}/google-license?${query}`, { method: 'DELETE' });
}

export type ReassignPayload =
  | { mode: 'all_to_one'; targetManagerId?: string }
  | { mode: 'individual'; assignments: Array<{ reportId: string; newManagerId: string }> };

export interface ReassignOutcome {
  totalReports: number;
  reassignedCount: number;
  results: unknown[];
  message: string;
}

export function reassignReports(userId: string, payload: ReassignPayload): Promise<ReassignOutcome> {
  return api<ReassignOutcome>(`${one(userId)}/reassign-reports`, { method: 'POST', json: payload });
}
