/**
 * The audit log's filters, in one place.
 *
 * The audit log page and its CSV export both read `helios_audit_entries` (as
 * `al`): core's audit_logs with the names read at read time. Both take their
 * conditions from here, so the file always matches the table on screen.
 */
export interface AuditLogFilters {
  action?: unknown;
  /** The actor's id: an account, or the key of an api_key or provider row. */
  actor_id?: unknown;
  start_date?: unknown;
  end_date?: unknown;
  search?: unknown;
  /** Core's actor type: account, api_key, provider or system. */
  actor_type?: unknown;
  /** The provider's name (its key's name). */
  provider_name?: unknown;
  /** The provider's person, as the provider reported them. */
  technician?: unknown;
  ticket_reference?: unknown;
  /** Core's outcome: success, failure, partial or blocked. */
  outcome?: unknown;
  /** 'open': flagged and not reviewed yet; 'reviewed': marked reviewed. */
  review?: unknown;
}

const ACTOR_TYPES = new Set(['account', 'api_key', 'provider', 'system']);
const OUTCOMES = new Set(['success', 'failure', 'partial', 'blocked']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FILTER_KEYS: readonly (keyof AuditLogFilters)[] = [
  'action', 'actor_id', 'start_date', 'end_date', 'search', 'actor_type', 'provider_name',
  'technician', 'ticket_reference', 'outcome', 'review',
];

/**
 * Why the filters cannot be used, or null. Every filter is one string (a
 * repeated query parameter is refused), dates must parse and the review
 * filter must be one of its two words. The answer is a 400, not a failed query.
 */
export function auditLogFilterError(filters: AuditLogFilters): string | null {
  for (const key of FILTER_KEYS) {
    const value = filters[key];
    if (value !== undefined && typeof value !== 'string') return `${key} must be given once, as text`;
  }
  for (const key of ['start_date', 'end_date'] as const) {
    const value = filters[key];
    if (typeof value === 'string' && value !== '' && Number.isNaN(Date.parse(value))) return `${key} is not a date`;
  }
  if (filters.review !== undefined && filters.review !== '' && filters.review !== 'open' && filters.review !== 'reviewed') {
    return "review must be 'open' or 'reviewed'";
  }
  return null;
}

/** LIKE wildcards in a search term are searched for, not used. */
function likeTerm(value: unknown): string {
  return `%${String(value).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * SQL conditions (each starting with " AND ") for the filters that are set.
 * Values are appended to `params`, which already holds the earlier parameters
 * (the organization id is $1). A value outside a filter's list matches nothing.
 */
export function auditLogFilterSql(filters: AuditLogFilters, params: unknown[]): string {
  let sql = '';
  const add = (value: unknown, condition: (n: number) => string) => {
    params.push(value);
    sql += ` AND ${condition(params.length)}`;
  };

  if (filters.action) add(String(filters.action), (n) => `al.action = $${n}`);
  if (filters.actor_id) {
    if (typeof filters.actor_id === 'string' && UUID_RE.test(filters.actor_id)) {
      add(filters.actor_id, (n) => `al.actor_id = $${n}::uuid`);
    } else {
      sql += ' AND false';
    }
  }
  if (filters.start_date) add(filters.start_date, (n) => `al.created_at >= $${n}`);
  if (filters.end_date) add(filters.end_date, (n) => `al.created_at <= $${n}`);
  if (filters.search) {
    add(likeTerm(filters.search), (n) =>
      `(al.action ILIKE $${n} OR al.target_name ILIKE $${n} OR al.actor_name ILIKE $${n}` +
      ` OR al.actor_email ILIKE $${n} OR al.changes_after::text ILIKE $${n})`);
  }
  if (filters.actor_type) {
    if (ACTOR_TYPES.has(String(filters.actor_type))) add(filters.actor_type, (n) => `al.actor_type = $${n}`);
    else sql += ' AND false';
  }
  if (filters.provider_name) add(likeTerm(filters.provider_name), (n) => `al.provider_name ILIKE $${n}`);
  if (filters.technician) {
    add(likeTerm(filters.technician), (n) =>
      `(al.actor_type = 'provider' AND (al.actor_email ILIKE $${n} OR al.changes_after->'_audit'->>'reported_name' ILIKE $${n}))`);
  }
  if (filters.ticket_reference) {
    add(likeTerm(filters.ticket_reference), (n) => `al.changes_after->'_audit'->>'ticket_reference' ILIKE $${n}`);
  }
  if (filters.outcome) {
    if (OUTCOMES.has(String(filters.outcome))) add(filters.outcome, (n) => `al.outcome = $${n}`);
    else sql += ' AND false';
  }
  if (filters.review === 'open') {
    sql += ' AND EXISTS (SELECT 1 FROM helios_audit_review_state r WHERE r.audit_log_id = al.id AND r.flagged AND r.reviewed_at IS NULL)';
  } else if (filters.review === 'reviewed') {
    sql += ' AND EXISTS (SELECT 1 FROM helios_audit_review_state r WHERE r.audit_log_id = al.id AND r.reviewed_at IS NOT NULL)';
  }
  return sql;
}
