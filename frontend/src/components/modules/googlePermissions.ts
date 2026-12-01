/**
 * Google permissions by feature: the shapes the backend serves and the small
 * rules the setup screen and Settings share. Kept apart from the components so
 * the rules are tested: every feature is offered by default, the required one
 * cannot be left out, and what is pasted into Google is exactly what is ticked.
 */

export interface PermissionFeature {
  id: string;
  name: string;
  does: string;
  withoutIt: string | null;
  required: boolean;
  scopes: { scope: string; reason: string }[];
}

export type FeatureGrantStatus = 'granted' | 'missing' | 'unknown' | 'not_checked';

export interface FeaturePermissionStatus extends Omit<PermissionFeature, 'scopes'> {
  status: FeatureGrantStatus;
  scopes: { scope: string; reason: string; granted: boolean | null }[];
  missing: string[];
}

export interface PermissionStatus {
  features: FeaturePermissionStatus[];
  checkedAt: string | null;
  missing: string[];
}

export const SCOPE_PREFIX = 'https://www.googleapis.com/auth/';

/** Short form for display: `admin.directory.user`. */
export const shortScope = (scope: string): string => scope.replace(SCOPE_PREFIX, '');

/** Every feature, ticked: the default, so one paste turns everything on. */
export function defaultSelection(features: PermissionFeature[]): Set<string> {
  return new Set(features.map((f) => f.id));
}

/** Tick or untick a feature. The required one cannot be unticked. */
export function toggleFeature(features: PermissionFeature[], selected: Set<string>, id: string): Set<string> {
  const f = features.find((x) => x.id === id);
  if (!f || f.required) return selected;
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** The scopes to paste into Google, in catalogue order. The required feature is always in. */
export function selectedScopes(features: PermissionFeature[], selected: Set<string>): string[] {
  return features.filter((f) => f.required || selected.has(f.id)).flatMap((f) => f.scopes.map((s) => s.scope));
}

/** Google's domain-wide delegation page with the client and scopes filled in. */
export function delegationLink(clientId: string, scopes: string[]): string {
  return `https://admin.google.com/ac/owl/domainwidedelegation?clientIdToAdd=${encodeURIComponent(clientId)}&clientScopeToAdd=${encodeURIComponent(scopes.join(','))}&overwriteClientId=false`;
}

/** One line under the picker: everything, or what was left out. */
export function selectionSummary(features: PermissionFeature[], selected: Set<string>): string {
  const left = features.filter((f) => !f.required && !selected.has(f.id));
  const n = selectedScopes(features, selected).length;
  if (left.length === 0) return `All ${features.length} features: ${n} permissions. Every Helios feature will work.`;
  return `${n} permissions. Left out: ${left.map((f) => f.name).join(', ')}.`;
}

export function grantStatusText(f: Pick<FeaturePermissionStatus, 'status' | 'missing'>): string {
  switch (f.status) {
    case 'granted': return 'On';
    case 'missing': return f.missing.length === 1 ? 'Off: 1 permission not granted' : `Off: ${f.missing.length} permissions not granted`;
    case 'unknown': return 'Could not check';
    default: return 'Not checked yet';
  }
}
