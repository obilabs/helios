/**
 * What Helios knows about a person beyond core's person item: their account's
 * state and roles, the Google and Microsoft 365 accounts linked to them, and
 * profile extras. Served by GET /organization/users/details (one row per person
 * of the list, same filters and order) and GET /organization/users/:id/details.
 *
 * No secret is ever selected here: no password, token, key or setup link.
 */
import { db } from '../database/connection.js';
import { isoOrNull } from './core-items.js';
import { googleSetupRemainingMs } from './google-setup.js';

/** The Helios columns of a person (FROM person_directory ou). */
export const PERSON_DETAILS_COLUMNS = `ou.id, ou.status, ou.is_active, ou.role, ou.role_names, ou.has_guest_account,
  ou.is_external_admin, ou.account_purpose, ou.account_status,
  ou.google_workspace_id, ou.google_workspace_state, ou.google_workspace_sync_status, ou.google_workspace_last_sync,
  ou.google_workspace_is_guest_account,
  ou.microsoft_365_id, ou.microsoft_365_upn, ou.microsoft_365_sync_status, ou.microsoft_365_last_sync,
  ou.microsoft_365_is_guest_account,
  ou.last_sign_in_at,
  ou.bio, ou.timezone, ou.preferred_language, ou.work_phone_extension, ou.professional_designations,
  ou.organizational_unit,
  (SELECT dd.org_unit_path FROM helios_department_details dd WHERE dd.department_id = ou.department_id) AS org_unit_path,
  ou.github_username, ou.slack_user_id, ou.jumpcloud_user_id, ou.associate_id, ou.email`;

/** What the Google Workspace directory cache says about a linked account. */
export interface GoogleCacheView {
  google_id: string;
  department: string | null;
  org_unit_path: string | null;
  job_title_name: string | null;
  last_sign_in_at: string | null;
  is_suspended: boolean;
}

export interface PersonDetails {
  id: string;
  status: string;
  is_active: boolean;
  role: string | null;
  role_names: string[];
  /**
   * Google Workspace or Microsoft 365 reports one of the person's accounts as a
   * guest. Whether they are staff or a contact is `person_type` on the person item.
   */
  has_guest_account: boolean;
  is_external_admin: boolean;
  account_purpose: string;
  account_status: string | null;
  platforms: string[];
  source: 'google_workspace' | 'microsoft_365' | 'local';
  google_workspace_id: string | null;
  google_workspace_state: string | null;
  google_workspace_sync_status: string | null;
  google_workspace_last_sync: string | null;
  /** Null without a Google Workspace account. */
  google_workspace_is_guest_account: boolean | null;
  microsoft_365_id: string | null;
  microsoft_365_upn: string | null;
  microsoft_365_sync_status: string | null;
  microsoft_365_last_sync: string | null;
  /** Null without a Microsoft 365 account. */
  microsoft_365_is_guest_account: boolean | null;
  last_sign_in_at: string | null;
  bio: string | null;
  timezone: string | null;
  preferred_language: string | null;
  work_phone_extension: string | null;
  professional_designations: unknown;
  organizational_unit: string | null;
  org_unit_path: string | null;
  github_username: string | null;
  slack_user_id: string | null;
  jumpcloud_user_id: string | null;
  associate_id: string | null;
  google: GoogleCacheView | null;
  /** A Google account Helios created moments ago refuses changes for a while. */
  google_setup_remaining_ms: number | null;
  /** Only on a single person's details (GET /users/:id/details). */
  alternate_email?: string | null;
}

const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** A person_directory row (PERSON_DETAILS_COLUMNS) as details, before the Google cache is read. */
export function personDetails(row: Record<string, unknown>): PersonDetails {
  const platforms: string[] = [];
  if (row.google_workspace_id) platforms.push('google_workspace');
  if (row.microsoft_365_id) platforms.push('microsoft_365');
  if (platforms.length === 0) platforms.push('local');
  const left = row.email ? googleSetupRemainingMs(String(row.email)) : 0;
  return {
    id: String(row.id),
    status: String(row.status ?? 'active'),
    is_active: row.is_active === true,
    role: text(row.role),
    role_names: Array.isArray(row.role_names) ? row.role_names.map(String) : [],
    has_guest_account: row.has_guest_account === true,
    is_external_admin: row.is_external_admin === true,
    account_purpose: String(row.account_purpose ?? 'person'),
    account_status: text(row.account_status),
    platforms,
    source: row.google_workspace_id ? 'google_workspace' : row.microsoft_365_id ? 'microsoft_365' : 'local',
    google_workspace_id: text(row.google_workspace_id),
    google_workspace_state: text(row.google_workspace_state),
    google_workspace_sync_status: text(row.google_workspace_sync_status),
    google_workspace_last_sync: isoOrNull(row.google_workspace_last_sync),
    google_workspace_is_guest_account: row.google_workspace_id ? row.google_workspace_is_guest_account === true : null,
    microsoft_365_id: text(row.microsoft_365_id),
    microsoft_365_upn: text(row.microsoft_365_upn),
    microsoft_365_sync_status: text(row.microsoft_365_sync_status),
    microsoft_365_last_sync: isoOrNull(row.microsoft_365_last_sync),
    microsoft_365_is_guest_account: row.microsoft_365_id ? row.microsoft_365_is_guest_account === true : null,
    last_sign_in_at: isoOrNull(row.last_sign_in_at),
    bio: text(row.bio),
    timezone: text(row.timezone),
    preferred_language: text(row.preferred_language),
    work_phone_extension: text(row.work_phone_extension),
    professional_designations: row.professional_designations ?? null,
    organizational_unit: text(row.organizational_unit),
    org_unit_path: text(row.org_unit_path),
    github_username: text(row.github_username),
    slack_user_id: text(row.slack_user_id),
    jumpcloud_user_id: text(row.jumpcloud_user_id),
    associate_id: text(row.associate_id),
    google: null,
    google_setup_remaining_ms: left > 0 ? left : null,
  };
}

