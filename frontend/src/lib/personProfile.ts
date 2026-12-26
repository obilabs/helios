/**
 * The person panel's profile fields: what it shows for the manager, and what a
 * save sends.
 *
 * The person someone reports to is `reports_to_id` everywhere: the API returns
 * it under that name and accepts it under that name, so the form, the
 * overview and a save all use the one name.
 */

import type { PersonUpdateBody } from './people';

/** A person as the manager list and the single-person read return them. */
export interface ManagerRecord {
  id: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  first_name?: string;
  last_name?: string;
}

/** Whether the stored manager's own record has been read yet. */
export type ManagerLookup = 'loading' | 'loaded' | 'failed';

/** "First Last (email)", with whatever parts the record has. */
export function managerLabel(manager: ManagerRecord): string {
  const name = `${manager.firstName ?? manager.first_name ?? ''} ${manager.lastName ?? manager.last_name ?? ''}`.trim();
  if (name && manager.email) return `${name} (${manager.email})`;
  return name || manager.email || manager.id;
}

/**
 * What the overview shows under "Reporting Manager".
 * "-" only when no manager is stored; never for a stored one that is still
 * being read or could not be read.
 */
export function managerDisplay(
  reportsTo: string | null | undefined,
  manager: ManagerRecord | null,
  lookup: ManagerLookup
): string {
  if (!reportsTo) return '-';
  if (manager && manager.id === reportsTo) return managerLabel(manager);
  if (lookup === 'failed') return 'A manager is set, but their details could not be loaded';
  return 'Loading...';
}

/** The text fields of the form, each with the name the API takes it under. */
const TEXT_FIELDS = {
  firstName: 'first_name',
  lastName: 'last_name',
  job_title_name: 'job_title_name',
  department: 'department',
  location: 'location',
  organizationalUnit: 'organizational_unit',
  mobile_phone: 'mobile_phone',
  work_phone: 'work_phone',
  role: 'role',
  accountPurpose: 'account_purpose',
} as const satisfies Record<string, keyof PersonUpdateBody>;

type TextField = keyof typeof TEXT_FIELDS;
type ProfileValues = Partial<Record<TextField, string | null>> & {
  reports_to_id?: string | null;
};

/**
 * The editable profile fields whose value differs from the loaded person: the
 * body of a save. Only what the admin changed is sent, so a save never pushes
 * Helios's copy of an untouched field back over a newer value in Google.
 */
export function changedProfileFields(original: ProfileValues, edited: ProfileValues): PersonUpdateBody {
  const out: PersonUpdateBody = {};
  for (const k of Object.keys(TEXT_FIELDS) as TextField[]) {
    if ((edited?.[k] ?? '') !== (original?.[k] ?? '')) out[TEXT_FIELDS[k]] = edited?.[k] ?? '';
  }
  if ((edited?.reports_to_id || null) !== (original?.reports_to_id || null)) {
    out.reports_to_id = edited?.reports_to_id || null;
  }
  return out;
}

/**
 * The choices in the manager field: everyone offered except the person
 * themselves, plus the stored manager when the offered list does not include
 * them (the list is capped and leaves some people out), so the field always
 * shows the manager that is stored.
 */
export function managerOptions<T extends ManagerRecord>(
  available: T[],
  stored: ManagerRecord | null,
  personId: string
): Array<T | ManagerRecord> {
  const options: Array<T | ManagerRecord> = available.filter((m) => m.id !== personId);
  if (stored && stored.id !== personId && !options.some((m) => m.id === stored.id)) options.unshift(stored);
  return options;
}
