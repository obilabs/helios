/**
 * Directory list items in the @obilabs/core reply shapes (job titles, cost
 * centers, departments, locations): the columns each route selects and the
 * mapper that turns a row into exactly the core item, nothing more.
 *
 * Core items are strict: Helios's own figures (people counts, the Google
 * org-unit link of a department, the kind and address of a location) are not
 * part of them. Each router serves those from its `/details` route.
 */
import type { CostCenter, Department, JobTitle, Location } from '@obilabs/core';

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
