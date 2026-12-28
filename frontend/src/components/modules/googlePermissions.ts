/**
 * Google permissions by feature: the shapes the backend serves and the small
 * rules the setup screen and Settings share. Kept apart from the components so
 * the rules are tested: every feature except the opt-in ones is offered by
 * default, the required one
 * cannot be left out, and what is pasted into Google is exactly what is ticked.
 */

export interface PermissionFeature {
  id: string;
  name: string;
  does: string;
  without_it: string | null;
  required: boolean;
  /** Opt-in: left unticked at setup, and "not chosen" (not a fault) when not granted. */
  opt_in?: boolean;
  /** The Google API the feature calls; it must be turned on in the Cloud project. */
  api: GoogleApi;
  scopes: { scope: string; reason: string }[];
}

export interface GoogleApi {
  id: string;
  name: string;
}

/** `api_off`: every permission is granted but the feature's Google API is turned off. */
/** `not_chosen`: an opt-in feature whose permission was not granted, a choice rather than a fault. */
export type FeatureGrantStatus = 'granted' | 'missing' | 'not_chosen' | 'api_off' | 'unknown' | 'not_checked';

export interface FeaturePermissionStatus extends Omit<PermissionFeature, 'scopes' | 'api'> {
  status: FeatureGrantStatus;
  scopes: { scope: string; reason: string; granted: boolean | null }[];
  missing: string[];
  api: GoogleApi & { enabled: boolean | null; checked: boolean };
}

export interface PermissionStatus {
  features: FeaturePermissionStatus[];
  checked_at: string | null;
  missing: string[];
  apis_off: GoogleApi[];
  project_id: string | null;
  enable_apis_link: string | null;
}

export const SCOPE_PREFIX = 'https://www.googleapis.com/auth/';

/** Short form for display: `admin.directory.user`. */
export const shortScope = (scope: string): string => scope.replace(SCOPE_PREFIX, '');

/**
 * Every feature ticked except the opt-in ones, so one paste turns everything on
 * without granting a permission that reaches people's mail (D-083).
 */
export function defaultSelection(features: PermissionFeature[]): Set<string> {
  return new Set(features.filter((f) => !f.opt_in).map((f) => f.id));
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

/** The Google APIs the ticked features call, once each, in catalogue order. */
export function selectedApis(features: PermissionFeature[], selected: Set<string>): GoogleApi[] {
  return features
    .filter((f) => f.required || selected.has(f.id))
    .map((f) => f.api)
    .filter((api, i, all) => api && all.findIndex((x) => x?.id === api.id) === i);
}

/**
 * Google's page that turns on several APIs at once in a Cloud project. With the
 * project id it opens on that project; without it, Google asks which one.
 */
export function enableApisLink(apiIds: string[], projectId?: string | null): string {
  const project = projectId ? `&project=${encodeURIComponent(projectId)}` : '';
  return `https://console.cloud.google.com/flows/enableapi?apiid=${apiIds.map(encodeURIComponent).join(',')}${project}`;
}

/** One line under the picker: everything, or what was left out. */
export function selectionSummary(features: PermissionFeature[], selected: Set<string>): string {
  const left = features.filter((f) => !f.required && !f.opt_in && !selected.has(f.id));
  const optOff = features.filter((f) => f.opt_in && !selected.has(f.id));
  const n = selectedScopes(features, selected).length;
  const optional = optOff.length > 0 ? ` Optional and off: ${optOff.map((f) => f.name).join(', ')}.` : '';
  if (left.length === 0) {
    const count = features.length - optOff.length;
    return optOff.length === 0
      ? `All ${features.length} features: ${n} permissions. Every Helios feature will work.`
      : `All ${count} standard features: ${n} permissions.${optional}`;
  }
  return `${n} permissions. Left out: ${left.map((f) => f.name).join(', ')}.${optional}`;
}

/** A feature that is off for a reason the admin can fix in Google. */
export const isOff = (f: Pick<FeaturePermissionStatus, 'status'>): boolean => f.status === 'missing' || f.status === 'api_off';

/** The Settings summary line, without the check time. */
export function permissionSummary(s: PermissionStatus): string {
  if (s.checked_at === null) return 'Not checked yet. Helios checks each permission with Google after connecting and once a day.';
  const off = s.features.filter(isOff);
  if (off.length === 0) return 'Every feature Helios has is on.';
  const reasons: string[] = [];
  if (s.missing.length > 0) reasons.push(s.missing.length === 1 ? 'a permission is not granted' : `${s.missing.length} permissions are not granted`);
  if (s.apis_off.length > 0) reasons.push(s.apis_off.length === 1 ? `the ${s.apis_off[0].name} is turned off` : `${s.apis_off.length} Google APIs are turned off`);
  return `${off.length} ${off.length === 1 ? 'feature is' : 'features are'} off: ${reasons.join(' and ')}.`;
}

export function grantStatusText(f: Pick<FeaturePermissionStatus, 'status' | 'missing'> & { api?: { name: string } }): string {
  switch (f.status) {
    case 'granted': return 'On';
    case 'missing': return f.missing.length === 1 ? 'Off: 1 permission not granted' : `Off: ${f.missing.length} permissions not granted`;
    case 'not_chosen': return 'Off: optional, not chosen';
    case 'api_off': return `Off: ${f.api?.name ?? 'its Google API'} is turned off`;
    case 'unknown': return 'Could not check';
    default: return 'Not checked yet';
  }
}
