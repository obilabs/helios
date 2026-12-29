import { describe, it, expect } from 'vitest';
import {
  buildOffboardConfigPayload,
  DEFAULT_VACATION_MESSAGE,
} from './offboardConfig';

/**
 * These tests assert that the `gw offboard` console command builds the CORRECT
 * orchestrator payload from its flags. The payload is what the console POSTs to
 * POST /api/v1/lifecycle/offboard (the audited + guarded engine). No network is
 * involved — the builder is a pure function over a parsed flag map.
 *
 * The flag map mimics the console's parseArgs output: a value-less flag such as
 * `--suspend` maps to the empty string, while `--forward=x` maps to `'x'`.
 */

const USER = 'departing@corp.com';

describe('buildOffboardConfigPayload', () => {
  it('defaults to SUSPEND (never delete) with no data actions when no flags are given', () => {
    const cfg = buildOffboardConfigPayload(USER, {});
    expect(cfg).toEqual({
      person_email: USER,
      drive_action: 'keep',
      email_action: 'keep',
      account_action: 'suspend_immediately',
      delete_account: false,
    });
    // Suspend is the default; nothing destructive or irreversible is implied.
    expect(cfg.delete_immediately).toBeUndefined();
  });

  it('--suspend is an explicit no-op over the default (still suspend, never delete)', () => {
    const cfg = buildOffboardConfigPayload(USER, { suspend: '' });
    expect(cfg.account_action).toBe('suspend_immediately');
    expect(cfg.delete_account).toBe(false);
    expect(cfg.delete_immediately).toBeUndefined();
  });

  it('--delete opts into guarded immediate deletion but STILL suspends first', () => {
    const cfg = buildOffboardConfigPayload(USER, { delete: '' });
    expect(cfg.delete_account).toBe(true);
    expect(cfg.delete_immediately).toBe(true);
    // Suspend-before-delete: a failed delete leaves the account suspended.
    expect(cfg.account_action).toBe('suspend_immediately');
  });

  it('--transfer-drive transfers Drive to the manager', () => {
    const cfg = buildOffboardConfigPayload(USER, {
      manager: 'boss@corp.com',
      'transfer-drive': '',
    });
    expect(cfg.drive_action).toBe('transfer_manager');
    expect(cfg.manager_email).toBe('boss@corp.com');
    // No mail handover was requested, so mail is left untouched.
    expect(cfg.email_action).toBe('keep');
    expect(cfg.email_forward_address).toBeUndefined();
  });

  it('--transfer-calendar folds Calendar into the transfer (also implies a drive transfer)', () => {
    const cfg = buildOffboardConfigPayload(USER, {
      manager: 'boss@corp.com',
      'transfer-calendar': '',
    });
    expect(cfg.calendar_transfer_meeting_ownership).toBe(true);
    expect(cfg.drive_action).toBe('transfer_manager');
  });

  it('--cancel-events cancels future events instead of transferring the calendar', () => {
    const cfg = buildOffboardConfigPayload(USER, { 'cancel-events': '' });
    expect(cfg.cancel_future_events).toBe(true);
    expect(cfg.calendar_transfer_meeting_ownership).toBeUndefined();
  });

  it('--forward sets the forward address and delegates the mailbox to it by default', () => {
    const cfg = buildOffboardConfigPayload(USER, { forward: 'support@corp.com' });
    expect(cfg.email_action).toBe('forward_manager');
    expect(cfg.email_forward_address).toBe('support@corp.com');
    // Lone --forward: the delegate falls back to the forward address.
    expect(cfg.delegate_email).toBe('support@corp.com');
  });

  it('--forward and --delegate can target DIFFERENT addresses independently', () => {
    const cfg = buildOffboardConfigPayload(USER, {
      forward: 'support@corp.com',
      delegate: 'deputy@corp.com',
    });
    expect(cfg.email_forward_address).toBe('support@corp.com');
    expect(cfg.delegate_email).toBe('deputy@corp.com');
    expect(cfg.email_action).toBe('forward_manager');
  });

  it('a lone --delegate still forwards to the delegate (handover pair is gated together)', () => {
    const cfg = buildOffboardConfigPayload(USER, { delegate: 'deputy@corp.com' });
    expect(cfg.email_forward_address).toBe('deputy@corp.com');
    expect(cfg.delegate_email).toBe('deputy@corp.com');
  });

  it('mail handover falls back to the manager when no explicit forward/delegate email is given', () => {
    const cfg = buildOffboardConfigPayload(USER, {
      manager: 'boss@corp.com',
      forward: '',
    });
    expect(cfg.email_forward_address).toBe('boss@corp.com');
    expect(cfg.delegate_email).toBe('boss@corp.com');
  });

  it('--vacation="msg" sets an auto-reply with the given message', () => {
    const cfg = buildOffboardConfigPayload(USER, { vacation: 'I have left the company.' });
    expect(cfg.email_action).toBe('auto_reply');
    expect(cfg.email_auto_reply_message).toBe('I have left the company.');
  });

  it('--vacation with no message uses the default vacation body', () => {
    const cfg = buildOffboardConfigPayload(USER, { vacation: '' });
    expect(cfg.email_action).toBe('auto_reply');
    expect(cfg.email_auto_reply_message).toBe(DEFAULT_VACATION_MESSAGE);
  });

  it('forwarding and a vacation responder are both asked for when both are given', () => {
    const cfg = buildOffboardConfigPayload(USER, {
      forward: 'support@corp.com',
      vacation: 'Gone',
    });
    expect(cfg.email_action).toBe('forward_manager');
    expect(cfg.email_auto_reply_enabled).toBe(true);
    expect(cfg.email_auto_reply_message).toBe('Gone');
  });

  it('--move-ou moves the user into the given org unit', () => {
    const cfg = buildOffboardConfigPayload(USER, { 'move-ou': '/Offboarded' });
    expect(cfg.org_unit_path).toBe('/Offboarded');
  });

  it('--add-group adds the user to the given offboarded group', () => {
    const cfg = buildOffboardConfigPayload(USER, { 'add-group': 'offboarded@corp.com' });
    expect(cfg.offboarded_group_email).toBe('offboarded@corp.com');
  });

  it('--revoke revokes OAuth tokens and signs the user out of all devices', () => {
    const cfg = buildOffboardConfigPayload(USER, { revoke: '' });
    expect(cfg.revoke_oauth_tokens).toBe(true);
    expect(cfg.sign_out_all_devices).toBe(true);
  });

  it('composes a full offboard from many flags into one orchestrator payload', () => {
    const cfg = buildOffboardConfigPayload(USER, {
      manager: 'boss@corp.com',
      'transfer-drive': '',
      'transfer-calendar': '',
      forward: 'support@corp.com',
      delegate: 'deputy@corp.com',
      'move-ou': '/Offboarded',
      'add-group': 'offboarded@corp.com',
      revoke: '',
      delete: '',
    });
    expect(cfg).toEqual({
      person_email: USER,
      manager_email: 'boss@corp.com',
      drive_action: 'transfer_manager',
      calendar_transfer_meeting_ownership: true,
      email_action: 'forward_manager',
      email_forward_address: 'support@corp.com',
      delegate_email: 'deputy@corp.com',
      offboarded_group_email: 'offboarded@corp.com',
      org_unit_path: '/Offboarded',
      revoke_oauth_tokens: true,
      sign_out_all_devices: true,
      account_action: 'suspend_immediately',
      delete_account: true,
      delete_immediately: true,
    });
  });
});
