/**
 * Field ownership: which system wins when a profile field differs between Helios and
 * Google. The single definition of the owned fields and of the decision rule; the sync,
 * the drift routes and the settings page all use it.
 *
 * Why this exists (proven 2026-09-11 on the trial tenant): sync ran both ways per
 * operation, but fields were asymmetric. Helios pushed about ten fields on every save;
 * the Google sync copied back only names and suspended status. A title changed in the
 * Google console never reached Helios, and the next unrelated save in Helios pushed the
 * stale title back over it, reporting success. helios #124 stopped the overwrite; this
 * decides the direction.
 *
 * The rule, per field, per sync:
 *   - values equal                       -> nothing (an open drift record is closed)
 *   - owner google, Google value present -> pull Google's value into Helios
 *   - owner google, Google value EMPTY
 *     while Helios has one               -> drift. Never wipe Helios with an absence:
 *                                           empty in Google often means "never set there",
 *                                           and silently erasing Helios data is the exact
 *                                           failure this module exists to stop.
 *   - owner helios                       -> drift, for an admin to resolve. Never an
 *                                           automatic overwrite in either direction.
 *
 * An admin's explicit edit in Helios is still written through to Google at save time,
 * whoever owns the field: ownership governs what the SYNC does with a difference, not
 * whether an admin may change a value on purpose.
 */

import { googleOwnedValues } from './google-user.js';

export const OWNED_FIELDS = ['job_title', 'department', 'manager', 'mobile_phone', 'work_phone', 'location'] as const; // vocabulary-allow: this list's own name
export type OwnedField = (typeof OWNED_FIELDS)[number];

/** The names three of them had before, refused in a request. */
export const RETIRED_OWNED_FIELDS = {
  jobTitle: 'job_title', // vocabulary-allow: an old name, quoted to refuse it
  mobilePhone: 'mobile_phone', // vocabulary-allow: an old name, quoted to refuse it
  workPhone: 'work_phone', // vocabulary-allow: an old name, quoted to refuse it
} as const;

export const FIELD_OWNERS = ['google', 'helios'] as const;
export type FieldOwner = (typeof FIELD_OWNERS)[number];

/** Google-first: a Google shop manages people in the Google Admin console. */
export const DEFAULT_FIELD_OWNERSHIP: Record<OwnedField, FieldOwner> = {
  job_title: 'google', // vocabulary-allow: this list's own name
  department: 'google',
  manager: 'google',
  mobile_phone: 'google',
  work_phone: 'google',
  location: 'google',
};

export const FIELD_LABELS: Record<OwnedField, string> = {
  job_title: 'Job title', // vocabulary-allow: this list's own name
  department: 'Department',
  manager: 'Manager',
  mobile_phone: 'Mobile phone',
  work_phone: 'Work phone',
  location: 'Location',
};

/** The Helios column for each field. Manager is special: stored as an id, compared as an email. */
export const HELIOS_COLUMN: Record<Exclude<OwnedField, 'manager'>, string> = {
  job_title: 'job_title_name', // vocabulary-allow: this list's own name
  department: 'department',
  mobile_phone: 'mobile_phone',
  work_phone: 'work_phone',
  location: 'location',
};

export type FieldValues = Record<OwnedField, string>;

const norm = (v: unknown, field: OwnedField): string => {
  const s = v === null || v === undefined ? '' : String(v).trim();
  return field === 'manager' ? s.toLowerCase() : s;
};

/** Google's value for each owned field, from a users.list / users.get record. */
export function googleFieldValues(u: any): FieldValues {
  const google = googleOwnedValues(u);
  return {
    job_title: norm(google.job_title_name, 'job_title'), // vocabulary-allow: this list's own name
    department: norm(google.department, 'department'),
    manager: norm(google.manager_email, 'manager'),
    mobile_phone: norm(google.mobile_phone, 'mobile_phone'),
    work_phone: norm(google.work_phone, 'work_phone'),
    location: norm(google.location, 'location'),
  };
}

/** Helios's value for each owned field. `managerEmail` is the manager row's email. */
export function heliosFieldValues(row: any, managerEmail: string | null): FieldValues {
  return {
    job_title: norm(row?.job_title_name, 'job_title'), // vocabulary-allow: this list's own name
    department: norm(row?.department, 'department'),
    manager: norm(managerEmail, 'manager'),
    mobile_phone: norm(row?.mobile_phone, 'mobile_phone'),
    work_phone: norm(row?.work_phone, 'work_phone'),
    location: norm(row?.location, 'location'),
  };
}

export type FieldAction = 'none' | 'pull' | 'drift';

export interface FieldDecision {
  field: OwnedField;
  action: FieldAction;
  owner: FieldOwner;
  heliosValue: string;
  googleValue: string;
}

export function decideField(field: OwnedField, owner: FieldOwner, heliosValue: string, googleValue: string): FieldDecision {
  const h = norm(heliosValue, field);
  const g = norm(googleValue, field);
  let action: FieldAction;
  if (h === g) action = 'none';
  else if (owner === 'google') action = g === '' && h !== '' ? 'drift' : 'pull';
  else action = 'drift';
  return { field, action, owner, heliosValue: h, googleValue: g };
}

export function decideAll(
  ownership: Record<OwnedField, FieldOwner>,
  helios: FieldValues,
  google: FieldValues,
): FieldDecision[] {
  return OWNED_FIELDS.map((f) => decideField(f, ownership[f] ?? 'google', helios[f], google[f]));
}

export class FieldOwnershipError extends Error {}

/** Validate a submitted ownership map: known fields, known owners, nothing else. */
export function validateFieldOwnership(input: unknown): Record<OwnedField, FieldOwner> {
  if (!input || typeof input !== 'object') throw new FieldOwnershipError('field_ownership must be an object');
  const out = { ...DEFAULT_FIELD_OWNERSHIP };
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    // Resolve the key against the known list so only a constant is ever written.
    const field = OWNED_FIELDS.find((f) => f === k);
    if (!field) throw new FieldOwnershipError(`Unknown field: ${k}`);
    const owner = FIELD_OWNERS.find((o) => o === v);
    if (!owner) throw new FieldOwnershipError(`Owner for ${k} must be google or helios`);
    out[field] = owner;
  }
  return out;
}
