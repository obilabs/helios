import { apiPath, authFetch } from '../config/api';

/** Core's audit actor types (@obilabs/core). */
export type ActorType = 'account' | 'api_key' | 'provider' | 'system';
/** Core's audit outcomes. */
export type ActionResult = 'success' | 'failure' | 'partial' | 'blocked';

/**
 * One audit entry: core's audit log item (@obilabs/core `auditLog`).
 * actor_name and actor_email are read at read time: an erased person reads
 * "Deleted user" and has no email.
 */
export type AuditLog = {
  id: string;
  actor_type: ActorType;
  actor_id: string | null;
  actor_name: string;
  actor_email: string | null;
  actor_ip: string | null;
  provider_name: string | null;
  action: string;
  action_category: string | null;
  target_type: string | null;
  target_id: string | null;
  target_name: string | null;
  changes_before: Record<string, unknown> | null;
  changes_after: (Record<string, unknown> & { _audit?: Record<string, unknown> }) | null;
  changed_fields: string[] | null;
  outcome: ActionResult;
  created_at: string;
  chain_seq: number;
  previous_hash: string | null;
  record_hash: string;
}

/** An entry's review state (Helios side table; the entry never changes). */
export type AuditReview = {
  audit_log_id: string;
  flagged: boolean;
  reviewed_at: string | null;
  reviewed_by: string | null;
  reviewed_by_name: string | null;
  note: string | null;
}

export type AuditLogsResponse = {
  success: boolean;
  data: AuditLog[];
}

export type AuditLogFilters = {
  action?: string;
  actorId?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
  actorType?: ActorType;
  providerName?: string;
  technician?: string;
  ticketReference?: string;
  outcome?: ActionResult;
  /** 'open': flagged and not reviewed; 'reviewed': marked reviewed. */
  review?: 'open' | 'reviewed';
  limit?: number;
  offset?: number;
}

const FILTER_KEYS: Array<keyof AuditLogFilters> = [
  'action', 'actorId', 'startDate', 'endDate', 'search', 'actorType', 'providerName',
  'technician', 'ticketReference', 'outcome', 'review', 'limit', 'offset',
];

function filterQuery(params?: AuditLogFilters): string {
  const query = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    const value = params?.[key];
    if (value !== undefined && value !== null && value !== '') query.append(key, String(value));
  }
  return query.toString();
}

export const auditLogsService = {
  async getAuditLogs(params?: AuditLogFilters): Promise<AuditLogsResponse> {
    const response = await authFetch(apiPath(`/organization/audit-logs?${filterQuery(params)}`));
    if (!response.ok) {
      throw new Error('Failed to fetch audit logs');
    }
    return response.json();
  },

  /** Review state of the given entries (only those with one are returned). */
  async getReviews(ids: string[]): Promise<AuditReview[]> {
    if (ids.length === 0) return [];
    const response = await authFetch(apiPath(`/organization/audit-logs/reviews?ids=${ids.join(',')}`));
    if (!response.ok) {
      throw new Error('Failed to fetch audit reviews');
    }
    const body = await response.json();
    return Array.isArray(body?.data) ? body.data : [];
  },

  /**
   * Flag an entry, or mark it reviewed. Adds to the entry's review history,
   * never changes the entry. An entry about the caller is reviewed by
   * someone else: the server answers 403 and says so.
   */
  async review(id: string, change: { flagged?: boolean; reviewed?: boolean; note?: string }): Promise<void> {
    const response = await authFetch(apiPath(`/organization/audit-logs/${id}/review`), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(typeof body?.error === 'string' ? body.error : 'Failed to save the review');
    }
  },

  async exportAuditLogs(params?: Omit<AuditLogFilters, 'limit' | 'offset'>): Promise<void> {
    const response = await authFetch(apiPath(`/organization/audit-logs/export?${filterQuery(params)}`));

    if (!response.ok) {
      throw new Error('Failed to export audit logs');
    }

    // Download the CSV file
    const blob = await response.blob();
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `audit-logs-${new Date().toISOString().split('T')[0]}.csv`;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(url);
    document.body.removeChild(a);
  },
};
