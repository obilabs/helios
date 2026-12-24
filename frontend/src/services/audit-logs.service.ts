import { api, apiPage, apiPath, authFetch } from '../config/api';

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

/** One page of core's audit_logs.list: newest first, `next_cursor` null on the last page. */
export type AuditLogsResponse = {
  data: AuditLog[];
  next_cursor: string | null;
}

export type AuditLogFilters = {
  action?: string;
  actor_id?: string;
  start_date?: string;
  end_date?: string;
  search?: string;
  actor_type?: ActorType;
  provider_name?: string;
  technician?: string;
  ticket_reference?: string;
  outcome?: ActionResult;
  /** 'open': flagged and not reviewed; 'reviewed': marked reviewed. */
  review?: 'open' | 'reviewed';
  /** Entries per page, 1 to 500. */
  limit?: number;
  /** The next_cursor of the page before. */
  cursor?: string;
}

const FILTER_KEYS: Array<keyof AuditLogFilters> = [
  'action', 'actor_id', 'start_date', 'end_date', 'search', 'actor_type', 'provider_name',
  'technician', 'ticket_reference', 'outcome', 'review', 'limit', 'cursor',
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
    return apiPage<AuditLog>(`/api/v1/organization/audit-logs?${filterQuery(params)}`);
  },

  /** Review state of the given entries (only those with one are returned). */
  async getReviews(ids: string[]): Promise<AuditReview[]> {
    if (ids.length === 0) return [];
    const rows = await api<AuditReview[]>(`/api/v1/organization/audit-logs/reviews?ids=${ids.join(',')}`);
    return Array.isArray(rows) ? rows : [];
  },

  /**
   * Flag an entry, or mark it reviewed. Adds to the entry's review history,
   * never changes the entry. An entry about the caller is reviewed by
   * someone else: the server answers 403 and says so.
   */
  async review(id: string, change: { flagged?: boolean; reviewed?: boolean; note?: string }): Promise<void> {
    // An ApiError carries the server's words (for example the 403 above).
    await api(`/api/v1/organization/audit-logs/${id}/review`, { method: 'PATCH', json: change });
  },

  async exportAuditLogs(params?: Omit<AuditLogFilters, 'limit' | 'cursor'>): Promise<void> {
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
