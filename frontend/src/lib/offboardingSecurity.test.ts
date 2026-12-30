import { describe, it, expect } from 'vitest';
import { countSecurityActions, securityActionsLabel } from './offboardingSecurity';

describe('offboarding security actions', () => {
  it('counts every box that does something, and none that does not', () => {
    expect(countSecurityActions({
      remove_from_all_groups: true, revoke_oauth_tokens: true,
      sign_out_all_devices: true, reset_password: true,
      ...({ revoke_app_passwords: true, remove_from_shared_drives: true, wipe_mobile_devices: true }),
    })).toBe(4);
  });
  it('says one action in the singular', () => {
    expect(securityActionsLabel({ sign_out_all_devices: true })).toBe('1 security action');
    expect(securityActionsLabel({})).toBe('0 security actions');
  });
});
