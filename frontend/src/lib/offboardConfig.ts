/**
 * Offboarding console -> orchestrator payload builder (pure, side-effect free).
 *
 * The `gw offboard <user>` console command (alias `gw users offboard`) no longer
 * runs its own unaudited/unguarded Google sequence. Instead it translates its
 * flags into an OffboardingConfig with THIS function and POSTs `{ config }` to
 * the AUDITED + GUARDED orchestrator endpoint (POST /api/v1/lifecycle/offboard).
 * The orchestrator suspends by default, keeps deletion opt-in + guarded (admin
 * self-lockout protection), merges org-policy defaults, and records every step
 * in the lifecycle audit log.
 *
 * This module is the single source of truth for the flags -> config mapping and
 * is unit-tested in offboardConfig.test.ts (no network, pure descriptors).
 */

// Local mirrors of the backend union types (kept local so the frontend doesn't
// import backend server types). Must stay in sync with
// backend/src/types/user-lifecycle.ts.
export type DriveAction = 'transfer_manager' | 'transfer_user' | 'archive' | 'keep' | 'delete';
export type EmailAction = 'forward_manager' | 'forward_user' | 'auto_reply' | 'archive' | 'keep';
export type AccountAction = 'suspend_immediately' | 'suspend_on_last_day' | 'keep_active';

export interface OffboardOrchestratorConfig {
  person_email: string;
  manager_email?: string;

  // Drive / calendar data transfer
  drive_action: DriveAction;
  calendar_transfer_meeting_ownership?: boolean;
  cancel_future_events?: boolean;

  // Mail handover
  email_action: EmailAction;
  email_forward_address?: string;
  delegate_email?: string;
  email_auto_reply_message?: string;
  /** The auto-reply in addition to forwarding. */
  email_auto_reply_enabled?: boolean;

  // Access / membership
  revoke_oauth_tokens?: boolean;
  sign_out_all_devices?: boolean;
  offboarded_group_email?: string;
  org_unit_path?: string;

  // Account — suspend by default, delete opt-in + guarded
  account_action: AccountAction;
  delete_account: boolean;
  delete_immediately?: boolean;
}

/** Fallback Gmail auto-reply body when `--vacation` is given without a message. */
export const DEFAULT_VACATION_MESSAGE =
  'I am no longer with the organization and this mailbox is no longer monitored. ' +
  'Please contact my manager or team for assistance.';

/**
 * Build the orchestrator OffboardingConfig from a parsed flag map.
 *
 * Flags (see the console help): --manager=, --suspend (default) / --delete
 * (opt-in), --vacation[=msg], --transfer-drive, --transfer-calendar /
 * --cancel-events, --move-ou=/Path, --add-group=, --forward=, --delegate=,
 * --revoke.
 *
 * `params` comes from the console's parseArgs: a value-less flag like
 * `--suspend` maps to the empty string, so PRESENCE is tested with `has()` and
 * a non-empty VALUE with `val()`.
 */
export function buildOffboardConfigPayload(
  email: string,
  params: Record<string, string>
): OffboardOrchestratorConfig {
  const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(params, k);
  const val = (k: string): string | undefined => {
    const v = params[k];
    return v !== undefined && v.length > 0 ? v : undefined;
  };

  const manager = val('manager');
  const forward = val('forward');
  const delegate = val('delegate');

  // Destructive delete is opt-in + guarded; suspend is the default. When --delete
  // is requested we still suspend first (safest ordering — the orchestrator
  // suspends before it deletes, so a failed delete leaves a suspended account).
  const wantsDelete = has('delete');

  // Drive / calendar transfer target is the manager (folded into one Data
  // Transfer by the orchestrator when calendar transfer is also requested).
  const wantsDriveTransfer = has('transfer-drive');
  const wantsCalendarTransfer = has('transfer-calendar');
  const driveAction: DriveAction =
    wantsDriveTransfer || wantsCalendarTransfer ? 'transfer_manager' : 'keep';

  // Mail handover: forwarding + Gmail delegation are gated together by the
  // orchestrator, so a lone --forward or --delegate activates the pair. Each
  // address falls back to the other, then to the manager.
  const wantsMailHandover = has('forward') || has('delegate');
  const wantsVacation = has('vacation');

  let emailAction: EmailAction = 'keep';
  let emailForwardAddress: string | undefined;
  let delegateEmail: string | undefined;
  let emailAutoReplyMessage: string | undefined;

  if (wantsMailHandover) {
    emailAction = 'forward_manager';
    emailForwardAddress = forward ?? delegate ?? manager;
    delegateEmail = delegate ?? forward ?? manager;
  } else if (wantsVacation) {
    emailAction = 'auto_reply';
  }
  if (wantsVacation) {
    emailAutoReplyMessage = val('vacation') ?? DEFAULT_VACATION_MESSAGE;
  }

  const config: OffboardOrchestratorConfig = {
    person_email: email,
    drive_action: driveAction,
    email_action: emailAction,
    account_action: 'suspend_immediately',
    delete_account: wantsDelete,
  };

  if (manager) config.manager_email = manager;
  if (emailForwardAddress) config.email_forward_address = emailForwardAddress;
  if (delegateEmail) config.delegate_email = delegateEmail;
  if (emailAutoReplyMessage) config.email_auto_reply_message = emailAutoReplyMessage;
  if (wantsMailHandover && wantsVacation) config.email_auto_reply_enabled = true;
  if (wantsCalendarTransfer) config.calendar_transfer_meeting_ownership = true;
  if (has('cancel-events')) config.cancel_future_events = true;
  if (val('add-group')) config.offboarded_group_email = val('add-group');
  if (val('move-ou')) config.org_unit_path = val('move-ou');
  if (has('revoke')) {
    config.revoke_oauth_tokens = true;
    config.sign_out_all_devices = true;
  }
  if (wantsDelete) config.delete_immediately = true;

  return config;
}
