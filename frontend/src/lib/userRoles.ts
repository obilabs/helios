/**
 * Roles in Helios: the built-in roles of @obilabs/core. What each role may
 * do is set on the server (backend/src/lib/roles.ts); this file names them
 * for the screens. A new account starts as a member, and any other role is
 * granted afterwards (PUT /organization/users/:userId/role).
 */

export interface RoleOption {
  value: string;
  label: string;
}

/** The roles an account can hold, lowest first, with what each is for. */
export const BUILT_IN_ROLES: readonly (RoleOption & { description: string })[] = Object.freeze([
  { value: 'member', label: 'Member', description: 'Signs in to their own profile and the staff pages.' },
  { value: 'reader', label: 'Reader', description: 'Sees the directory, groups, lifecycle and reports, and changes nothing.' },
  {
    value: 'technician',
    label: 'Technician',
    description: 'A reader who also edits profiles, group membership and lifecycle tasks. No passwords, mail access, licences or offboarding.',
  },
  { value: 'admin', label: 'Administrator', description: 'Full access, except over owners.' },
  { value: 'owner', label: 'Owner', description: 'Full access, including over other owners. Helios always keeps one.' },
]);

/** Roles offered when creating a person: everyone starts as a member. */
export const CREATABLE_ROLES: readonly RoleOption[] = Object.freeze([{ value: 'user', label: 'Member' }]);

/** Help text shown under a role select. */
export const ADMIN_ROLE_HINT =
  'Everyone starts as a member. Choose another role on the person after the account is created.';

/**
 * Options for a role select. When editing an existing user whose role is not
 * one of the creatable roles (for example an administrator), that role is kept
 * as an option so the select shows the real value instead of a wrong one.
 */
export function roleOptionsFor(currentRole?: string | null): RoleOption[] {
  const options = [...CREATABLE_ROLES];
  if (currentRole && !options.some((o) => o.value === currentRole)) {
    options.push({ value: currentRole, label: roleLabel(currentRole) });
  }
  return options;
}

function roleLabel(role: string): string {
  return BUILT_IN_ROLES.find((r) => r.value === role)?.label
    ?? role.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/** The highest built-in role in a list of role names, or 'member'. */
export function highestRole(roleNames?: readonly string[] | null): string {
  const held = new Set(roleNames ?? []);
  for (let i = BUILT_IN_ROLES.length - 1; i >= 0; i--) {
    if (held.has(BUILT_IN_ROLES[i].value)) return BUILT_IN_ROLES[i].value;
  }
  return 'member';
}

export interface RoleBadge {
  label: 'Admin' | 'User';
  isAdmin: boolean;
}

/** The badge the users table shows (owners and admins show as Admin). */
export function roleBadge(role?: string | null): RoleBadge {
  if (role === 'admin' || role === 'owner') return { label: 'Admin', isAdmin: true };
  return { label: 'User', isAdmin: false };
}
