/**
 * How many security actions an offboarding template takes. One definition for
 * the template list, the wizard and the editor: the boxes that do something.
 * What Helios does not carry out (lib/offboardingNotCarriedOut.ts) does not count.
 */
export interface SecurityActionFlags {
  remove_from_all_groups?: boolean;
  revoke_oauth_tokens?: boolean;
  sign_out_all_devices?: boolean;
  reset_password?: boolean;
}

const FLAGS: Array<keyof SecurityActionFlags> = [
  'remove_from_all_groups',
  'revoke_oauth_tokens',
  'sign_out_all_devices',
  'reset_password',
];

export function countSecurityActions(template: SecurityActionFlags): number {
  return FLAGS.filter((f) => template[f] === true).length;
}

/** "1 security action", "3 security actions". */
export function securityActionsLabel(template: SecurityActionFlags): string {
  const n = countSecurityActions(template);
  return `${n} security action${n === 1 ? '' : 's'}`;
}
