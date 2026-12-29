/**
 * Google Workspace organizational units for the Org Units page and the
 * pickers (Add user). Every page of `GET /google-workspace/org-units/:org`
 * (`{ data: [...], next_cursor }`), read through lib/googleWorkspaceApi.
 */
import { listGoogleOrgUnits, syncGoogleOrgUnits, type GoogleOrgUnit } from './googleWorkspaceApi';

export interface OrgUnitRow {
  id: string;
  name: string;
  path: string;
  parentPath: string | null;
  /** Google accounts in this unit, not the units under it. */
  platformAccountCount: number;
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

export function toOrgUnitRow(unit: GoogleOrgUnit, now = new Date().toISOString()): OrgUnitRow {
  return {
    id: unit.id,
    name: unit.name,
    path: unit.path,
    parentPath: unit.parent_path || '/',
    platformAccountCount: unit.platform_account_count || 0,
    childCount: 0,
    platform: 'google_workspace',
    description: unit.description || '',
    syncStatus: 'synced',
    lastSynced: now,
  };
}

/** Every organizational unit, as the Org Units page shows them. */
export async function loadOrgUnitRows(organizationId: string): Promise<OrgUnitRow[]> {
  const units = await listGoogleOrgUnits(organizationId);
  const now = new Date().toISOString();
  return units.map((unit) => toOrgUnitRow(unit, now));
}

/** Every organizational unit for a picker, with the root (`/`) always first. */
export type OrgUnitChoice = Pick<GoogleOrgUnit, 'id' | 'path'>;

export async function orgUnitChoices(organizationId: string): Promise<OrgUnitChoice[]> {
  const units = await listGoogleOrgUnits(organizationId);
  return units.some((o) => o.path === '/') ? units : [{ id: 'root', path: '/' }, ...units];
}

/** Read the units from Google again; throws (ApiError) when that fails. */
export const syncOrgUnits = (organizationId: string) => syncGoogleOrgUnits(organizationId);
