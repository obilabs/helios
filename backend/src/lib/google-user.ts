/**
 * The one place that reads and writes where Google's Directory API keeps the
 * person fields Helios shares with it: the job title and department inside
 * `organizations[]`, the manager inside `relations[]`, the phones inside
 * `phones[]`, the location inside `locations[]`. The rest of Helios uses the
 * shared vocabulary, which is also what the synced copy (`gw_synced_users`)
 * stores.
 */

/** The parts of a Google user these functions read. */
export interface GoogleUserLists {
  organizations?: Array<Record<string, any>> | null;
  relations?: Array<Record<string, any>> | null;
  phones?: Array<Record<string, any>> | null;
  locations?: Array<Record<string, any>> | null;
}

const list = (value: unknown): Array<Record<string, any>> => (Array.isArray(value) ? value : []);

/** The organization Google marks primary, else the first. */
const primaryOf = (organizations: Array<Record<string, any>>) =>
  organizations.find((o) => o?.primary) ?? organizations[0];

/**
 * The fields as the synced copy and the user lists show them: the first
 * organization Google lists, primary or not. Empty when Google has none.
 */
export function fromGoogleUser(user: GoogleUserLists | null | undefined): {
  job_title_name: string;
  department: string;
  manager_email: string;
} {
  const organization = list(user?.organizations)[0];
  return {
    job_title_name: organization?.title || '',
    department: organization?.department || '',
    manager_email: list(user?.relations).find((r) => r?.type === 'manager')?.value || '',
  };
}

/**
 * The fields sync ownership compares (lib/field-ownership.ts), as Google sent
 * them: the primary organization, which is the one Helios writes.
 */
export function googleOwnedValues(user: GoogleUserLists | null | undefined): Record<
  'job_title_name' | 'department' | 'manager_email' | 'mobile_phone' | 'work_phone' | 'location',
  unknown
> {
  const organization = primaryOf(list(user?.organizations));
  const phones = list(user?.phones);
  return {
    job_title_name: organization?.title,
    department: organization?.department,
    manager_email: list(user?.relations).find((r) => r?.type === 'manager')?.value,
    mobile_phone: phones.find((p) => p?.type === 'mobile')?.value,
    work_phone: phones.find((p) => p?.type === 'work')?.value,
    location: list(user?.locations)[0]?.area,
  };
}

/**
 * `organizations[]` with the job title and department set on the primary one.
 * Google replaces the whole list, so pass `current` when changing an account:
 * what is not given, and every other organization, stays as Google has it.
 */
export function toGoogleOrganizations(
  fields: { job_title_name?: string | null; department?: string | null },
  current?: unknown,
): Array<Record<string, any>> {
  const organizations = list(current).map((o) => ({ ...o }));
  let primary = primaryOf(organizations);
  if (!primary) {
    primary = {};
    organizations.push(primary);
  }
  if (fields.job_title_name !== undefined) primary.title = fields.job_title_name;
  if (fields.department !== undefined) primary.department = fields.department;
  primary.primary = true;
  return organizations;
}

/** `relations[]` holding the manager's address; empty clears the manager. */
export function toGoogleManager(managerEmail: string | null | undefined): Array<{ type: string; value: string }> {
  return managerEmail ? [{ type: 'manager', value: managerEmail }] : [];
}
