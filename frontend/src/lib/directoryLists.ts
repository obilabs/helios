/**
 * The directory lists (departments, locations, cost centers, job titles) as
 * the screens use them.
 *
 * Each list route serves @obilabs/core's item (snake_case, paged with
 * `next_cursor`), and Helios's own figures per item on `<list>/details`
 * (people counts, a department's Google org unit, a location's kind and
 * address). These loaders read every page and join the two, so a screen gets
 * one row per item.
 */
import type { CostCenter, Department, JobTitle, Location } from '@obilabs/core';
import { api, apiAll } from '../config/api';

const BASE = '/api/v1/organization';
/** The largest page a list route serves: fewer round trips for a full list. */
const FULL = '?limit=500';

/** id and name, for a picker. */
export interface NamedItem {
  id: string;
  name: string;
}

export interface DepartmentRow {
  id: string;
  name: string;
  description: string | null;
  parentDepartmentId: string | null;
  parentDepartmentName: string | null;
  orgUnitId: string | null;
  orgUnitPath: string | null;
  autoSyncToOu: boolean;
  isActive: boolean;
  userCount: number;
  createdAt: string;
}

export type LocationKind = 'headquarters' | 'office' | 'remote' | 'region' | 'warehouse' | 'datacenter';

export interface LocationRow {
  id: string;
  name: string;
  code: string | null;
  /** The Helios kind (headquarters, office, ...), not core's location type. */
  type: LocationKind;
  description: string | null;
  parentId: string | null;
  parentName: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  stateProvince: string | null;
  postalCode: string | null;
  country: string | null;
  timezone: string | null;
  latitude: number | null;
  longitude: number | null;
  isActive: boolean;
  userCount: number;
  createdAt: string;
}

export interface CostCenterRow {
  id: string;
  code: string | null;
  name: string;
  description: string | null;
  isActive: boolean;
  userCount: number;
  createdAt: string;
}

export interface JobTitleRow {
  id: string;
  name: string;
  description: string | null;
  isActive: boolean;
  userCount: number;
}

interface DepartmentDetails {
  id: string;
  org_unit_id: string | null;
  org_unit_path: string | null;
  auto_sync_to_ou: boolean;
  person_count: number;
}

interface LocationDetails {
  id: string;
  kind: LocationKind;
  description: string | null;
  city: string | null;
  state_province: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
  person_count: number;
}

interface CountDetails {
  id: string;
  person_count: number;
}

function byId<T extends { id: string }>(rows: T[] | undefined): Map<string, T> {
  return new Map((rows ?? []).map((r) => [r.id, r]));
}

/** Every item of a list route (all pages). */
export function listAll<T>(segment: string): Promise<T[]> {
  return apiAll<T>(`${BASE}/${segment}${FULL}`);
}

/** id and name of every item, for a picker. */
export async function listNames(segment: 'departments' | 'locations' | 'cost-centers' | 'job-titles'): Promise<NamedItem[]> {
  const rows = await listAll<NamedItem>(segment);
  return rows.map((r) => ({ id: r.id, name: r.name }));
}

export async function loadDepartments(): Promise<DepartmentRow[]> {
  const [items, details] = await Promise.all([
    listAll<Department>('departments'),
    api<DepartmentDetails[]>(`${BASE}/departments/details`),
  ]);
  const extra = byId(details);
  const names = new Map(items.map((d) => [d.id, d.name]));
  return items.map((d) => {
    const x = extra.get(d.id);
    return {
      id: d.id,
      name: d.name,
      description: d.description,
      parentDepartmentId: d.parent_id,
      parentDepartmentName: d.parent_id ? names.get(d.parent_id) ?? null : null,
      orgUnitId: x?.org_unit_id ?? null,
      orgUnitPath: x?.org_unit_path ?? null,
      autoSyncToOu: x?.auto_sync_to_ou ?? false,
      isActive: d.is_active,
      userCount: x?.person_count ?? 0,
      createdAt: d.created_at,
    };
  });
}

export async function loadLocations(): Promise<LocationRow[]> {
  const [items, details] = await Promise.all([
    listAll<Location>('locations'),
    api<LocationDetails[]>(`${BASE}/locations/details`),
  ]);
  const extra = byId(details);
  return items.map((l) => {
    const x = extra.get(l.id);
    return {
      id: l.id,
      name: l.name,
      code: l.code,
      type: x?.kind ?? 'office',
      description: x?.description ?? null,
      parentId: l.parent_id,
      parentName: l.parent_name,
      addressLine1: l.address_line1,
      addressLine2: l.address_line2,
      city: x?.city ?? null,
      stateProvince: x?.state_province ?? null,
      postalCode: l.postal_code,
      country: x?.country ?? null,
      timezone: l.timezone,
      latitude: x?.latitude ?? null,
      longitude: x?.longitude ?? null,
      isActive: l.is_active,
      userCount: x?.person_count ?? 0,
      createdAt: l.created_at,
    };
  });
}

export async function loadCostCenters(): Promise<CostCenterRow[]> {
  const [items, details] = await Promise.all([
    listAll<CostCenter>('cost-centers'),
    api<CountDetails[]>(`${BASE}/cost-centers/details`),
  ]);
  const extra = byId(details);
  return items.map((c) => ({
    id: c.id,
    code: c.code,
    name: c.name,
    description: c.description,
    isActive: c.is_active,
    userCount: extra.get(c.id)?.person_count ?? 0,
    createdAt: c.created_at,
  }));
}

export async function loadJobTitles(): Promise<JobTitleRow[]> {
  const [items, details] = await Promise.all([
    listAll<JobTitle>('job-titles'),
    api<CountDetails[]>(`${BASE}/job-titles/details`),
  ]);
  const extra = byId(details);
  return items.map((j) => ({
    id: j.id,
    name: j.name,
    description: j.description,
    isActive: j.is_active,
    userCount: extra.get(j.id)?.person_count ?? 0,
  }));
}
