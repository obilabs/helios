/**
 * Which features Google has granted Helios, worked out from the per-scope
 * grant check (google_scope_grants). Pure: the caller supplies the catalogue
 * and the stored answers.
 *
 * A feature is on only when every one of its scopes was granted AND its Google
 * API is turned on in the Cloud project (google_api_status): a granted scope
 * whose API is off still fails. Anything the check could not answer is never
 * counted as on; a feature with no check yet reads "not checked", never "on".
 */
import { enableApisLink, type GoogleApi, type PermissionFeature } from '../config/google-scopes.js';

export interface ScopeGrant {
  scope: string;
  /** true: granted; false: Google refused it; null: the check could not tell. */
  granted: boolean | null;
  error: string | null;
  checkedAt: string;
}

/** Whether one Google API answered as turned on in the Cloud project. */
export interface ApiState {
  api: string;
  /** true: the API answered; false: Google said it is turned off; null: could not tell. */
  enabled: boolean | null;
  error: string | null;
  checkedAt: string;
}

/** `api_off`: every permission is granted but the feature's Google API is turned off. */
/** `not_chosen`: an opt-in feature whose permission was not granted (a choice, not a fault). */
export type FeatureGrantStatus = 'granted' | 'missing' | 'not_chosen' | 'api_off' | 'unknown' | 'not_checked';

export interface FeaturePermissionStatus {
  id: string;
  name: string;
  does: string;
  without_it: string | null;
  required: boolean;
  /** Opt-in: unticked at setup and never counted as missing. */
  opt_in: boolean;
  status: FeatureGrantStatus;
  scopes: Array<{ scope: string; reason: string; granted: boolean | null }>;
  /** Scopes Google refused: what the admin needs to add. */
  missing: string[];
  /** The feature's Google API; `checked` is false until the API check has run. */
  api: GoogleApi & { enabled: boolean | null; checked: boolean };
}

export interface PermissionStatus {
  features: FeaturePermissionStatus[];
  /** When the oldest of the stored answers was checked; null before any check. */
  checked_at: string | null;
  /** Every scope Google refused, in catalogue order: one list to paste into Google. */
  missing: string[];
  /** APIs Google said are turned off, once each, in catalogue order. */
  apis_off: GoogleApi[];
  /** The service account's Cloud project, when Helios has the key. */
  project_id: string | null;
  /** Google's page that turns on every API in `apis_off` at once; null when none is off. */
  enable_apis_link: string | null;
}

export function buildPermissionStatus(
  catalogue: PermissionFeature[],
  grants: ScopeGrant[],
  apiStates: ApiState[] = [],
  projectId: string | null = null,
): PermissionStatus {
  const byScope = new Map(grants.map((g) => [g.scope, g]));
  const byApi = new Map(apiStates.map((a) => [a.api, a]));
  const features = catalogue.map((f): FeaturePermissionStatus => {
    const scopes = f.scopes.map((s) => ({ scope: s.scope, reason: s.reason, granted: byScope.get(s.scope)?.granted ?? null }));
    const apiState = byApi.get(f.api.id);
    const api = { id: f.api.id, name: f.api.name, enabled: apiState?.enabled ?? null, checked: apiState !== undefined };
    const checked = f.scopes.every((s) => byScope.has(s.scope)) && api.checked;
    const missing = scopes.filter((s) => s.granted === false).map((s) => s.scope);
    let status: FeatureGrantStatus;
    // An opt-in feature that was not granted is a choice, not a fault.
    if (missing.length > 0 && f.opt_in) status = 'not_chosen';
    else if (missing.length > 0) status = 'missing';
    else if (api.enabled === false) status = 'api_off';
    else if (!checked) status = 'not_checked';
    else if (scopes.some((s) => s.granted !== true) || api.enabled !== true) status = 'unknown';
    else status = 'granted';
    return { id: f.id, name: f.name, does: f.does, without_it: f.without_it, required: f.required, opt_in: f.opt_in === true, status, scopes, missing, api };
  });
  const known = catalogue.flatMap((f) => f.scopes.map((s) => s.scope));
  const times = grants.filter((g) => known.includes(g.scope)).map((g) => g.checkedAt).sort();
  const apisOff = features
    .filter((f) => f.api.enabled === false)
    .map((f) => ({ id: f.api.id, name: f.api.name }))
    .filter((api, i, all) => all.findIndex((x) => x.id === api.id) === i);
  return {
    features,
    checked_at: times.length > 0 ? times[0] : null,
    // Opt-in features are left out: "copy the missing permissions" must never
    // hand an admin a mail scope they did not choose.
    missing: features.filter((f) => f.status !== 'not_chosen').flatMap((f) => f.missing),
    apis_off: apisOff,
    project_id: projectId,
    enable_apis_link: apisOff.length > 0 ? enableApisLink(apisOff.map((a) => a.id), projectId) : null,
  };
}

/** Google's answer to a token exchange for one scope: granted, refused, or unknown. */
export function classifyGrantError(error: unknown): { granted: false | null; error: string } {
  const e = error as any;
  const data = e?.response?.data;
  const code = typeof data?.error === 'string' ? data.error : '';
  const message = [code, data?.error_description, e?.message].filter(Boolean).join(': ') || String(error);
  // Google answers a scope that is not in the delegation list with unauthorized_client.
  if (code === 'unauthorized_client' || /unauthorized_client/i.test(String(e?.message ?? ''))) {
    return { granted: false, error: message.slice(0, 500) };
  }
  return { granted: null, error: message.slice(0, 500) };
}

/**
 * Google's answer to one small request to an API: on, turned off, or unknown.
 * Any answer from the API itself (even "not found" or "no access") means it is
 * on; only SERVICE_DISABLED / accessNotConfigured means it is turned off.
 */
export function classifyApiError(error: unknown): { enabled: boolean | null; error: string | null } {
  const e = error as any;
  const httpStatus = e?.response?.status;
  const body = e?.response?.data;
  const err = body?.error;
  // A token-exchange refusal (an OAuth error string) never reached the API.
  if (typeof err === 'string') {
    return { enabled: null, error: [err, body?.error_description].filter(Boolean).join(': ').slice(0, 500) };
  }
  const message = String((err && typeof err === 'object' ? err.message : undefined) ?? e?.message ?? error);
  const reasons = [
    ...((err?.errors ?? []) as any[]).map((x) => x?.reason),
    ...((err?.details ?? []) as any[]).map((x) => x?.reason),
  ].filter(Boolean);
  if (reasons.includes('SERVICE_DISABLED') || reasons.includes('accessNotConfigured') || /has not been used in project|it is disabled/i.test(message)) {
    return { enabled: false, error: message.slice(0, 500) };
  }
  // Google checks the token's scope before whether the API is on (seen live
  // 2026-12-01), so a scope refusal says nothing about the API.
  if (reasons.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') || reasons.includes('insufficientPermissions')) {
    return { enabled: null, error: message.slice(0, 500) };
  }
  if (typeof httpStatus === 'number') return { enabled: true, error: null };
  return { enabled: null, error: message.slice(0, 500) };
}
