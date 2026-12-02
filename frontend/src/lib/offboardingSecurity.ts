/**
 * How many security actions an offboarding template takes. One definition for
 * the template list and the offboarding wizard: both counted three of the five
 * boxes the editor offers, so a template with five ticked said "3 security actions".
 */
export interface SecurityActionFlags {
  removeFromAllGroups?: boolean;
  revokeOauthTokens?: boolean;
  revokeAppPasswords?: boolean;
  signOutAllDevices?: boolean;
  resetPassword?: boolean;
}

const FLAGS: Array<keyof SecurityActionFlags> = [
  'removeFromAllGroups',
  'revokeOauthTokens',
  'revokeAppPasswords',
  'signOutAllDevices',
  'resetPassword',
];

export function countSecurityActions(template: SecurityActionFlags): number {
  return FLAGS.filter((f) => template[f] === true).length;
}

/** "1 security action", "3 security actions". */
export function securityActionsLabel(template: SecurityActionFlags): string {
  const n = countSecurityActions(template);
  return `${n} security action${n === 1 ? '' : 's'}`;
}
