/**
 * The offboarding settings Helios stores but does not carry out, in one place.
 *
 * A run that has one set records its step as skipped with the reason and puts
 * the reason in the reply (services/user-offboarding.service.ts). The API
 * takes the setting off a template or a stored action, and refuses to turn it
 * on (`settingsProblem`); a stored value that comes back unchanged is let
 * through, so a template that has one can still be read, saved and cleared.
 *
 * When one of these is built, take its line out here and in
 * frontend/src/lib/offboardingNotCarriedOut.ts.
 */
import { HOLD_OR_DELETE, holdsAndDeletes } from './offboarding-keeps-data.js';

type Settings = Record<string, any>;

interface NotCarriedOut {
  field: string;
  /** The step a run records it under. None: the setting asks for nothing by itself. */
  step?: string;
  /** What the line in the reply starts with. */
  label: string;
  /** Why it cannot be turned on. */
  why: string;
  /** What did not happen in a run that has it set. */
  outcome: string;
  isOn: (value: unknown, settings: Settings) => boolean;
  /** Whether the value given asks for no more than the stored one. */
  isKept?: (given: any, stored: any) => boolean;
}

const is = (wanted: string | boolean) => (value: unknown): boolean => value === wanted;
const ticked = is(true);

const NO_MAIL = {
  step: 'send_notifications',
  label: 'Notifications',
  why: 'Helios does not send email from an offboarding yet.',
  outcome: 'No email was sent; tell them yourself.',
};

const NOT_CARRIED_OUT: readonly NotCarriedOut[] = [
  {
    field: 'drive_action', isOn: is('archive'), step: 'transfer_drive_files', label: 'Drive',
    why: 'Archive to a Shared Drive is not implemented yet.',
    outcome: 'No files were copied; they remain in the account.',
  },
  {
    field: 'drive_action', isOn: is('delete'), step: 'transfer_drive_files', label: 'Drive',
    why: 'Timed deletion of Drive files is not implemented yet.',
    outcome: 'Nothing was scheduled; files are removed only if and when the account itself is deleted.',
  },
  {
    field: 'email_action', isOn: is('archive'), step: 'archive_mailbox', label: 'Mailbox',
    why: 'Archiving a mailbox is not implemented yet.',
    outcome: 'No mail was copied; it stays in the account.',
  },
  {
    field: 'email_forward_duration_days', isOn: (value) => Number(value) > 0, step: 'stop_email_forwarding', label: 'Forwarding',
    why: 'Helios does not stop forwarding after a number of days.',
    outcome: 'No end date was set: mail is forwarded until someone turns it off or the account is deleted.',
    isKept: (given, stored) => Number(given) === Number(stored),
  },
  {
    field: 'set_offboarding_signature', isOn: ticked, step: 'set_offboarding_signature', label: 'Signature',
    why: 'Setting an offboarding signature is not implemented yet.',
    outcome: 'The signature text of this offboarding was not set.',
  },
  {
    field: 'remove_from_shared_drives', isOn: ticked, step: 'remove_from_shared_drives', label: 'Shared drives',
    why: 'Removing shared-drive membership is not implemented yet.',
    outcome: 'The person was NOT removed from any shared drive; remove them in the Google Admin console.',
  },
  {
    field: 'revoke_app_passwords', isOn: ticked, step: 'revoke_app_passwords', label: 'App passwords',
    why: 'Revoking app passwords is not implemented yet.',
    outcome: 'Helios did NOT revoke any app password; revoke them in the Google Admin console.',
  },
  {
    field: 'wipe_mobile_devices', isOn: ticked, step: 'wipe_mobile_devices', label: 'Mobile devices',
    why: 'Helios does not wipe mobile devices.',
    outcome: 'NO device was wiped and no account was removed from one; do that in the Google Admin console.',
  },
  {
    field: 'wipe_requires_confirmation', isOn: ticked, label: 'Mobile devices',
    why: 'Helios does not wipe mobile devices, so there is nothing to confirm.',
    outcome: '',
  },
  {
    field: 'account_action', isOn: is('suspend_on_last_day'), step: 'suspend_account', label: 'Account',
    why: 'Suspending on the last day is not implemented yet; schedule the offboarding for that day and suspend immediately.',
    outcome: 'The account was NOT suspended and nothing was scheduled.',
  },
  {
    // Deleting at once is another step, and that one is carried out.
    field: 'delete_account', isOn: (value, settings) => ticked(value) && !ticked(settings.delete_immediately),
    step: 'schedule_account_deletion', label: 'Account deletion',
    why: 'Deleting the account after a number of days is not implemented yet.',
    outcome: 'The account was NOT deleted and nothing was scheduled; delete it yourself when it is time.',
  },
  { field: 'notify_manager', isOn: ticked, ...NO_MAIL },
  { field: 'notify_it_admin', isOn: ticked, ...NO_MAIL },
  { field: 'notify_hr', isOn: ticked, ...NO_MAIL },
  {
    field: 'notification_email_addresses', isOn: (value) => Array.isArray(value) && value.length > 0, ...NO_MAIL,
    isKept: (given: string[], stored: string[]) => given.every((address) => stored.includes(address)),
  },
];

