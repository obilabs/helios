import { canUseAdminConsole } from './permissions';
/**
 * The browser keeps UI-only copies of who is signed in (helios_user,
 * helios_organization) for menus and display. They are never used for access,
 * which the server decides, but a stale copy shows the previous person's
 * screens after someone else signs in on the same browser.
 *
 * The server session is the only source: whenever there is one, the copies are
 * rebuilt from it.
 */
export interface SessionUserLike {
  id?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  role?: string;
  organizationId?: string;
  isExternalAdmin?: boolean;
  defaultView?: string;
  isActive?: boolean;
  department?: string;
  permissions?: string[];
  roleNames?: string[];
}

export function userCopyFromSession(u: SessionUserLike) {
  return {
    id: u.id,
    email: u.email,
    firstName: u.firstName,
    lastName: u.lastName,
    role: u.role,
    organizationId: u.organizationId,
    isExternalAdmin: u.isExternalAdmin,
    defaultView: u.defaultView,
    isActive: u.isActive,
    department: u.department,
    permissions: Array.isArray(u.permissions) ? u.permissions : [],
    roleNames: Array.isArray(u.roleNames) ? u.roleNames : [],
  };
}

/**
 * The copies to store for this session. The user copy always comes from the
 * session. The organization copy is kept only when it is the session's own
 * organization (it may carry the real name); otherwise it is rebuilt.
 */
export function reconcileStoredCopies(
  u: SessionUserLike,
  storedOrgJson: string | null,
): { user: string; org: string | null } {
  const user = JSON.stringify(userCopyFromSession(u));
  if (!u.organizationId) return { user, org: null };
  try {
    const stored = storedOrgJson ? JSON.parse(storedOrgJson) : null;
    if (stored && stored.organizationId === u.organizationId) return { user, org: storedOrgJson };
  } catch {
    // Unreadable copy: rebuild it.
  }
  return {
    user,
    org: JSON.stringify({
      organizationId: u.organizationId,
      organizationName: 'Organization',
      domain: (u.email || '').split('@')[1] || '',
    }),
  };
}

/**
 * What the signed-in person may see, for the admin/user view switch. The
 * server still decides every request; this only picks the screens.
 * `isAdmin` here means "can open the admin console": the session holds a
 * permission some admin page needs (lib/permissions.ts), not a role name.
 */
export function capabilitiesFromSession(u: SessionUserLike & { isEmployee?: boolean }): { isAdmin: boolean; isEmployee: boolean } {
  return {
    isAdmin: canUseAdminConsole(u.permissions),
    isEmployee: u.isEmployee ?? !u.isExternalAdmin,
  };
}
