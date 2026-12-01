/**
 * The workspace's setting for unconfigured third-party apps, read from Google's
 * Cloud Identity Policy API (setting type `api_controls.unconfigured_third_party_apps`).
 *
 * The admin log (slice 1) shows a change of this setting; it cannot show a
 * workspace that never changed it, because Google writes no event for a
 * default. The Policy API returns the setting as it stands, so the register can
 * say "any app can connect" from Google's own answer rather than from the
 * absence of an event.
 *
 * Rules, as for the rest of the register:
 *   - The top level decides "the whole workspace" only when Helios knows which
 *     org unit is the top level. Without it, nothing is taken as the workspace.
 *   - A policy with no access level at the top level is Google's default, which
 *     lets any app connect. It is labelled as the default, never as a choice.
 *   - Org units or groups set differently are listed, never averaged away.
 *   - Values Helios has not seen are kept as Google wrote them.
 *
 * Google reduces policies with the "Merge" rule for this setting: per field,
 * the value from the policy with the greatest sortOrder that has the field.
 */
import type { UnconfiguredAppsValue } from './app-access-events.js';

export const UNCONFIGURED_APPS_SETTING = 'api_controls.unconfigured_third_party_apps';

/** The filter Helios sends to policies.list: only this one setting. */
export const UNCONFIGURED_APPS_FILTER = `setting.type.matches('^settings/api_controls\\\\.unconfigured_third_party_apps$')`;

/** A policy as policies.list returns it (only the fields Helios reads). */
export interface GooglePolicy {
  name?: string;
  customer?: string;
  type?: string;
  policyQuery?: { orgUnit?: string; group?: string; query?: string; sortOrder?: number };
  setting?: { type?: string; value?: Record<string, unknown> };
}

/** Org units by id, as the Directory API gives them (`id:` prefix allowed). */
export interface OrgUnitIds {
  rootId: string | null;
  rootName: string | null;
  /** Every org unit Helios knows, the top level included: id -> name. */
  names: Record<string, string>;
  /**
   * How many org units sit below the top level. Google's list leaves the top
   * level out, so with none below it Helios cannot learn its id; then the only
   * org unit a policy can name is the top level.
   */
  childCount?: number;
}

/** Same wording as Google's admin log, so the log and the settings read alike. */
const LABELS: Record<string, string> = {
  ALLOW: 'Allow',
  ALLOW_SIGN_IN_ONLY: 'Allow Sign in with Google only',
  BLOCK_ALL: "Don't Allow",
};

export interface PolicySettingValue {
  value: UnconfiguredAppsValue;
  /** Google's enum, or null when the field is absent (Google's default). */
  accessLevel: string | null;
  /** The label shown to the admin. */
  label: string;
  isDefault: boolean;
}

/** Map the Policy API's access level. Absent or unspecified is Google's default: allow any. */
export function mapAccessLevel(level: string | null | undefined): PolicySettingValue {
  if (level === undefined || level === null || level === '' || level === 'ACCESS_LEVEL_UNSPECIFIED') {
    return { value: 'allow', accessLevel: level ?? null, label: LABELS.ALLOW, isDefault: true };
  }
  if (level === 'BLOCK_ALL') return { value: 'block', accessLevel: level, label: LABELS.BLOCK_ALL, isDefault: false };
  if (level === 'ALLOW_SIGN_IN_ONLY') return { value: 'sign_in_only', accessLevel: level, label: LABELS.ALLOW_SIGN_IN_ONLY, isDefault: false };
  return { value: 'other', accessLevel: level, label: level, isDefault: false };
}

/** The access level on one policy; Google's JSON uses camelCase, the docs snake_case. */
export function accessLevelOf(p: GooglePolicy): string | undefined {
  const v = p.setting?.value ?? {};
  const raw = (v as any).accessLevel ?? (v as any).access_level;
  return typeof raw === 'string' ? raw : undefined;
}