/** The values each choice may have. */
const CHOICES: Readonly<Record<string, readonly string[]>> = {
  drive_action: ['transfer_manager', 'transfer_user', 'archive', 'keep', 'delete'],
  email_action: ['forward_manager', 'forward_user', 'auto_reply', 'archive', 'keep'],
  account_action: ['suspend_immediately', 'suspend_on_last_day', 'keep_active'],
  license_action: ['remove_immediately', 'remove_on_suspension', 'keep'],
};

/** The settings that are on or off. */
const SWITCHES: readonly string[] = [
  'email_auto_reply_enabled', 'email_delegate_enabled', 'email_release_address', 'email_release_group_enabled',
  'calendar_decline_future_meetings', 'calendar_transfer_meeting_ownership', 'calendar_transfer_to_manager',
  'cancel_future_events', 'remove_from_all_groups', 'remove_from_shared_drives', 'revoke_oauth_tokens',
  'revoke_app_passwords', 'sign_out_all_devices', 'reset_password', 'remove_signature', 'set_offboarding_signature',
  'wipe_mobile_devices', 'wipe_requires_confirmation', 'preserve_with_vault', 'delete_account', 'delete_immediately',
  'notify_manager', 'notify_it_admin', 'notify_hr',
];

/**
 * What a setting may be, for each one whose value Helios does not know. A run
 * would take such a value for something else: "false" in quotes for true, a
 * misspelt choice for none.
 */
export function unknownValues(settings: object): string[] {
  const given = Object.entries(settings).filter(([, value]) => value !== undefined && value !== null);
  return [
    ...given.filter(([field, value]) => field in CHOICES && !CHOICES[field].includes(value))
      .map(([field]) => `${field} must be one of ${CHOICES[field].join(', ')}.`),
    ...given.filter(([field, value]) => SWITCHES.includes(field) && typeof value !== 'boolean')
      .map(([field]) => `${field} must be true or false.`),
  ];
}

/** The first of these fields that asks a run for something Helios does not do: its step, and the reason. */
export function notCarriedOut(settings: object, ...fields: string[]): { step: string; label: string; reason: string } | null {
  const given = settings as Settings;
  const found = NOT_CARRIED_OUT.find((s) => fields.includes(s.field) && s.step && s.isOn(given[s.field], given));
  return found ? { step: found.step!, label: found.label, reason: `${found.why} ${found.outcome}` } : null;
}

/** Settings that ask for something Helios does not do, or that it does not know. */
export class OffboardingSettingError extends Error {
  constructor(readonly code: 'setting_not_available' | 'invalid_request', message: string) {
    super(message);
  }
}

/**
 * What is wrong with settings about to be stored or run, or null. `stored` is
 * what they replace: a setting that was on already may stay as it is.
 */
export function settingsProblem(settings: unknown, stored: object = {}): OffboardingSettingError | null {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const unknown = unknownValues(settings);
  if (unknown.length) return new OffboardingSettingError('invalid_request', unknown.join(' '));
  if (holdsAndDeletes(settings) && !holdsAndDeletes(stored)) return new OffboardingSettingError('invalid_request', HOLD_OR_DELETE);

  const after = settings as Settings;
  const before = stored as Settings;
  const refused = NOT_CARRIED_OUT.filter((s) => {
    if (!s.isOn(after[s.field], after)) return false;
    return !(s.isOn(before[s.field], before) && (s.isKept?.(after[s.field], before[s.field]) ?? true));
  });
  if (!refused.length) return null;
  return new OffboardingSettingError(
    'setting_not_available',
    refused.map((s) => (s.field in CHOICES
      ? `${s.field} cannot be set to ${after[s.field]}. ${s.why}`
      : `${s.field} cannot be turned on. ${s.why}`)).join(' '),
  );
}
