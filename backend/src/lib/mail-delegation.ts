/**
 * Adding or removing a mail delegate: one person given, or losing, access to
 * another person's mailbox.
 *
 * It is an audited change (see audited-change.ts): the request is recorded
 * first and the change refused when that fails; the outcome follows. The
 * record names the mailbox and the delegate.
 */
import type { Request } from 'express';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { AuditActions } from '../services/security-audit.service.js';
import { AUDIT_REFUSAL, beginAudit } from './audited-change.js';

export async function changeMailDelegation(
  req: Request,
  change: 'add' | 'remove',
  mailbox: string,
  delegateEmail: string
): Promise<{ success: boolean; error?: string }> {
  const organizationId = req.user?.organizationId as string;

  const audit = await beginAudit(req, {
    action: change === 'add' ? AuditActions.MAIL_DELEGATION_ADD : AuditActions.MAIL_DELEGATION_REMOVE,
    targetType: 'mail_delegation',
    targetIdentifier: `${mailbox}, delegate ${delegateEmail}`,
    changesBefore: { mailbox, delegateEmail },
  });
  if (!audit) return { success: false, error: AUDIT_REFUSAL };

  const result = change === 'add'
    ? await googleWorkspaceService.addGmailDelegate(organizationId, mailbox, delegateEmail)
    : await googleWorkspaceService.removeGmailDelegate(organizationId, mailbox, delegateEmail);

  await audit.done(result.success ? 'success' : 'failure', result.success ? {} : { errorMessage: result.error });
  return result;
}
