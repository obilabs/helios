/**
 * Items in the @obilabs/core reply shapes (job titles, cost
 * centers, departments, locations, groups, API keys, people): the columns each route selects and the
 * mapper that turns a row into exactly the core item, nothing more.
 *
 * Core items are strict: Helios's own figures (people counts, the Google
 * org-unit link of a department, the kind and address of a location) are not
 * part of them. Each router serves those from its `/details` route.
 */
import type {
  ApiKey, CostCenter, Department, Group, GroupMember, GroupRule, JobTitle, Location, Organization, Person,
} from '@obilabs/core';

/** A timestamp column as core's ISO text (null stays null). */
export function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value as string | Date).toISOString();
}

function iso(value: unknown): string {
  return new Date(value as string | Date).toISOString();
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

// ---------------------------------------------------------------------------
// Job titles
// ---------------------------------------------------------------------------

export const JOB_TITLE_COLUMNS = `jt.id, jt.name, jt.description, jt.is_active, jt.created_at, jt.updated_at`;

export function jobTitleItem(row: any): JobTitle {
  return {
    id: row.id,
    name: row.name,
    description: textOrNull(row.description),
    is_active: Boolean(row.is_active),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Cost centers
// ---------------------------------------------------------------------------

export const COST_CENTER_COLUMNS = `cc.id, cc.code, cc.name, cc.description, cc.is_active, cc.created_at, cc.updated_at`;

export function costCenterItem(row: any): CostCenter {
  return {
    id: row.id,
    code: textOrNull(row.code),
    name: row.name,
    description: textOrNull(row.description),
    is_active: Boolean(row.is_active),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Departments
// ---------------------------------------------------------------------------

/** Needs `departments d`; joins the head and the cost center for their names. */
export const DEPARTMENT_COLUMNS = `d.id, d.parent_id, d.name, d.code, d.description, d.head_id,
        CASE WHEN head.id IS NULL THEN NULL ELSE person_display_name(head) END AS head_name,
        d.cost_center_id, dcc.name AS cost_center_name,
        d.is_active, d.created_at, d.updated_at`;

export const DEPARTMENT_JOINS = `LEFT JOIN people head ON head.id = d.head_id
      LEFT JOIN cost_centers dcc ON dcc.id = d.cost_center_id`;

export function departmentItem(row: any): Department {
  return {
    id: row.id,
    parent_id: row.parent_id ?? null,
    name: row.name,
    code: textOrNull(row.code),
    description: textOrNull(row.description),
    head_id: row.head_id ?? null,
    head_name: textOrNull(row.head_name),
    cost_center_id: row.cost_center_id ?? null,
    cost_center_name: textOrNull(row.cost_center_name),
    is_active: Boolean(row.is_active),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

/** Needs `locations l`; joins the parent for its name. */
export const LOCATION_COLUMNS = `l.id, l.parent_id, lparent.name AS parent_name, l.name, l.type, l.code,
        l.address_line1, l.address_line2, l.postal_code, l.timezone,
        l.is_active, l.created_at, l.updated_at`;

export const LOCATION_JOINS = `LEFT JOIN locations lparent ON lparent.id = l.parent_id`;

export function locationItem(row: any): Location {
  return {
    id: row.id,
    parent_id: row.parent_id ?? null,
    parent_name: textOrNull(row.parent_name),
    name: row.name,
    type: row.type,
    code: textOrNull(row.code),
    address_line1: textOrNull(row.address_line1),
    address_line2: textOrNull(row.address_line2),
    postal_code: textOrNull(row.postal_code),
    timezone: textOrNull(row.timezone),
    is_active: Boolean(row.is_active),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

// ---------------------------------------------------------------------------
// Groups, their members and rules
// ---------------------------------------------------------------------------

/** A group's core columns, with its member count, deleted people left out (FROM groups g). */
export const GROUP_ITEM_COLUMNS = `g.id, g.name, g.description, g.email, g.membership_type, g.rule_logic,
  g.refresh_interval_minutes, g.last_evaluated_at, g.is_system, g.builtin_key,
  g.external_source, g.external_id, g.created_at, g.updated_at,
  (SELECT count(*)::int FROM group_members gmc JOIN people cp ON cp.id = gmc.person_id AND cp.deleted_at IS NULL WHERE gmc.group_id = g.id) AS member_count`;

export function groupItem(row: any): Group {
  return {
    id: row.id,
    name: row.name,
    description: textOrNull(row.description),
    email: textOrNull(row.email),
    membership_type: row.membership_type,
    rule_logic: row.rule_logic,
    refresh_interval_minutes: row.refresh_interval_minutes === null || row.refresh_interval_minutes === undefined
      ? null : Number(row.refresh_interval_minutes),
    last_evaluated_at: isoOrNull(row.last_evaluated_at),
    is_system: Boolean(row.is_system),
    builtin_key: textOrNull(row.builtin_key),
    external_source: textOrNull(row.external_source),
    external_id: textOrNull(row.external_id),
    member_count: Number(row.member_count ?? 0),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

/** A member's core columns (FROM group_members gm JOIN people p ON p.id = gm.person_id). */
export const GROUP_MEMBER_COLUMNS = `gm.id, gm.group_id, gm.person_id,
  COALESCE(person_display_name(p), '') AS person_name, p.person_type,
  gm.membership_source, gm.rule_matched_at, gm.created_at`;

export function groupMemberItem(row: any): GroupMember {
  return {
    id: row.id,
    group_id: row.group_id,
    person_id: row.person_id,
    person_name: String(row.person_name ?? ''),
    person_type: row.person_type,
    membership_source: row.membership_source,
    rule_matched_at: isoOrNull(row.rule_matched_at),
    created_at: iso(row.created_at),
  };
}

/** A rule as dynamic-group.service reads it (camelCase), as core's item. */
export function groupRuleItem(rule: {
  id: string; groupId: string; field: string; operator: string; value: string | null;
  sortOrder: number; createdAt: unknown; updatedAt: unknown;
}): GroupRule {
  return {
    id: rule.id,
    group_id: rule.groupId,
    field: rule.field,
    operator: rule.operator,
    value: textOrNull(rule.value),
    sort_order: Number(rule.sortOrder ?? 0),
    created_at: iso(rule.createdAt),
    updated_at: iso(rule.updatedAt),
  };
}

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

/** An API key's core columns (FROM api_keys k). The secret hash is never selected. */
export const API_KEY_ITEM_COLUMNS = `k.id, k.name, k.description, k.key_type, k.account_id, k.key_prefix, k.scopes,
  CASE WHEN k.allowed_ips IS NULL THEN NULL ELSE ARRAY(
    SELECT CASE WHEN masklen(c) = CASE family(c) WHEN 4 THEN 32 ELSE 128 END
                THEN host(c) ELSE c::text END
      FROM unnest(k.allowed_ips) AS c
  ) END AS allowed_ips,
  k.rate_limit_per_minute, k.expires_at, k.last_used_at, host(k.last_used_ip) AS last_used_ip,
  k.pairing_window_expires_at, k.paired_at, k.created_at, k.updated_at, k.created_by,
  k.revoked_at, k.revoked_by, k.revoked_reason`;

/**
 * A key as core's item. `scopes` holds only Helios permission names: a stored
 * name that is not one grants nothing (the key is refused at sign-in until
 * re-created) and is listed by the route's `/details` as outdated.
 */
export function apiKeyItem(row: any, isScope: (name: string) => boolean): ApiKey {
  const stored: unknown[] = Array.isArray(row.scopes) ? row.scopes : [];
  return {
    id: row.id,
    name: row.name,
    description: textOrNull(row.description),
    key_type: row.key_type,
    account_id: row.account_id ?? null,
    key_prefix: row.key_prefix,
    scopes: stored.filter((s): s is string => typeof s === 'string' && isScope(s)) as ApiKey['scopes'],
    allowed_ips: Array.isArray(row.allowed_ips) ? row.allowed_ips.map(String) : null,
    rate_limit_per_minute: row.rate_limit_per_minute === null || row.rate_limit_per_minute === undefined
      ? null : Number(row.rate_limit_per_minute),
    expires_at: isoOrNull(row.expires_at),
    last_used_at: isoOrNull(row.last_used_at),
    last_used_ip: textOrNull(row.last_used_ip),
    pairing_window_expires_at: isoOrNull(row.pairing_window_expires_at),
    paired_at: isoOrNull(row.paired_at),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    created_by: row.created_by ?? null,
    revoked_at: isoOrNull(row.revoked_at),
    revoked_by: row.revoked_by ?? null,
    revoked_reason: textOrNull(row.revoked_reason),
  };
}

/** The organization's core columns, with its address site's name (FROM organizations o). */
export const ORGANIZATION_ITEM_COLUMNS = `o.id, o.name, o.domain, o.website_url, o.logo_url, o.email, o.phone,
  o.location_id, (SELECT l.name FROM locations l WHERE l.id = o.location_id) AS location_name,
  o.timezone, o.setup_completed_at, o.created_at, o.updated_at`;

/** The organization as core's item. */
export function organizationItem(row: any): Organization {
  return {
    id: row.id,
    name: row.name,
    domain: textOrNull(row.domain),
    website_url: textOrNull(row.website_url),
    logo_url: textOrNull(row.logo_url),
    email: textOrNull(row.email),
    phone: textOrNull(row.phone),
    location_id: row.location_id ?? null,
    location_name: textOrNull(row.location_name),
    timezone: String(row.timezone ?? 'UTC'),
    setup_completed_at: isoOrNull(row.setup_completed_at),
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

/**
 * Where a person's core columns come from: the directory view (status,
 * platform links and the account, for filters) joined to the person and the
 * names of what they point at. Select with PERSON_ITEM_COLUMNS.
 */
export const PERSON_ITEM_FROM = `person_directory ou
  JOIN people p ON p.id = ou.id
  LEFT JOIN companies co ON co.id = p.company_id
  LEFT JOIN job_titles pjt ON pjt.id = p.job_title_id
  LEFT JOIN departments pdep ON pdep.id = p.department_id
  LEFT JOIN locations ploc ON ploc.id = p.location_id
  LEFT JOIN employment_types pet ON pet.id = p.employment_type_id
  LEFT JOIN cost_centers pcc ON pcc.id = p.cost_center_id
  LEFT JOIN people pmgr ON pmgr.id = p.reports_to_id`;

/** A person's core columns (FROM PERSON_ITEM_FROM). Dates as text: a DATE read as a JS Date shifts by the server's zone. */
export const PERSON_ITEM_COLUMNS = `p.id, p.person_type, p.company_id, co.name AS company_name,
  p.first_name, p.last_name, p.preferred_name, p.pronouns, p.email, p.work_phone, p.mobile_phone, p.photo_url,
  p.job_title_id, pjt.name AS job_title_name, p.department_id, pdep.name AS department_name,
  p.location_id, ploc.name AS location_name, p.employment_type_id, pet.name AS employment_type_name,
  p.cost_center_id, pcc.name AS cost_center_name, p.reports_to_id,
  CASE WHEN pmgr.id IS NULL THEN NULL ELSE person_display_name(pmgr) END AS reports_to_name,
  p.is_vip, p.is_primary_contact, p.is_technical_contact, p.is_billing_contact, p.tags,
  p.employee_id, to_char(p.start_date, 'YYYY-MM-DD') AS start_date, to_char(p.end_date, 'YYYY-MM-DD') AS end_date,
  p.notes, p.custom_fields, p.external_source, p.external_id, p.last_synced_at, ou.account_id,
  p.created_at, p.updated_at, p.deleted_at, p.deleted_by, p.deleted_reason, p.restored_at, p.restored_by`;

/** The person as core's item. */
export function personItem(row: any): Person {
  return {
    id: row.id,
    person_type: row.person_type,
    company_id: row.company_id ?? null,
    company_name: textOrNull(row.company_name),
    first_name: textOrNull(row.first_name),
    last_name: textOrNull(row.last_name),
    preferred_name: textOrNull(row.preferred_name),
    pronouns: textOrNull(row.pronouns),
    email: textOrNull(row.email),
    work_phone: textOrNull(row.work_phone),
    mobile_phone: textOrNull(row.mobile_phone),
    photo_url: textOrNull(row.photo_url),
    job_title_id: row.job_title_id ?? null,
    job_title_name: textOrNull(row.job_title_name),
    department_id: row.department_id ?? null,
    department_name: textOrNull(row.department_name),
    location_id: row.location_id ?? null,
    location_name: textOrNull(row.location_name),
    employment_type_id: row.employment_type_id ?? null,
    employment_type_name: textOrNull(row.employment_type_name),
    cost_center_id: row.cost_center_id ?? null,
    cost_center_name: textOrNull(row.cost_center_name),
    reports_to_id: row.reports_to_id ?? null,
    reports_to_name: textOrNull(row.reports_to_name),
    is_vip: row.is_vip === true,
    is_primary_contact: row.is_primary_contact === true,
    is_technical_contact: row.is_technical_contact === true,
    is_billing_contact: row.is_billing_contact === true,
    tags: Array.isArray(row.tags) ? row.tags.map(String) : [],
    employee_id: textOrNull(row.employee_id),
    start_date: textOrNull(row.start_date),
    end_date: textOrNull(row.end_date),
    notes: textOrNull(row.notes),
    custom_fields: row.custom_fields && typeof row.custom_fields === 'object' && !Array.isArray(row.custom_fields)
      ? row.custom_fields : {},
    external_source: textOrNull(row.external_source),
    external_id: textOrNull(row.external_id),
    last_synced_at: isoOrNull(row.last_synced_at),
    account_id: row.account_id ?? null,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    deleted_at: isoOrNull(row.deleted_at),
    deleted_by: row.deleted_by ?? null,
    deleted_reason: textOrNull(row.deleted_reason),
    restored_at: isoOrNull(row.restored_at),
    restored_by: row.restored_by ?? null,
  };
}
