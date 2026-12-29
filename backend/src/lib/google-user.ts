/**
 * The one place that reads what Google's APIs call the things Helios shows,
 * stores or replies with: accounts, groups, organizational units, buildings,
 * calendar resources and the connection's Cloud project. It also reads and
 * writes where Google keeps the person fields: the job title and department
 * inside `organizations[]`, the manager inside `relations[]`, the phones inside
 * `phones[]`, the location inside `locations[]`. The rest of Helios uses the
 * shared vocabulary, which is also what the synced copies (`gw_synced_users`,
 * `gw_groups`, `gw_org_units`) store and what the API replies with. A new
 * Google field is added here, never read from Google's object in a route.
 *
 * Not here: the parameters of a call to Google (services/google-workspace.service.ts
 * builds those), and the Google proxy (`/api/v1/google/*`), which passes
 * Google's own requests and answers through unchanged by design.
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

/** An account as Google's Directory API sends one. A partial listing carries only some of the fields. */
export interface GoogleAccount {
  id?: string | null;
  primaryEmail?: string | null;
  name?: { givenName?: string | null; familyName?: string | null; fullName?: string | null } | null;
  isAdmin?: boolean | null;
  isDelegatedAdmin?: boolean | null;
  suspended?: boolean | null;
  orgUnitPath?: string | null;
  creationTime?: string | null;
  lastLoginTime?: string | null;
  isEnrolledIn2Sv?: boolean | null;
  isEnforcedIn2Sv?: boolean | null;
}

/** An account in Helios's words: the columns of `gw_synced_users`. A field Google left out stays undefined. */
export function fromGoogleAccount(account: GoogleAccount) {
  return {
    google_id: account.id,
    email: account.primaryEmail,
    given_name: account.name?.givenName,
    family_name: account.name?.familyName,
    full_name: account.name?.fullName,
    is_admin: account.isAdmin,
    is_delegated_admin: account.isDelegatedAdmin,
    is_suspended: account.suspended,
    org_unit_path: account.orgUnitPath,
    creation_time: account.creationTime,
    last_login_time: account.lastLoginTime,
    is_enrolled_2sv: account.isEnrolledIn2Sv,
    is_enforced_2sv: account.isEnforcedIn2Sv,
  };
}

/** A group as Google's Directory API sends one. */
export interface GoogleGroup {
  id?: string | null;
  email?: string | null;
  name?: string | null;
  description?: string | null;
  /** Google's own count of direct members, sent as text. */
  directMembersCount?: string | number | null;
  adminCreated?: boolean | null;
}

/** A group in Helios's words. A field Google left out stays undefined. */
export function fromGoogleGroup(group: GoogleGroup) {
  return {
    id: group.id,
    email: group.email,
    name: group.name,
    description: group.description,
    member_count: group.directMembersCount,
    is_admin_created: group.adminCreated,
  };
}

/** What Helios keeps in `groups.metadata` for a group copied from Google. */
export interface GoogleGroupMetadata extends Record<string, unknown> {
  member_count: string | number;
  is_admin_created: boolean;
}

/** One row of GET /google-workspace/groups. */
export interface GoogleGroupReply {
  id: string;
  name: string | null | undefined;
  email: string | null | undefined;
  description: string;
  /** Google's own count of direct members. */
  member_count: string | number;
  is_admin_created: boolean;
}

/** An organizational unit as Google's Directory API sends one. */
export interface GoogleOrgUnit {
  orgUnitId?: string | null;
  name?: string | null;
  orgUnitPath?: string | null;
  parentOrgUnitId?: string | null;
  parentOrgUnitPath?: string | null;
  description?: string | null;
  blockInheritance?: boolean | null;
}

/** An organizational unit in Helios's words. A field Google left out stays undefined. */
export function fromGoogleOrgUnit(unit: GoogleOrgUnit) {
  return {
    id: unit.orgUnitId,
    name: unit.name,
    path: unit.orgUnitPath,
    parent_id: unit.parentOrgUnitId,
    parent_path: unit.parentOrgUnitPath,
    description: unit.description,
    block_inheritance: unit.blockInheritance,
  };
}

