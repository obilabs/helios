/**
 * What the signed-in person may do, as @obilabs/core permission names: the
 * permissions of their roles, sent with the session. The screens use them to
 * show only what the person can use; the server checks every request.
 *
 * Screens ask for a permission, never for a role name.
 */

/** True when `held` grants every name in `required` (admin:full grants all). */
export function can(held: readonly string[] | undefined | null, required: string | readonly string[]): boolean {
  const list = held ?? [];
  if (list.includes('admin:full')) return true;
  const names = typeof required === 'string' ? [required] : required;
  return names.every((name) => list.includes(name));
}

/**
 * Permissions every member holds that open nothing in the admin console
 * (the AI assistant is in both views).
 */
const SELF_SERVICE = new Set(['ai:write']);

/** True when the person can open at least one admin console page. */
export function canUseAdminConsole(held: readonly string[] | undefined | null): boolean {
  return (held ?? []).some((name) => !SELF_SERVICE.has(name));
}

/** True when the person holds admin:full. */
export function isFullAdmin(held: readonly string[] | undefined | null): boolean {
  return (held ?? []).includes('admin:full');
}
