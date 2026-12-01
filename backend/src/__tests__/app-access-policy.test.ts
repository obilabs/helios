/**
 * The workspace's setting for unconfigured third-party apps, worked out from
 * Google's Policy API answer. Never reads closed without Google saying so, never
 * takes a unit for the whole workspace without knowing it is the top level, and
 * never hides an org unit or group that is set differently.
 */
import { describe, it, expect } from '@jest/globals';
import {
  reduceUnconfiguredAppsPolicies, mapAccessLevel, accessLevelOf, UNCONFIGURED_APPS_FILTER,
  type GooglePolicy, type OrgUnitIds,
} from '../lib/app-access-policy.js';

const ROOT = '03ph8a2z1root';
const STAFF = '03ph8a2z2staff';
const UNITS: OrgUnitIds = { rootId: ROOT, rootName: 'Example Org', names: { [ROOT]: 'Example Org', [STAFF]: 'Staff' }, childCount: 1 };

const policy = (orgUnit: string | null, value: Record<string, unknown> | undefined, extra: Partial<GooglePolicy['policyQuery']> = {}, type = 'ADMIN'): GooglePolicy => ({
  name: `policies/${Math.random().toString(36).slice(2)}`,
  customer: 'customers/C0example',
  type,
  policyQuery: { ...(orgUnit ? { orgUnit: `orgUnits/${orgUnit}` } : {}), sortOrder: 1, ...extra },
  setting: { type: 'settings/api_controls.unconfigured_third_party_apps', ...(value ? { value } : {}) },
});

describe('access level mapping', () => {
  it("treats an absent or unspecified level as Google's default (any app can connect)", () => {
    for (const v of [undefined, null, '', 'ACCESS_LEVEL_UNSPECIFIED']) {
      expect(mapAccessLevel(v as any)).toMatchObject({ value: 'allow', isDefault: true, label: 'Allow' });
    }
  });

  it('maps the two documented choices and keeps anything else as written', () => {
    expect(mapAccessLevel('BLOCK_ALL')).toMatchObject({ value: 'block', isDefault: false, label: "Don't Allow" });
    expect(mapAccessLevel('ALLOW_SIGN_IN_ONLY')).toMatchObject({ value: 'sign_in_only', label: 'Allow Sign in with Google only' });
    expect(mapAccessLevel('SOMETHING_NEW')).toMatchObject({ value: 'other', label: 'SOMETHING_NEW', isDefault: false });
  });

  it('reads the level in camelCase (API) or snake_case (docs)', () => {
    expect(accessLevelOf(policy(ROOT, { accessLevel: 'BLOCK_ALL' }))).toBe('BLOCK_ALL');
    expect(accessLevelOf(policy(ROOT, { access_level: 'BLOCK_ALL' }))).toBe('BLOCK_ALL');
    expect(accessLevelOf(policy(ROOT, {}))).toBeUndefined();
  });

  it('asks Google for this one setting only', () => {
    expect(UNCONFIGURED_APPS_FILTER).toBe("setting.type.matches('^settings/api_controls\\\\.unconfigured_third_party_apps$')");
  });
});

describe('the workspace setting', () => {
  it("is Google's default when Google returns no policy for the top level", () => {
    const r = reduceUnconfiguredAppsPolicies([], UNITS);
    expect(r.workspace).toMatchObject({ kind: 'workspace', orgUnit: 'Example Org', setting: { value: 'allow', isDefault: true } });
    expect(r.exceptions).toEqual([]);
  });

  it('is closed when the top level is set to block', () => {
    const r = reduceUnconfiguredAppsPolicies([policy(ROOT, { accessLevel: 'BLOCK_ALL' })], UNITS);
    expect(r.workspace).toMatchObject({ orgUnit: 'Example Org', setting: { value: 'block', isDefault: false } });
  });

  it('takes the highest sortOrder that has the field (Merge)', () => {
    const r = reduceUnconfiguredAppsPolicies([
      policy(ROOT, { accessLevel: 'ALLOW_SIGN_IN_ONLY' }, { sortOrder: 1 }, 'SYSTEM'),
      policy(ROOT, { accessLevel: 'BLOCK_ALL' }, { sortOrder: 5 }),
      policy(ROOT, {}, { sortOrder: 9 }),
    ], UNITS);
    expect(r.workspace?.setting.value).toBe('block');
    expect(r.workspace?.sortOrder).toBe(5);
  });

  it('ignores other settings in the answer', () => {
    const other: GooglePolicy = { ...policy(ROOT, { accessLevel: 'BLOCK_ALL' }), setting: { type: 'settings/api_controls.internal_apps', value: { trustInternalApps: true } } };
    expect(reduceUnconfiguredAppsPolicies([other], UNITS)).toMatchObject({ policyCount: 0, workspace: { setting: { isDefault: true } } });
  });

  it('does not decide the workspace without knowing the top level', () => {
    const r = reduceUnconfiguredAppsPolicies([policy(ROOT, { accessLevel: 'BLOCK_ALL' })], { rootId: null, rootName: null, names: {}, childCount: 2 });
    expect(r.workspace).toBeNull();
    expect(r.exceptions).toHaveLength(1);
    expect(reduceUnconfiguredAppsPolicies([policy(ROOT, { accessLevel: 'BLOCK_ALL' })], null).workspace).toBeNull();
  });

  it('takes the only org unit as the top level when there are no sub-units', () => {
    const single: OrgUnitIds = { rootId: null, rootName: null, names: {}, childCount: 0 };
    expect(reduceUnconfiguredAppsPolicies([policy(ROOT, { accessLevel: 'BLOCK_ALL' })], single).workspace?.setting.value).toBe('block');
    expect(reduceUnconfiguredAppsPolicies([], single).workspace).toMatchObject({ setting: { value: 'allow', isDefault: true } });
  });

  it('accepts ids with or without the id: prefix', () => {
    const r = reduceUnconfiguredAppsPolicies([policy(ROOT, { accessLevel: 'BLOCK_ALL' })], { ...UNITS, rootId: `id:${ROOT}` });
    expect(r.workspace?.setting.value).toBe('block');
  });
});

