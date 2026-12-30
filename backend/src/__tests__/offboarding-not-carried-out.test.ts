/**
 * lib/offboarding-not-carried-out.ts: the offboarding settings Helios stores
 * but does not carry out. What a run does with them on a real database:
 * db/offboarding-linked-account.db.test.ts.
 */
import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { notCarriedOut, settingsProblem, unknownValues } from '../lib/offboarding-not-carried-out.js';
import { HOLD_OR_DELETE, stepsThatKeepData } from '../lib/offboarding-keeps-data.js';

/** Each setting, turned on. */
const ON: Array<[string, unknown, string | null]> = [
  ['drive_action', 'archive', 'transfer_drive_files'],
  ['drive_action', 'delete', 'transfer_drive_files'],
  ['email_action', 'archive', 'archive_mailbox'],
  ['email_forward_duration_days', 30, 'stop_email_forwarding'],
  ['set_offboarding_signature', true, 'set_offboarding_signature'],
  ['remove_from_shared_drives', true, 'remove_from_shared_drives'],
  ['revoke_app_passwords', true, 'revoke_app_passwords'],
  ['wipe_mobile_devices', true, 'wipe_mobile_devices'],
  ['wipe_requires_confirmation', true, null],
  ['account_action', 'suspend_on_last_day', 'suspend_account'],
  ['delete_account', true, 'schedule_account_deletion'],
  ['notify_manager', true, 'send_notifications'],
  ['notify_it_admin', true, 'send_notifications'],
  ['notify_hr', true, 'send_notifications'],
  ['notification_email_addresses', ['hr@acme.example'], 'send_notifications'],
];

describe('the settings Helios does not carry out', () => {
  it.each(ON)('%s %j: cannot be turned on, may stay as stored, can be cleared', (field, value, step) => {
    const problem = settingsProblem({ [field]: value });
    expect([problem?.code, problem?.message]).toEqual(['setting_not_available', expect.stringMatching(new RegExp(`^${field} cannot be `))]);
    expect(settingsProblem({ [field]: value }, { [field]: value })).toBeNull();
    const off: unknown = typeof value === 'boolean' ? false : Array.isArray(value) ? [] : field === 'email_forward_duration_days' ? null : field === 'account_action' ? 'keep_active' : 'keep';
    expect(settingsProblem({ [field]: off }, { [field]: value })).toBeNull();
    // Cleared, it cannot come back.
    expect(settingsProblem({ [field]: value }, { [field]: off })?.code).toBe('setting_not_available');
    expect(notCarriedOut({ [field]: value }, field)?.step ?? null).toBe(step);
    expect(notCarriedOut({ [field]: off }, field)).toBeNull();
  });

  it('one stored setting does not let another in, or the same one ask for more', () => {
    expect(settingsProblem({ drive_action: 'delete' }, { drive_action: 'archive' })?.message).toMatch(/drive_action cannot be set to delete/);
    expect(settingsProblem({ email_forward_duration_days: 60 }, { email_forward_duration_days: 30 })?.code).toBe('setting_not_available');
    expect(settingsProblem({ notification_email_addresses: ['a@acme.example'] }, { notification_email_addresses: ['a@acme.example', 'b@acme.example'] })).toBeNull();
    expect(settingsProblem({ notification_email_addresses: ['c@acme.example'] }, { notification_email_addresses: ['a@acme.example'] })?.code).toBe('setting_not_available');
  });

  it('deleting at once is carried out; deleting after a number of days is not', () => {
    expect(settingsProblem({ delete_account: true, delete_immediately: true })).toBeNull();
    expect(notCarriedOut({ delete_account: true, delete_immediately: true }, 'delete_account')).toBeNull();
    expect(settingsProblem({ delete_account: true, delete_immediately: false })?.code).toBe('setting_not_available');
  });

  it('a Vault hold does not go with deleting at once, unless both are stored already', () => {
    const both = { preserve_with_vault: true, delete_account: true, delete_immediately: true };
    expect(settingsProblem(both)).toMatchObject({ code: 'invalid_request', message: HOLD_OR_DELETE });
    expect(settingsProblem(both, { ...both, preserve_with_vault: false })?.code).toBe('invalid_request');
    expect(settingsProblem(both, both)).toBeNull();
    expect(settingsProblem({ ...both, preserve_with_vault: false }, both)).toBeNull();
  });

  it('the settings that keep data before an account is deleted', () => {
    const steps = (s: object) => stepsThatKeepData(s).join();
    for (const drive_action of ['transfer_manager', 'transfer_user', 'archive', 'delete']) expect(steps({ drive_action })).toBe('transfer_drive_files');
    expect(steps({ calendar_transfer_meeting_ownership: true })).toBe('transfer_calendar_events');
    expect(steps({ email_action: 'archive' })).toBe('archive_mailbox');
    expect(steps({ email_release_address: true })).toBe('release_address');
    expect(steps({ email_release_address: true, email_release_group_enabled: false })).toBe('');
    expect(steps({ preserve_with_vault: true })).toBe('preserve_vault');
    expect(steps({ drive_action: 'keep', email_action: 'forward_user', reset_password: true, remove_from_groups: true, delete_account: true })).toBe('');
  });

  it('settings Helios carries out are let through', () => {
    expect(settingsProblem({
      drive_action: 'transfer_manager', email_action: 'forward_manager', account_action: 'suspend_immediately', license_action: 'keep',
      revoke_oauth_tokens: true, reset_password: true, delete_after_days: 30, offboarding_signature_text: 'x',
    })).toBeNull();
    for (const nothing of [undefined, null, 'x', []] as unknown[]) expect(settingsProblem(nothing)).toBeNull();
  });

  it('a value Helios does not know is named, and never taken for another', () => {
    expect(unknownValues({ drive_action: 'archive_all', revoke_app_passwords: 'false', delete_account: null, reset_password: undefined })).toEqual([
      'drive_action must be one of transfer_manager, transfer_user, archive, keep, delete.',
      'revoke_app_passwords must be true or false.',
    ]);
    expect(settingsProblem({ wipe_mobile_devices: 'yes' }, { wipe_mobile_devices: true })?.code).toBe('invalid_request');
  });

  it('the screens name the same settings', () => {
    const screens = readFileSync(fileURLToPath(new URL('../../../frontend/src/lib/offboardingNotCarriedOut.ts', import.meta.url)), 'utf8');
    for (const [field, value] of ON) expect([field, screens.includes(typeof value === 'string' ? `'${value}'` : field)]).toEqual([field, true]);
    // And say the same about a Vault hold with "delete now".
    expect(screens).toContain(HOLD_OR_DELETE.split('combined: ')[1]);
  });
});
