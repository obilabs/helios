/**
 * How the Audit log page words a row's result.
 *
 * "partial" is its own result: some of what was asked for happened and some did
 * not (an offboarding where one step failed). It used to be folded into
 * "success", so a run with failed steps read Success beside its own error text.
 * An unknown or missing result still reads as Success, as before: older rows
 * from the activity log carry none.
 */
export type AuditResult = 'success' | 'failure' | 'denied' | 'partial';

export interface AuditResultBadge {
  kind: AuditResult;
  label: string;
  className: string;
}

export function auditResultBadge(result: string | null | undefined): AuditResultBadge {
  switch (result) {
    case 'failure':
      return { kind: 'failure', label: 'Failed', className: 'result-failure' };
    case 'denied':
      return { kind: 'denied', label: 'Denied', className: 'result-denied' };
    case 'partial':
      return { kind: 'partial', label: 'Partial', className: 'result-partial' };
    default:
      return { kind: 'success', label: 'Success', className: 'result-success' };
  }
}