/** One row of GET /google-workspace/org-units. */
export interface OrgUnitReply {
  id: string | null | undefined;
  name: string | null | undefined;
  path: string | null | undefined;
  parent_path: string | null;
  description: string;
  block_inheritance: boolean;
  /** Google accounts in this unit, not the units under it (Helios's synced copy). */
  platform_account_count: number;
}

/** What Helios keeps in `organization_modules.config` for Google Workspace. */
export interface GoogleModuleConfig {
  domain: string;
  /** The administrator Helios acts as. */
  admin_email: string;
  /** The service account's Cloud project and address. */
  project_id?: string;
  client_email?: string;
  /** What the last syncs counted. */
  platform_account_count?: number;
  org_units_count?: number;
  groups_count?: number;
}

const MODULE_CONFIG_FIELDS = [
  'domain', 'admin_email', 'project_id', 'client_email', 'platform_account_count', 'org_units_count', 'groups_count',
] as const satisfies readonly (keyof GoogleModuleConfig)[];

/**
 * A module's stored settings as the module routes answer them: the fields
 * Helios knows and nothing else. A row an earlier build wrote answers only
 * what it holds under these names.
 */
export function moduleConfigReply(stored: Partial<GoogleModuleConfig> | null | undefined): Partial<GoogleModuleConfig> | null {
  if (!stored) return null;
  return Object.fromEntries(MODULE_CONFIG_FIELDS.filter((field) => stored[field] !== undefined).map((field) => [field, stored[field]]));
}

/** Who holds a licence: Google's Licensing API gives the account's address as `userId`. */
export function fromGoogleLicenseAssignment(assignment: { userId?: string | null }): { email: string } {
  return { email: assignment.userId ?? '' };
}

/** A building as Google's Directory API sends one. */
export interface GoogleBuilding {
  buildingId?: string | null;
  buildingName?: string | null;
  description?: string | null;
  floorNames?: string[] | null;
  address?: {
    addressLines?: string[] | null;
    administrativeArea?: string | null;
    languageCode?: string | null;
    locality?: string | null;
    postalCode?: string | null;
    regionCode?: string | null;
    sublocality?: string | null;
  } | null;
  coordinates?: { latitude?: number | null; longitude?: number | null } | null;
}

export function fromGoogleBuilding(building: GoogleBuilding) {
  const address = building.address;
  const coordinates = building.coordinates;
  return {
    building_id: building.buildingId,
    building_name: building.buildingName,
    description: building.description,
    floor_names: building.floorNames,
    address: address && {
      address_lines: address.addressLines,
      administrative_area: address.administrativeArea,
      language_code: address.languageCode,
      locality: address.locality,
      postal_code: address.postalCode,
      region_code: address.regionCode,
      sublocality: address.sublocality,
    },
    coordinates: coordinates && { latitude: coordinates.latitude, longitude: coordinates.longitude },
  };
}

/** A calendar resource (a room or equipment) as Google's Directory API sends one. */
export interface GoogleCalendarResource {
  resourceId?: string | null;
  resourceName?: string | null;
  generatedResourceName?: string | null;
  resourceEmail?: string | null;
  resourceType?: string | null;
  resourceCategory?: string | null;
  capacity?: number | null;
  buildingId?: string | null;
  floorName?: string | null;
  floorSection?: string | null;
  userVisibleDescription?: string | null;
  featureInstances?: Array<{ feature?: { name?: string | null } | null }> | null;
}

export function fromGoogleCalendarResource(resource: GoogleCalendarResource) {
  return {
    resource_id: resource.resourceId,
    resource_name: resource.resourceName,
    generated_resource_name: resource.generatedResourceName,
    resource_email: resource.resourceEmail,
    resource_type: resource.resourceType,
    resource_category: resource.resourceCategory,
    capacity: resource.capacity,
    building_id: resource.buildingId,
    floor_name: resource.floorName,
    floor_section: resource.floorSection,
    user_visible_description: resource.userVisibleDescription,
    /** The names of the room's features (Google wraps each one in an object). */
    features: resource.featureInstances?.map((f) => f?.feature?.name).filter((n): n is string => !!n),
  };
}
