/**
 * Context a route adds to the audit record of its own request.
 *
 * The audit middleware records every write from the URL and the status code.
 * It cannot know who an action was about when the URL carries no id (an
 * offboarding names the person in the body, by user id). A route calls
 * enrichAuditLog() with the words a person would search for, and the
 * middleware reads them when it writes the row.
 *
 * No imports, on purpose: routes use this without loading the middleware and
 * its database connection.
 */
export interface AuditEnrichment {
  /** Who or what the action was about, as an admin would search for it (an address, a name). */
  targetIdentifier?: string;
  targetType?: string;
  action?: string;
  metadata?: Record<string, any>;
}

export function enrichAuditLog(req: unknown, enrichment: AuditEnrichment): void {
  const r = req as { _auditEnrichment?: AuditEnrichment };
  r._auditEnrichment = { ...r._auditEnrichment, ...enrichment };
}

export function auditEnrichment(req: unknown): AuditEnrichment {
  return (req as { _auditEnrichment?: AuditEnrichment })._auditEnrichment || {};
}
