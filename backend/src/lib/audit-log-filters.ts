/**
 * The audit log's filters, in one place.
 *
 * The audit log page and its CSV export both read `audit_logs_unified` (as
 * `al`). They used to build their WHERE clauses separately and the export
 * skipped the search box, technician and ticket filters, so the file did not
 * match the table on screen. Both now take their conditions from here.
 */
export interface AuditLogFilters {
  action?: unknown;
  userId?: unknown;
  startDate?: unknown;
  endDate?: unknown;
  search?: unknown;
  actorType?: unknown;
  vendorName?: unknown;
  technician?: unknown;
  ticketReference?: unknown;
  result?: unknown;
}

/**
 * SQL conditions (each starting with " AND ") for the filters that are set.
 * Values are appended to `params`, which already holds the earlier parameters
 * (the organization id is $1).
 */
export function auditLogFilterSql(filters: AuditLogFilters, params: unknown[]): string {
  let sql = '';
  const add = (value: unknown, condition: (n: number) => string) => {
    params.push(value);
    sql += ` AND ${condition(params.length)}`;
  };

  if (filters.action) add(filters.action, (n) => `al.action LIKE $${n}`);
  if (filters.userId) add(filters.userId, (n) => `al.user_id = $${n}`);
  if (filters.startDate) add(filters.startDate, (n) => `al.created_at >= $${n}`);
  if (filters.endDate) add(filters.endDate, (n) => `al.created_at <= $${n}`);
  if (filters.search) {
    add(`%${filters.search}%`, (n) => `(al.description ILIKE $${n} OR al.metadata::text ILIKE $${n})`);
  }
  if (filters.actorType) add(filters.actorType, (n) => `al.actor_type = $${n}`);
  if (filters.vendorName) add(`%${filters.vendorName}%`, (n) => `al.vendor_name ILIKE $${n}`);
  if (filters.technician) {
    add(`%${filters.technician}%`, (n) => `(al.vendor_technician_name ILIKE $${n} OR al.vendor_technician_email ILIKE $${n})`);
  }
  if (filters.ticketReference) add(`%${filters.ticketReference}%`, (n) => `al.ticket_reference ILIKE $${n}`);
  if (filters.result) add(filters.result, (n) => `al.result = $${n}`);
  return sql;
}
