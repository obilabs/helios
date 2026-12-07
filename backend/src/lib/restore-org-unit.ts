/**
 * Which org unit a deleted Google account is restored into.
 *
 * users.undelete needs an org unit path. The restore used to send the path
 * Helios holds for the person, or the top unit when Helios holds none, and
 * Helios holds none for some people, so a restored person came back in the
 * top unit instead of where they were (and lost the settings that unit
 * applies). The snapshot taken just before the deletion records the path
 * Google had, so it comes first.
 *
 * No imports, on purpose: this is a pure choice and is tested as one.
 */
const isPath = (v: unknown): v is string => typeof v === 'string' && v.startsWith('/');

export function restoreOrgUnit(
  snapshot: { google_workspace_id?: string | null; snapshot?: { profile?: Record<string, unknown> } | null } | null | undefined,
  person: { google_workspace_id?: string | null; organizational_unit?: unknown }
): string {
  // Only a snapshot of this same Google account says where this account was.
  const sameAccount = !!snapshot && !!snapshot.google_workspace_id && snapshot.google_workspace_id === person.google_workspace_id;
  const recorded = sameAccount ? snapshot?.snapshot?.profile?.orgUnitPath : undefined;
  if (isPath(recorded)) return recorded;
  if (isPath(person.organizational_unit)) return person.organizational_unit;
  return '/';
}
