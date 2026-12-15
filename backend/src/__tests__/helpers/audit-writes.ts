/**
 * Reads the audit rows a test wrote through a mocked db.query.
 *
 * Every audit row goes through `SELECT helios_audit_write(...)`
 * (services/security-audit.service.ts, AUDIT_WRITE_SQL); this turns each such
 * call back into named fields so a test can assert on them.
 */

export interface AuditWrite {
  organizationId: string | null;
  actorType: string;
  actorId: string | null;
  actorEmail: string | null;
  actorIp: string | null;
  action: string;
  category: string;
  targetType: string | null;
  targetId: string | null;
  targetName: string | null;
  before: Record<string, any> | null;
  after: Record<string, any> | null;
  outcome: string;
  /** The `_audit` fields: request id, user agent, ticket, error, ... */
  context: Record<string, any>;
  flagged: boolean;
}

type Call = readonly unknown[];

const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : (v as any) ?? null);

/** True when a mocked query is an audit write. */
export const isAuditWrite = (text: unknown): boolean =>
  typeof text === 'string' && text.includes('helios_audit_write(');

export function auditWrites(calls: readonly Call[]): AuditWrite[] {
  return calls
    .filter((c) => isAuditWrite(c[0]))
    .map((c) => {
      const p = (c[1] ?? []) as unknown[];
      return {
        organizationId: p[0] as string | null,
        actorType: p[1] as string,
        actorId: p[2] as string | null,
        actorEmail: p[3] as string | null,
        actorIp: p[4] as string | null,
        action: p[5] as string,
        category: p[6] as string,
        targetType: p[7] as string | null,
        targetId: p[8] as string | null,
        targetName: p[9] as string | null,
        before: json(p[10]),
        after: json(p[11]),
        outcome: p[12] as string,
        context: json(p[13]) ?? {},
        flagged: p[14] === true,
      };
    });
}

/** The audit rows with this action. */
export const auditWritesFor = (calls: readonly Call[], action: string | RegExp): AuditWrite[] =>
  auditWrites(calls).filter((w) => (typeof action === 'string' ? w.action === action : action.test(w.action)));
