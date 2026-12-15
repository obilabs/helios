import React, { createContext, useContext, useMemo } from 'react';
import { can as canWith } from '../lib/permissions';

interface PermissionsValue {
  /** The session's permissions (core names). */
  permissions: readonly string[];
  /** The session's role names; used only to offer the owner role to owners. */
  roleNames: readonly string[];
  /** True when the session holds every name given (admin:full holds all). */
  can: (required: string | readonly string[]) => boolean;
}

const PermissionsContext = createContext<PermissionsValue>({
  permissions: [],
  roleNames: [],
  can: () => false,
});

export function PermissionsProvider({ permissions, roleNames, children }: {
  permissions: readonly string[] | undefined;
  roleNames?: readonly string[] | undefined;
  children: React.ReactNode;
}) {
  const value = useMemo<PermissionsValue>(() => {
    const held = permissions ?? [];
    return { permissions: held, roleNames: roleNames ?? [], can: (required) => canWith(held, required) };
  }, [permissions, roleNames]);
  return <PermissionsContext.Provider value={value}>{children}</PermissionsContext.Provider>;
}

/** The signed-in person's permissions. Screens hide what `can` refuses. */
export function usePermissions(): PermissionsValue {
  return useContext(PermissionsContext);
}
