/**
 * The offboarding settings Helios stores but does not carry out. The server
 * refuses to turn one on and records it as skipped in a run that has it
 * (backend/src/lib/offboarding-not-carried-out.ts, the same list). On screen
 * they stay visible: one that is set can be cleared, none can be newly set.
 */
import type { AccountAction, DriveAction, EmailAction, OffboardingTemplateFields } from './lifecycleTemplates';

export const UNAVAILABLE_DRIVE_ACTIONS: ReadonlySet<DriveAction> = new Set<DriveAction>(['archive', 'delete']);
export const UNAVAILABLE_EMAIL_ACTIONS: ReadonlySet<EmailAction> = new Set<EmailAction>(['archive']);
export const UNAVAILABLE_ACCOUNT_ACTIONS: ReadonlySet<AccountAction> = new Set<AccountAction>(['suspend_on_last_day']);

/** The boxes, off: what a copy of a template starts with. */
export const SETTINGS_OFF = {
  email_forward_duration_days: null,
  set_offboarding_signature: false,
  remove_from_shared_drives: false,
  revoke_app_passwords: false,
  wipe_mobile_devices: false,
  wipe_requires_confirmation: false,
  delete_account: false,
  notify_manager: false,
  notify_it_admin: false,
  notify_hr: false,
  notification_email_addresses: [],
} satisfies Partial<OffboardingTemplateFields>;

type Settings = Partial<Record<keyof OffboardingTemplateFields, unknown>>;

/**
 * Why these settings cannot go together, or null: a Vault hold and deleting the
 * account now, which the server refuses too (backend/src/lib/offboarding-keeps-data.ts).
 */
export function cannotCombine(settings: object): string | null {
  const s = settings as Record<string, unknown>;
  return s.preserve_with_vault === true && s.delete_account === true && s.delete_immediately === true
    ? 'A Vault hold and deleting the account now cannot be combined: Google does not delete an account that is on hold, and a hold keeps nothing of a deleted account. To keep the data on hold, suspend the account and do not delete it. To delete the account, turn the hold off and transfer the files first.'
    : null;
}

/** What a template asks for that will not be done, in words. */
export function notCarriedOut(t: Settings): string[] {
  const forwards = t.email_action === 'forward_manager' || t.email_action === 'forward_user';
  const addresses = Array.isArray(t.notification_email_addresses) ? t.notification_email_addresses : [];
  return [
    t.drive_action === 'archive' && 'archive the Drive files',
    t.drive_action === 'delete' && 'delete the Drive files after a number of days',
    t.email_action === 'archive' && 'archive the mailbox',
    forwards && !!t.email_forward_duration_days && 'stop forwarding after a number of days',
    t.set_offboarding_signature && 'set an offboarding signature',
    t.remove_from_shared_drives && 'remove from Shared Drives',
    t.revoke_app_passwords && 'revoke app passwords',
    t.wipe_mobile_devices && 'wipe mobile devices',
    t.account_action === 'suspend_on_last_day' && 'suspend on the last day',
    t.delete_account && 'delete the account after a number of days',
    (t.notify_manager || t.notify_it_admin || t.notify_hr || addresses.length > 0) && 'send notification email',
  ].filter((s): s is string => typeof s === 'string');
}