const stripId = (id: string | null | undefined) => (id ? String(id).replace(/^id:/, '').replace(/^orgUnits\//, '') : null);

// Google fills `policyQuery.query` on every policy, including plain org unit
// ones: `entity.org_units.exists(org_unit, org_unit.org_unit_id == orgUnitId('...'))`.
// Only what is left after the org unit and group clauses is a real condition.
const ORG_UNIT_CLAUSE = /entity\.org_units\.exists\(\s*org_unit\s*,\s*org_unit\.org_unit_id\s*==\s*orgUnitId\(\s*['"][^'"]*['"]\s*\)\s*\)/g;
const GROUP_CLAUSE = /entity\.groups\.exists\(\s*group\s*,\s*group\.group_id\s*==\s*groupId\(\s*['"][^'"]*['"]\s*\)\s*\)/g;

/** The part of a policy query that limits it to some users (a licence, say), or null. */
export function conditionOf(query: string | null | undefined): string | null {
  if (!query || query.trim() === '') return null;
  const rest = query.replace(ORG_UNIT_CLAUSE, '').replace(GROUP_CLAUSE, '').replace(/&&/g, '').replace(/[()\s]/g, '');
  return rest === '' ? null : query;
}

function isThisSetting(p: GooglePolicy): boolean {
  const t = p.setting?.type ?? '';
  return t === `settings/${UNCONFIGURED_APPS_SETTING}` || t === UNCONFIGURED_APPS_SETTING;
}

/** Highest sortOrder first; a policy without one sorts last. */
const bySortOrderDesc = (a: GooglePolicy, b: GooglePolicy) =>
  (b.policyQuery?.sortOrder ?? -Infinity) - (a.policyQuery?.sortOrder ?? -Infinity);

/** Merge: the value from the highest-sortOrder policy that has the field. */
function reduce(policies: GooglePolicy[]): { level: string | undefined; sortOrder: number | null } {
  for (const p of [...policies].sort(bySortOrderDesc)) {
    const level = accessLevelOf(p);
    if (level !== undefined) return { level, sortOrder: p.policyQuery?.sortOrder ?? null };
  }
  return { level: undefined, sortOrder: null };
}

export interface PolicyTarget {
  kind: 'workspace' | 'org_unit' | 'group' | 'conditional';
  /** Org unit name when known, else Google's id (`orgUnits/...`). */
  orgUnit: string | null;
  orgUnitId: string | null;
  /** Google's group resource name (`groups/...`) for a group policy. */
  group: string | null;
  setting: PolicySettingValue;
  sortOrder: number | null;
}

export interface PolicyPosture {
  /** The top level's setting; null when Helios cannot tell which org unit is the top level. */
  workspace: PolicyTarget | null;
  /** Org units, groups and conditional policies whose value differs from the top level's. */
  exceptions: PolicyTarget[];
  /** How many policies for this setting Google returned. */
  policyCount: number;
}

/**
 * Work out the setting for the whole workspace and the places set differently.
 * Pure: the caller supplies the policies and the org unit ids.
 */
export function reduceUnconfiguredAppsPolicies(all: GooglePolicy[], units: OrgUnitIds | null): PolicyPosture {
  const policies = (all || []).filter(isThisSetting);
  let rootId = stripId(units?.rootId);
  if (!rootId && units && units.childCount === 0) {
    const named = new Set(policies.filter((p) => !p.policyQuery?.group).map((p) => stripId(p.policyQuery?.orgUnit)).filter(Boolean));
    if (named.size === 1) rootId = [...named][0];
  }
  const nameOf = (id: string | null) => (id && units?.names ? (units.names[id] ?? units.names[`id:${id}`] ?? null) : null);

  const targetOf = (p: GooglePolicy) => {
    const q = p.policyQuery ?? {};
    const orgUnitId = stripId(q.orgUnit);
    // A policy with a licence (or other) condition applies to some users only.
    const condition = conditionOf(q.query);
    const kind: PolicyTarget['kind'] = q.group ? 'group' : condition ? 'conditional' : orgUnitId && rootId && orgUnitId === rootId ? 'workspace' : 'org_unit';
    return { kind, orgUnitId, group: q.group ?? null, key: `${kind}\u0000${orgUnitId ?? ''}\u0000${q.group ?? ''}\u0000${condition ?? ''}` };
  };

  const groups = new Map<string, GooglePolicy[]>();
  for (const p of policies) {
    const { key } = targetOf(p);
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }

  const targets: PolicyTarget[] = [...groups.values()].map((list) => {
    const { kind, orgUnitId, group } = targetOf(list[0]);
    const { level, sortOrder } = reduce(list);
    return {
      kind,
      orgUnit: nameOf(orgUnitId) ?? (orgUnitId ? `orgUnits/${orgUnitId}` : null),
      orgUnitId,
      group,
      setting: mapAccessLevel(level),
      sortOrder,
    };
  });

  let workspace: PolicyTarget | null = null;
  // With no sub-units, the top level is the only org unit, even before Helios knows its id.
  if (rootId || units?.childCount === 0) {
    workspace = targets.find((t) => t.kind === 'workspace')
      // No policy for the top level at all: Google's default applies.
      ?? { kind: 'workspace', orgUnit: units?.rootName ?? nameOf(rootId), orgUnitId: rootId, group: null, setting: mapAccessLevel(undefined), sortOrder: null };
  }

  const others = targets.filter((t) => t.kind !== 'workspace');
  const exceptions = workspace
    // A sub-unit policy with no access level may be an override back to Google's
    // default (the API has no explicit "allow" value) or may only inherit. Not
    // seen on a real tenant yet, so it is listed when it differs, never hidden:
    // hiding it could show a closed workspace with an open org unit.
    ? others.filter((t) => t.setting.value !== workspace!.setting.value)
    : others;
  exceptions.sort((a, b) => (a.orgUnit ?? a.group ?? '').localeCompare(b.orgUnit ?? b.group ?? ''));

  return { workspace, exceptions, policyCount: policies.length };
}
