import { describe, it, expect } from 'vitest';
import { countSecurityActions, securityActionsLabel } from './offboardingSecurity';

describe('offboarding security actions', () => {
  it('counts every box the editor offers (the trial template had five ticked, the card said 3)', () => {
    expect(countSecurityActions({
      remove_from_all_groups: true, revoke_oauth_tokens: true, revoke_app_passwords: true,
      sign_out_all_devices: true, reset_password: true,
    })).toBe(5);
  });
  it('says one action in the singular', () => {
    expect(securityActionsLabel({ sign_out_all_devices: true })).toBe('1 security action');
    expect(securityActionsLabel({})).toBe('0 security actions');
  });
});
