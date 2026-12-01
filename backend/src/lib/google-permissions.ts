/**
 * Which features Google has granted Helios, worked out from the per-scope
 * grant check (google_scope_grants). Pure: the caller supplies the catalogue
 * and the stored answers.
 *
 * A feature is on only when every one of its scopes was granted. A scope the
 * check could not answer is never counted as granted; a feature with no check
 * yet reads "not checked", never "on".
 */
import type { PermissionFeature } from '../config/google-scopes.js';

export interface ScopeGrant {
  scope: string;
  /** true: granted; false: Google refused it; null: the check could not tell. */
  granted: boolean | null;
  error: string | null;
  checkedAt: string;
}

export type FeatureGrantStatus = 'granted' | 'missing' | 'unknown' | 'not_checked';

export interface FeaturePermissionStatus {
  id: string;
  name: string;
  does: string;
  withoutIt: string | null;
  required: boolean;
  status: FeatureGrantStatus;
  scopes: Array<{ scope: string; reason: string; granted: boolean | null }>;
  /** Scopes Google refused: what the admin needs to add. */
  missing: string[];
}

export interface PermissionStatus {
  features: FeaturePermissionStatus[];
  /** When the oldest of the stored answers was checked; null before any check. */
  checkedAt: string | null;
  /** Every scope Google refused, in catalogue order: one list to paste into Google. */
  missing: string[];
}

export function buildPermissionStatus(catalogue: PermissionFeature[], grants: ScopeGrant[]): PermissionStatus {
  const byScope = new Map(grants.map((g) => [g.scope, g]));
  const features = catalogue.map((f): FeaturePermissionStatus => {
    const scopes = f.scopes.map((s) => ({ scope: s.scope, reason: s.reason, granted: byScope.get(s.scope)?.granted ?? null }));
    const checked = f.scopes.every((s) => byScope.has(s.scope));
    const missing = scopes.filter((s) => s.granted === false).map((s) => s.scope);
    let status: FeatureGrantStatus;
    if (!checked) status = 'not_checked';
    else if (missing.length > 0) status = 'missing';
    else if (scopes.some((s) => s.granted !== true)) status = 'unknown';
    else status = 'granted';
    return { id: f.id, name: f.name, does: f.does, withoutIt: f.withoutIt, required: f.required, status, scopes, missing };
  });
  const known = catalogue.flatMap((f) => f.scopes.map((s) => s.scope));
  const times = grants.filter((g) => known.includes(g.scope)).map((g) => g.checkedAt).sort();
  return {
    features,
    checkedAt: times.length > 0 ? times[0] : null,
    missing: features.flatMap((f) => f.missing),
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
