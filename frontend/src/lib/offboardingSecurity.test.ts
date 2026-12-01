import { describe, it, expect } from 'vitest';
import { countSecurityActions, securityActionsLabel } from './offboardingSecurity';

describe('offboarding security actions', () => {
  it('counts every box the editor offers (the trial template had five ticked, the card said 3)', () => {
    expect(countSecurityActions({
      removeFromAllGroups: true, revokeOauthTokens: true, revokeAppPasswords: true,
      signOutAllDevices: true, resetPassword: true,
    })).toBe(5);
  });
  it('says one action in the singular', () => {
    expect(securityActionsLabel({ signOutAllDevices: true })).toBe('1 security action');
    expect(securityActionsLabel({})).toBe('0 security actions');
  });
});
