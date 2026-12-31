/**
 * What an offboarding keeps before an account is deleted, in one place.
 *
 * A run asked to delete the account at once does so only when every step in
 * `stepsThatKeepData` is confirmed; anything else (failed, skipped, partly
 * done, still running) leaves the account in place, at Google and at Microsoft
 * (services/user-offboarding.service.ts). A step that keeps data and is added
 * to a run is added here too.
 */

type Settings = Record<string, any>;

/** The steps of these settings that keep something the account holds. */
export function stepsThatKeepData(settings: object): string[] {
  const s = settings as Settings;
  const steps: [asked: boolean, step: string][] = [
    // Transfer, archive, and "delete the files after N days": each keeps them for longer than the account.
    [!!s.drive_action && s.drive_action !== 'keep', 'transfer_drive_files'],
    [!!s.calendar_transfer_meeting_ownership, 'transfer_calendar_events'],
    [s.email_action === 'archive', 'archive_mailbox'],
    // The group on the released address takes the mail once the account is gone.
    [!!s.email_release_address && (s.email_release_group_enabled ?? true), 'release_address'],
    [!!s.preserve_with_vault, HOLD_STEP],
  ];
  return steps.filter(([asked]) => asked).map(([, step]) => step);
}

/** Whether these settings ask for something only a transfer at Google does. */
export const asksForTransfer = (settings: object): boolean =>
  stepsThatKeepData(settings).some((step) => step === 'transfer_drive_files' || step === 'transfer_calendar_events');

export const HOLD_STEP = 'preserve_vault';

/** Whether the account is deleted in this run, not after a number of days. */
export const deletesNow = (settings: object): boolean => {
  const s = settings as Settings;
  return s.delete_account === true && s.delete_immediately === true;
};

/**
 * A Vault hold and "delete now" cannot both be had: Google documents that an
 * account on hold cannot be deleted, and that a hold keeps nothing of an
 * account that is.
 */
export const holdsAndDeletes = (settings: object): boolean =>
  (settings as Settings).preserve_with_vault === true && deletesNow(settings);

export const HOLD_OR_DELETE =
  'A Vault hold (preserve_with_vault) and deleting the account now (delete_account with delete_immediately) cannot be combined: ' +
  'Google does not delete an account that is on hold, and a hold keeps nothing of a deleted account. ' +
  'To keep the data on hold, suspend the account and do not delete it. To delete the account, turn the hold off and transfer the files first.';

/** Where the admin follows a transfer: in Helios, as every way to finish named here. */
export const followTransfer = (transferId?: unknown): string =>
  `Follow it in the Developer Console in Helios with "${transferId ? `gw transfer status ${transferId}` : 'gw transfer list'}"`;

/** How the admin deletes an account that was held back. Deleting a person in Helios does nothing at Microsoft; the command deletes at both. */
export const finishDeletion = (email: string, hasMicrosoft: boolean): string => (hasMicrosoft
  ? `run "gw offboard ${email} --delete" in the Developer Console in Helios`
  : 'delete the person in Helios with "Delete in Google"');

/** How long Google has to list an account's transfers. Short: MTP waits 30 seconds for its reply, and a list that was not read holds the deletion back. */
export const TRANSFER_LIST_MS = 5_000;

/**
 * Whether a transfer, as Google lists it, may still be moving files. It is over
 * when Google says that it is completed or failed, as a whole and for each
 * application; one that says nothing of its applications is over only when it failed.
 */
export function mayStillMove(transfer: any): boolean {
  const over = (status: unknown, ...as: string[]) => typeof status === 'string' && as.includes(status.toLowerCase());
  const parts: any[] = Array.isArray(transfer?.applicationDataTransfers) ? transfer.applicationDataTransfers : [];
  const failed = over(transfer?.overallTransferStatusCode, 'failed');
  return !(failed || over(transfer?.overallTransferStatusCode, 'completed') && parts.length > 0)
    || parts.some((part) => !over(part?.applicationTransferStatus, 'completed', 'failed'));
}