/** The last segment of an org unit path ("/Staff/Sales" -> "Sales"). */
function departmentFromOrgUnit(path: string | null): string | null {
  if (!path) return null;
  const segments = path.split('/').filter((s) => s.trim());
  return segments.length > 0 ? segments[segments.length - 1]! : null;
}

/** Whether the organization has the Google Workspace module switched on. */
export async function googleModuleEnabled(organizationId: string): Promise<boolean> {
  const r = await db.query(
    `SELECT om.is_enabled FROM organization_modules om JOIN modules m ON m.id = om.module_id
      WHERE om.organization_id = $1 AND m.slug = 'google_workspace'`,
    [organizationId],
  );
  return r.rows.length > 0 && r.rows[0].is_enabled === true;
}

/**
 * Adds what the Google directory cache says to each person linked to Google
 * (matched by Google id, else by address). A suspension in Google is shown as
 * suspended, except for someone deleted in Helios.
 */
export async function withGoogleCache(organizationId: string, rows: PersonDetails[], emails: Map<string, string>): Promise<PersonDetails[]> {
  if (rows.length === 0 || !(await googleModuleEnabled(organizationId))) return rows;
  const googleIds = rows.map((r) => r.google_workspace_id).filter((x): x is string => !!x);
  const addresses = [...emails.values()].map((e) => e.toLowerCase());
  const cache = await db.query(
    `SELECT google_id, LOWER(email) AS email, department, org_unit_path, job_title_name, last_login_time, is_suspended
       FROM gw_synced_users
      WHERE organization_id = $1 AND (google_id = ANY($2::text[]) OR LOWER(email) = ANY($3::text[]))`,
    [organizationId, googleIds, addresses],
  );
  const byGoogleId = new Map<string, any>();
  const byEmail = new Map<string, any>();
  for (const c of cache.rows) {
    if (c.google_id) byGoogleId.set(String(c.google_id), c);
    if (c.email) byEmail.set(String(c.email), c);
  }
  return rows.map((r) => {
    const email = emails.get(r.id)?.toLowerCase();
    const c = (r.google_workspace_id ? byGoogleId.get(r.google_workspace_id) : undefined) ?? (email ? byEmail.get(email) : undefined);
    if (!c) return r;
    const out: PersonDetails = {
      ...r,
      platforms: r.platforms.includes('google_workspace')
        ? r.platforms
        : [...r.platforms.filter((p) => p !== 'local'), 'google_workspace'],
      google: {
        google_id: String(c.google_id),
        department: c.department || departmentFromOrgUnit(c.org_unit_path),
        org_unit_path: text(c.org_unit_path),
        job_title_name: text(c.job_title_name),
        last_sign_in_at: isoOrNull(c.last_login_time),
        is_suspended: c.is_suspended === true,
      },
    };
    if (c.is_suspended === true && r.status !== 'deleted') {
      out.status = 'suspended';
      out.is_active = false;
    }
    return out;
  });
}

/** One Google Workspace account in the directory cache that no person in Helios holds. */
export interface UnlinkedGoogleAccount {
  id: string;
  google_id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  display_name: string | null;
  is_admin: boolean;
  is_suspended: boolean;
  org_unit_path: string | null;
  department: string | null;
  job_title_name: string | null;
  last_sign_in_at: string | null;
  created_at: string | null;
}

export function unlinkedGoogleAccount(row: any): UnlinkedGoogleAccount {
  return {
    id: row.id,
    google_id: String(row.google_id),
    email: String(row.email),
    first_name: text(row.given_name),
    last_name: text(row.family_name),
    display_name: text(row.full_name),
    is_admin: row.is_admin === true,
    is_suspended: row.is_suspended === true,
    org_unit_path: text(row.org_unit_path),
    department: row.department || departmentFromOrgUnit(row.org_unit_path),
    job_title_name: text(row.job_title_name),
    last_sign_in_at: isoOrNull(row.last_login_time),
    created_at: isoOrNull(row.creation_time),
  };
}
