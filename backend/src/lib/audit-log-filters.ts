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
  actorId?: unknown;
  startDate?: unknown;
  endDate?: unknown;
  search?: unknown;
  /** Core's actor type: account, api_key, provider or system. */
  actorType?: unknown;
  /** The provider's name (its key's name). */
  providerName?: unknown;
  /** The provider's person, as the provider reported them. */
  technician?: unknown;
  ticketReference?: unknown;
  /** Core's outcome: success, failure, partial or blocked. */
  outcome?: unknown;
  /** 'open': flagged and not reviewed yet; 'reviewed': marked reviewed. */
  review?: unknown;
}

const ACTOR_TYPES = new Set(['account', 'api_key', 'provider', 'system']);
const OUTCOMES = new Set(['success', 'failure', 'partial', 'blocked']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  if (filters.actorId) {
    if (typeof filters.actorId === 'string' && UUID_RE.test(filters.actorId)) {
      add(filters.actorId, (n) => `al.actor_id = $${n}::uuid`);
    } else {
      sql += ' AND false';
    }
  }
  if (filters.startDate) add(filters.startDate, (n) => `al.created_at >= $${n}`);
  if (filters.endDate) add(filters.endDate, (n) => `al.created_at <= $${n}`);
  if (filters.search) {
    add(likeTerm(filters.search), (n) =>
      `(al.action ILIKE $${n} OR al.target_name ILIKE $${n} OR al.actor_name ILIKE $${n}` +
      ` OR al.actor_email ILIKE $${n} OR al.changes_after::text ILIKE $${n})`);
  }
  if (filters.actorType) {
    if (ACTOR_TYPES.has(String(filters.actorType))) add(filters.actorType, (n) => `al.actor_type = $${n}`);
    else sql += ' AND false';
  }
  if (filters.providerName) add(likeTerm(filters.providerName), (n) => `al.provider_name ILIKE $${n}`);
  if (filters.technician) {
    add(likeTerm(filters.technician), (n) =>
      `(al.actor_type = 'provider' AND (al.actor_email ILIKE $${n} OR al.changes_after->'_audit'->>'reported_name' ILIKE $${n}))`);
  }
  if (filters.ticketReference) {
    add(likeTerm(filters.ticketReference), (n) => `al.changes_after->'_audit'->>'ticket_reference' ILIKE $${n}`);
  }
  if (filters.outcome) {
    if (OUTCOMES.has(String(filters.outcome))) add(filters.outcome, (n) => `al.outcome = $${n}`);
    else sql += ' AND false';
  }
  if (filters.review === 'open') {
    sql += ' AND EXISTS (SELECT 1 FROM helios_audit_reviews r WHERE r.audit_log_id = al.id AND r.flagged AND r.reviewed_at IS NULL)';
  } else if (filters.review === 'reviewed') {
    sql += ' AND EXISTS (SELECT 1 FROM helios_audit_reviews r WHERE r.audit_log_id = al.id AND r.reviewed_at IS NOT NULL)';
  }
  return sql;
}
