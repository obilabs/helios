/**
 * Google Workspace organizational units for the Org Units page and the
 * pickers (Add user). Every page of `GET /google-workspace/org-units/:org`
 * (`{ data: [...], next_cursor }`), read through lib/googleWorkspaceApi.
 */
import { listGoogleOrgUnits, syncGoogleOrgUnits } from './googleWorkspaceApi';

export interface OrgUnitRow {
  id: string;
  name: string;
  path: string;
  parentPath: string | null;
  userCount: number;
  childCount: number;
  platform: string;
  description: string;
  syncStatus?: 'synced' | 'modified' | 'manual' | 'conflict';
  lastSynced?: string;
  location?: {
    name?: string;
    city?: string;
    country?: string;
  };
}

/** One unit as the backend sends it (Google's names or Helios's). */
type RawOrgUnit = Record<string, any>;

export function toOrgUnitRow(unit: RawOrgUnit, now = new Date().toISOString()): OrgUnitRow {
  return {
    id: unit.orgUnitId || unit.id,
    name: unit.name,
    path: unit.orgUnitPath || unit.path,
    parentPath: unit.parentOrgUnitPath || unit.parentPath || '/',
    userCount: unit.userCount || 0,
    childCount: unit.childCount || 0,
    platform: 'google_workspace',
    description: unit.description || '',
    syncStatus: 'synced',
    lastSynced: unit.lastSynced || now,
  };
}

/** Every organizational unit, as the Org Units page shows them. */
export async function loadOrgUnitRows(organizationId: string): Promise<OrgUnitRow[]> {
  const units = await listGoogleOrgUnits<RawOrgUnit>(organizationId);
  const now = new Date().toISOString();
  return units.map((unit) => toOrgUnitRow(unit, now));
}

/** Every organizational unit for a picker, with the root (`/`) always first. */
export type OrgUnitChoice = { id?: string; path: string; [key: string]: any };

export async function orgUnitChoices(organizationId: string): Promise<OrgUnitChoice[]> {
  const units = await listGoogleOrgUnits<OrgUnitChoice>(organizationId);
  return units.some((o) => o.path === '/') ? units : [{ id: 'root', path: '/' }, ...units];
}

/** Read the units from Google again; throws (ApiError) when that fails. */
export const syncOrgUnits = (organizationId: string) => syncGoogleOrgUnits(organizationId);
