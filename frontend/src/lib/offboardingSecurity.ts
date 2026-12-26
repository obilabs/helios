/**
 * How many security actions an offboarding template takes. One definition for
 * the template list and the offboarding wizard: both counted three of the five
 * boxes the editor offers, so a template with five ticked said "3 security actions".
 */
export interface SecurityActionFlags {
  remove_from_all_groups?: boolean;
  revoke_oauth_tokens?: boolean;
  revoke_app_passwords?: boolean;
  sign_out_all_devices?: boolean;
  reset_password?: boolean;
}

const FLAGS: Array<keyof SecurityActionFlags> = [
  'remove_from_all_groups',
  'revoke_oauth_tokens',
  'revoke_app_passwords',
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
