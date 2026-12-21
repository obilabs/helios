/**
 * The person panel's profile fields: what it shows for the manager, and what a
 * save sends.
 *
 * A person's manager is `reportingManagerId` everywhere: the API returns it
 * under that name and accepts it under that name. The panel used to read and
 * write `managerId`, a name no read ever returned, so a stored manager showed
 * as "No Manager" in the form and "-" on the overview.
 */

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
  reportingManagerId: string | null | undefined,
  manager: ManagerRecord | null,
  lookup: ManagerLookup
): string {
  if (!reportingManagerId) return '-';
  if (manager && manager.id === reportingManagerId) return managerLabel(manager);
  if (lookup === 'failed') return 'A manager is set, but their details could not be loaded';
  return 'Loading...';
}

const TEXT_FIELDS = [
  'firstName',
  'lastName',
  'jobTitle',
  'department',
  'location',
  'organizationalUnit',
  'mobile_phone',
  'work_phone',
  'role',
  'accountPurpose',
] as const;

type ProfileValues = Partial<Record<(typeof TEXT_FIELDS)[number], string | null>> & {
  reportingManagerId?: string | null;
};

/**
 * The editable profile fields whose value differs from the loaded person: the
 * body of a save. Only what the admin changed is sent, so a save never pushes
 * Helios's copy of an untouched field back over a newer value in Google.
 */
export function changedProfileFields(original: ProfileValues, edited: ProfileValues): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of TEXT_FIELDS) {
    if ((edited?.[k] ?? '') !== (original?.[k] ?? '')) out[k] = edited?.[k] ?? '';
  }
  if ((edited?.reportingManagerId || null) !== (original?.reportingManagerId || null)) {
    out.reportingManagerId = edited?.reportingManagerId || null;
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
