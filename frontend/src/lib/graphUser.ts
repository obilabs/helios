/**
 * The one place in the frontend that reads and writes Microsoft Graph's own
 * field names for a user and a licence. The Developer Console's `m365` commands
 * call Graph through the relay, so its replies and bodies are Graph's; every
 * other screen reads Helios's API, which uses the shared vocabulary
 * (backend/src/lib/microsoft-graph-user.ts is the server's side of this).
 */

export interface GraphUserFields {
  upn?: string;
  display_name?: string;
  given_name?: string;
  surname?: string;
  email?: string;
  job_title_name?: string;
  department?: string;
  office_location?: string;
  mobile_phone?: string;
  business_phones?: string[];
  is_account_enabled?: boolean;
  assigned_license_count: number;
  created_at?: string;
}

export function fromGraphUser(user: any): GraphUserFields {
  return {
    upn: user?.userPrincipalName,
    display_name: user?.displayName,
    given_name: user?.givenName,
    surname: user?.surname,
    email: user?.mail,
    job_title_name: user?.jobTitle, // vocabulary-allow: Microsoft Graph user field
    department: user?.department,
    office_location: user?.officeLocation,
    mobile_phone: user?.mobilePhone, // vocabulary-allow: Microsoft Graph user field
    business_phones: user?.businessPhones,
    is_account_enabled: user?.accountEnabled,
    assigned_license_count: user?.assignedLicenses?.length || 0,
    created_at: user?.createdDateTime,
  };
}

/** The Graph body for a user change: only the fields that have a value. */
export function toGraphUserChanges(
  changes: Partial<Pick<GraphUserFields,
    'display_name' | 'given_name' | 'surname' | 'job_title_name' | 'department' | 'office_location' | 'mobile_phone'>>,
): Record<string, string> {
  const body: Record<string, string | undefined> = {
    displayName: changes.display_name,
    givenName: changes.given_name,
    surname: changes.surname,
    jobTitle: changes.job_title_name, // vocabulary-allow: Microsoft Graph user field
    department: changes.department,
    officeLocation: changes.office_location,
    mobilePhone: changes.mobile_phone, // vocabulary-allow: Microsoft Graph user field
  };
  return Object.fromEntries(Object.entries(body).filter((e): e is [string, string] => !!e[1]));
}

/** The seat counts of a Graph subscribedSku; none left (never negative) when more are assigned than there are, as the backend stores it. */
export function fromGraphLicense(sku: any): { seat_count: number; seats_assigned: number; seats_available: number } {
  const seat_count = sku?.prepaidUnits?.enabled || 0;
  const seats_assigned = sku?.consumedUnits || 0; // vocabulary-allow: Microsoft Graph subscribedSku field
  return { seat_count, seats_assigned, seats_available: Math.max(0, seat_count - seats_assigned) };
}
