/**
 * Adding or removing a mail delegate: one person given, or losing, access to
 * another person's mailbox.
 *
 * It is an audited change (see audited-change.ts): the request is recorded
 * first and the change refused when that fails; the outcome follows. The
 * record names the mailbox and the delegate. A change that Google accepted is
 * also shown on the Security Events page.
 */
import type { Request } from 'express';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { AuditActions } from '../services/security-audit.service.js';
import { activityTracker } from '../services/activity-tracker.service.js';
import { AUDIT_REFUSAL, beginAudit } from './audited-change.js';
import type { GooglePrimaryAddress } from './vendor-account.js';

export async function changeMailDelegation(
  req: Request,
  change: 'add' | 'remove',
  mailbox: GooglePrimaryAddress,
  delegateEmail: string
): Promise<{ success: boolean; error?: string }> {
  const organizationId = req.user?.organizationId as string;

  const audit = await beginAudit(req, {
    action: change === 'add' ? AuditActions.MAIL_DELEGATE_ADD : AuditActions.MAIL_DELEGATE_REMOVE,
    targetType: 'mail_delegation',
    targetIdentifier: `${mailbox}, delegate ${delegateEmail}`,
    changesBefore: { mailbox, delegateEmail },
  });
  if (!audit) return { success: false, error: AUDIT_REFUSAL };

  const result = change === 'add'
    ? await googleWorkspaceService.addGmailDelegate(organizationId, mailbox, delegateEmail)
    : await googleWorkspaceService.removeGmailDelegate(organizationId, mailbox, delegateEmail);

  await audit.done(result.success ? 'success' : 'failure', result.success ? {} : { errorMessage: result.error });

  if (result.success) {
    const actorEmail = req.user?.email || 'unknown';
    await activityTracker.track({
      organizationId,
      actorId: req.user?.userId,
      actorEmail,
      type: change === 'add' ? 'delegation.added' : 'delegation.removed',
      // Adding a delegate gives someone access to another person's mail.
      severity: change === 'add' ? 'warning' : 'info',
      title: change === 'add' ? 'Mail delegation added' : 'Mail delegation removed',
      description: change === 'add'
        ? `${actorEmail} gave ${delegateEmail} access to the mailbox ${mailbox}`
        : `${actorEmail} removed the access ${delegateEmail} had to the mailbox ${mailbox}`,
      metadata: { mailbox, delegateEmail },
    });
  }
  return result;
}