describe('org units and groups set differently', () => {
  it('lists a sub-unit that is closed while the top level keeps the default', () => {
    const r = reduceUnconfiguredAppsPolicies([policy(STAFF, { accessLevel: 'BLOCK_ALL' })], UNITS);
    expect(r.workspace?.setting.isDefault).toBe(true);
    expect(r.exceptions).toEqual([expect.objectContaining({ kind: 'org_unit', orgUnit: 'Staff', setting: expect.objectContaining({ value: 'block' }) })]);
  });

  it('does not list a sub-unit that matches the top level', () => {
    const r = reduceUnconfiguredAppsPolicies([policy(ROOT, { accessLevel: 'BLOCK_ALL' }), policy(STAFF, { accessLevel: 'BLOCK_ALL' })], UNITS);
    expect(r.exceptions).toEqual([]);
  });

  it('never hides a sub-unit with no level under a closed top level (it may be open)', () => {
    const r = reduceUnconfiguredAppsPolicies([policy(ROOT, { accessLevel: 'BLOCK_ALL' }), policy(STAFF, { accessLevel: 'ACCESS_LEVEL_UNSPECIFIED' })], UNITS);
    expect(r.exceptions).toEqual([expect.objectContaining({ orgUnit: 'Staff', setting: expect.objectContaining({ value: 'allow', isDefault: true }) })]);
  });

  it('lists group and conditional policies apart from org units', () => {
    const r = reduceUnconfiguredAppsPolicies([
      policy(ROOT, { accessLevel: 'BLOCK_ALL' }),
      policy(null, { accessLevel: 'ALLOW_SIGN_IN_ONLY' }, { group: 'groups/01abc' }),
      policy(ROOT, { accessLevel: 'ALLOW_SIGN_IN_ONLY' }, { query: "entity.licenses.exists(license, license in ['/product/x/sku/y'])" }),
    ], UNITS);
    expect(r.workspace?.setting.value).toBe('block');
    expect(r.exceptions.map((e) => e.kind).sort()).toEqual(['conditional', 'group']);
    expect(r.exceptions.find((e) => e.kind === 'group')?.group).toBe('groups/01abc');
  });

  // Shape of a real Policy API answer: every policy carries a query naming its
  // org unit, and the top level has SYSTEM policies under the admin's one.
  const ouQuery = (id: string) => `entity.org_units.exists(org_unit, org_unit.org_unit_id == orgUnitId('${id}'))`;

  it("reads the top level from policies whose query only names the org unit", () => {
    const r = reduceUnconfiguredAppsPolicies([
      policy(ROOT, { accessLevel: 'BLOCK_ALL', accessLevelUnder18: 'ACCESS_LEVEL_UNDER18_UNSPECIFIED' }, { query: ouQuery(ROOT), sortOrder: 201.00339 }),
      policy(ROOT, { accessLevel: 'ACCESS_LEVEL_UNSPECIFIED' }, { query: ouQuery(ROOT), sortOrder: 100.00001 }, 'SYSTEM'),
      policy(ROOT, { accessLevel: 'ACCESS_LEVEL_UNSPECIFIED' }, { query: ouQuery(ROOT), sortOrder: 100.00002 }, 'SYSTEM'),
    ], UNITS);
    expect(r.workspace).toMatchObject({ kind: 'workspace', orgUnit: 'Example Org', sortOrder: 201.00339, setting: { value: 'block' } });
    expect(r.exceptions).toEqual([]);
    expect(r.policyCount).toBe(3);
  });

  it('keeps a licence condition on an org unit as conditional', () => {
    const r = reduceUnconfiguredAppsPolicies([
      policy(ROOT, { accessLevel: 'BLOCK_ALL' }, { query: ouQuery(ROOT) }),
      policy(ROOT, { accessLevel: 'ALLOW_SIGN_IN_ONLY' }, { query: `${ouQuery(ROOT)} && entity.licenses.exists(license, license in ['/product/x/sku/y'])` }),
    ], UNITS);
    expect(r.workspace?.setting.value).toBe('block');
    expect(r.exceptions).toEqual([expect.objectContaining({ kind: 'conditional', setting: expect.objectContaining({ value: 'sign_in_only' }) })]);
  });

  it('lists a sub-unit whose query only names it as an org unit, not a condition', () => {
    const r = reduceUnconfiguredAppsPolicies([
      policy(ROOT, { accessLevel: 'BLOCK_ALL' }, { query: ouQuery(ROOT) }),
      policy(STAFF, { accessLevel: 'ALLOW_SIGN_IN_ONLY' }, { query: ouQuery(STAFF) }),
    ], UNITS);
    expect(r.exceptions).toEqual([expect.objectContaining({ kind: 'org_unit', orgUnit: 'Staff' })]);
  });

  it("names an org unit Helios does not know by Google's id", () => {
    const r = reduceUnconfiguredAppsPolicies([policy('03unknown', { accessLevel: 'BLOCK_ALL' })], UNITS);
    expect(r.exceptions[0].orgUnit).toBe('orgUnits/03unknown');
  });
});
