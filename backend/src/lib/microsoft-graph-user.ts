/**
 * The one place that reads and writes Microsoft Graph's own field names for a
 * user, a group and a licence. The rest of Helios uses the shared vocabulary,
 * which is also what the synced copies (`ms_synced_users`, `ms_synced_groups`,
 * `platform_licenses`) store and what the API replies with. A new Graph field
 * is added here, never read from Graph's object somewhere else. The copies'
 * `raw_data` column is the exception: Graph's object as it came, never sent in
 * a reply.
 *
 * (The Developer Console talks to Graph through the relay and has the same
 * mapping for the browser in frontend/src/lib/graphUser.ts.)
 */
import type { ReportedLicense } from './platform-licenses.js';

/** A user as Graph sends one. A proxied reply may carry only some of the fields. */
export interface GraphUser {
  id: string;
  userPrincipalName: string;
  displayName: string;
  givenName?: string;
  surname?: string;
  mail?: string;
  jobTitle?: string; // vocabulary-allow: Microsoft Graph user field
  department?: string;
  officeLocation?: string;
  companyName?: string;
  mobilePhone?: string; // vocabulary-allow: Microsoft Graph user field
  businessPhones?: string[];
  accountEnabled: boolean;
  assignedLicenses?: Array<{ skuId: string; disabledPlans?: string[] }>;
  /** Member or Guest. */
  userType?: string | null; // vocabulary-allow: Microsoft Graph user field
  /** Invitation for B2B guests; null for accounts created in the tenant. */
  creationType?: string | null;
  /** PendingAcceptance or Accepted for external users. */
  externalUserState?: string | null;
  /** Every address of the mailbox, each with its kind ("SMTP:", "smtp:", "SIP:"). */
  proxyAddresses?: string[];
  /** True for an account synchronized from an on-premises Active Directory. */
  onPremisesSyncEnabled?: boolean | null;
  onPremisesImmutableId?: string | null;
}

/** The user fields Helios reads. One list, so the list and single-user reads agree. */
export const GRAPH_USER_SELECT = [
  'id,userPrincipalName,displayName,givenName,surname,mail,jobTitle,department,officeLocation,companyName', // vocabulary-allow: Microsoft Graph user fields
  'mobilePhone', // vocabulary-allow: Microsoft Graph user field
  'businessPhones,accountEnabled,assignedLicenses,userType,creationType,externalUserState,proxyAddresses', // vocabulary-allow: Microsoft Graph user fields
].join(',');

/** The names of one account (what it signs in with and every address it answers to), whether it may sign in, and where it is managed. */
export const GRAPH_ACCOUNT_NAMES_SELECT = [
  'id,userPrincipalName,displayName,mail,proxyAddresses,accountEnabled', // vocabulary-allow: Microsoft Graph user fields
  'userType,creationType,externalUserState,onPremisesSyncEnabled,onPremisesImmutableId', // vocabulary-allow: Microsoft Graph user fields
].join(',');

export interface MicrosoftAccountNames {
  id: string | undefined;
  sign_in_name: string | undefined;
  display_name: string | undefined;
  email: string | undefined;
  proxy_addresses: string[];
  is_account_enabled: boolean | undefined;
  is_guest_account?: boolean;
  /** Made in an on-premises Active Directory: Microsoft 365 takes no change to its names. */
  is_directory_synced?: boolean;
  /** The account carries the id a federated domain signs it in with. */
  has_federation_id?: boolean;
}

/** The proxy addresses of a Graph user without their kind: only the address names someone. */
export function microsoftProxyAddresses(user: Partial<GraphUser> | null | undefined): string[] {
  const addresses = Array.isArray(user?.proxyAddresses) ? user.proxyAddresses : [];
  return addresses.map((address) => String(address).replace(/^[a-z0-9]+:/i, ''));
}

export function fromGraphAccountNames(user: Partial<GraphUser>): MicrosoftAccountNames {
  return {
    id: user.id,
    sign_in_name: user.userPrincipalName,
    display_name: user.displayName,
    email: user.mail || undefined,
    proxy_addresses: microsoftProxyAddresses(user),
    is_account_enabled: user.accountEnabled,
    is_guest_account: isMicrosoftGuest(user),
    is_directory_synced: user.onPremisesSyncEnabled === true,
    has_federation_id: !!user.onPremisesImmutableId,
  };
}

/** An account or group that has an address. */
export interface MicrosoftAddressHolder { kind: 'user' | 'group'; id: string; display_name: string | null }

/** The Graph filter for whatever has this address, as its sign-in name (`user`), its mail or one of its other addresses. */
export function graphAddressFilter(kind: 'user' | 'group', address: string): string {
  const text = `'${address.replace(/'/g, "''")}'`;
  return [
    ...(kind === 'user' ? [`userPrincipalName eq ${text}`] : []), // vocabulary-allow: Microsoft Graph user field
    `mail eq ${text}`,
    // The main one is written SMTP:, the others smtp:.
    ...['SMTP', 'smtp'].map((kindOf) => `proxyAddresses/any(a:a eq '${kindOf}:${text.slice(1)})`),
  ].join(' or ');
}

/** The names an account has now, for Helios's copy of it. */
export interface MicrosoftNamesNow { sign_in_name: string; email: string | null; addresses: string[] }

/** A stored Graph record with the names the account has now. */
export function withGraphNames(record: Partial<GraphUser> | null | undefined, now: MicrosoftNamesNow): Partial<GraphUser> {
  const main = now.email ?? now.sign_in_name;
  return {
    ...(record ?? {}),
    userPrincipalName: now.sign_in_name,
    ...(now.email ? { mail: now.email } : {}),
    proxyAddresses: [...new Set([main, ...now.addresses])].map((a) => `${a === main ? 'SMTP' : 'smtp'}:${a}`),
  };
}

/** One licence an account holds, as `ms_synced_users.assigned_licenses` stores it. */
export interface AssignedLicense {
  sku_id: string;
  /** The service plan ids of the licence that are turned off for the account. */
  disabled_plans?: string[];
}

/** A Microsoft 365 user in Helios's words: the columns of `ms_synced_users`. */
export interface MicrosoftAccountFields {
  ms_id: string | undefined;
  upn: string | undefined;
  display_name: string | undefined;
  given_name: string | undefined;
  surname: string | undefined;
  email: string | undefined;
  job_title_name: string | undefined;
  department: string | undefined;
  office_location: string | undefined;
  company_name: string | undefined;
  mobile_phone: string | undefined;
  business_phones: string[];
  /** Undefined when the reply did not say. */
  is_account_enabled: boolean | undefined;
  assigned_licenses: AssignedLicense[];
}

export function fromGraphUser(user: Partial<GraphUser>): MicrosoftAccountFields {
  return {
    ms_id: user.id,
    upn: user.userPrincipalName,
    display_name: user.displayName,
    given_name: user.givenName,
    surname: user.surname,
    email: user.mail,
    job_title_name: user.jobTitle, // vocabulary-allow: Microsoft Graph user field
    department: user.department,
    office_location: user.officeLocation,
    company_name: user.companyName,
    mobile_phone: user.mobilePhone, // vocabulary-allow: Microsoft Graph user field
    business_phones: user.businessPhones || [],
    is_account_enabled: user.accountEnabled,
    assigned_licenses: (user.assignedLicenses || []).map((l) => ({ sku_id: l.skuId, disabled_plans: l.disabledPlans })),
  };
}

/**
 * What Graph says about an account beyond the columns of `ms_synced_users`,
 * from the record as Graph sent it (`raw_data`) and the sign-in name.
 */
export function fromGraphUserRecord(record: Partial<GraphUser> | null | undefined, upn: string | null | undefined) {
  return {
    is_guest_account: isMicrosoftGuest({ ...record, userPrincipalName: upn ?? undefined }),
    creation_type: record?.creationType ?? null,
    external_user_state: record?.externalUserState ?? null,
  };
}

/** What Helios changes on a Microsoft 365 user. A field left out is not sent. */
export interface MicrosoftUserChanges {
  given_name?: string | null;
  surname?: string | null;
  job_title_name?: string | null;
  department?: string | null;
  office_location?: string | null;
  mobile_phone?: string | null;
  /** ISO country code; Graph needs it before a licence can be assigned. */
  usage_location?: string;
  /** What the person signs in with. */
  sign_in_name?: string;
  /** The account's main mail address. */
  email?: string;
}

/** The Graph body for a user change: only the fields that were given (null clears one). */
export function toGraphUserChanges(changes: MicrosoftUserChanges): Record<string, unknown> {
  const body: Record<string, unknown> = {
    givenName: changes.given_name,
    surname: changes.surname,
    jobTitle: changes.job_title_name, // vocabulary-allow: Microsoft Graph user field
    department: changes.department,
    officeLocation: changes.office_location,
    mobilePhone: changes.mobile_phone, // vocabulary-allow: Microsoft Graph user field
    usageLocation: changes.usage_location,
    userPrincipalName: changes.sign_in_name,
    mail: changes.email,
  };
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}

/** A Microsoft 365 user to create. */
export interface NewMicrosoftUser {
  display_name: string;
  mail_nickname: string;
  upn: string;
  password: string;
  is_account_enabled?: boolean;
  job_title_name?: string;
  department?: string;
}

export function toGraphNewUser(user: NewMicrosoftUser): Record<string, unknown> {
  return {
    displayName: user.display_name,
    mailNickname: user.mail_nickname,
    userPrincipalName: user.upn,
    passwordProfile: {
      forceChangePasswordNextSignIn: true,
      password: user.password,
    },
    accountEnabled: user.is_account_enabled ?? true,
    jobTitle: user.job_title_name, // vocabulary-allow: Microsoft Graph user field
    department: user.department,
  };
}

/** The tenant as Graph's `/organization` sends it, in Helios's words. */
export function fromGraphOrganization(organization: { displayName?: string | null } | null | undefined) {
  return { display_name: organization?.displayName };
}

/** A group as Graph sends one. */
export interface GraphGroup {
  id: string;
  displayName: string;
  description?: string | null;
  mail?: string | null;
  mailNickname?: string | null;
  mailEnabled?: boolean | null;
  securityEnabled?: boolean | null;
  groupTypes?: string[] | null;
}

/** The group fields Helios reads. One list, so the list and single-group reads agree. */
export const GRAPH_GROUP_SELECT = 'id,displayName,description,mail,mailEnabled,securityEnabled,groupTypes';

/** A Microsoft 365 group in Helios's words: the columns of `ms_synced_groups`. A field Graph left out stays undefined. */
export function fromGraphGroup(group: GraphGroup) {
  return {
    ms_id: group.id,
    display_name: group.displayName,
    description: group.description,
    mail: group.mail,
    mail_nickname: group.mailNickname,
    mail_enabled: group.mailEnabled,
    security_enabled: group.securityEnabled,
    group_types: group.groupTypes || [],
  };
}

/** A Microsoft 365 group to create. */
export interface NewMicrosoftGroup {
  display_name: string;
  description?: string;
  /** Made from the name when left out. */
  mail_nickname?: string;
  /** False when left out. */
  mail_enabled?: boolean;
  /** True when left out. */
  security_enabled?: boolean;
}

export function toGraphNewGroup(group: NewMicrosoftGroup): Record<string, unknown> {
  return {
    displayName: group.display_name,
    description: group.description,
    mailEnabled: group.mail_enabled ?? false,
    mailNickname: group.mail_nickname || group.display_name.toLowerCase().replace(/\s+/g, '-'),
    securityEnabled: group.security_enabled ?? true,
  };
}

/** What Helios changes on a Microsoft 365 group. A field left out is not sent. */
export interface MicrosoftGroupChanges {
  display_name?: string;
  description?: string;
  mail_nickname?: string;
}

export function toGraphGroupChanges(changes: MicrosoftGroupChanges): Record<string, unknown> {
  const body: Record<string, unknown> = {
    displayName: changes.display_name,
    description: changes.description,
    mailNickname: changes.mail_nickname,
  };
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}

/** A subscribedSku as Graph sends one. */
export interface GraphLicense {
  skuId: string;
  skuPartNumber: string;
  consumedUnits: number; // vocabulary-allow: Microsoft Graph subscribedSku field
  prepaidUnits: {
    enabled: number;
    suspended: number;
    warning: number;
  };
  servicePlans?: Array<{
    servicePlanId?: string;
    servicePlanName?: string;
    provisioningStatus?: string;
    appliesTo?: string;
  }>;
  appliesTo?: string;
  capabilityStatus?: string;
}

/** One service in a licence, as `platform_licenses.service_plans` stores it. */
export interface ServicePlan {
  service_plan_id?: string;
  service_plan_name?: string;
  provisioning_status?: string;
  applies_to?: string;
}

/** One Graph subscribedSku as Helios stores it. `friendlyName` is Helios's name for the SKU, if it has one. */
export function fromGraphLicense(sku: GraphLicense, friendlyName: string | null): ReportedLicense {
  const seatCount = Number(sku.prepaidUnits?.enabled ?? 0);
  const seatsAssigned = Number(sku.consumedUnits ?? 0); // vocabulary-allow: Microsoft Graph subscribedSku field
  return {
    external_id: sku.skuId,
    name: friendlyName || sku.skuPartNumber || sku.skuId,
    sku_code: sku.skuPartNumber || null,
    seat_count: seatCount,
    seats_assigned: seatsAssigned,
    // None left when more are assigned than the tenant has; the two counts above show by how many.
    seats_available: Math.max(0, seatCount - seatsAssigned),
    service_plans: (sku.servicePlans || []).map((plan): ServicePlan => ({
      service_plan_id: plan.servicePlanId,
      service_plan_name: plan.servicePlanName,
      provisioning_status: plan.provisioningStatus,
      applies_to: plan.appliesTo,
    })),
    raw_data: sku,
  };
}

/**
 * What Graph says about a licence beyond the columns of `platform_licenses`,
 * from the record as Graph sent it (`raw_data`). Nulls for a licence with no
 * Microsoft record (Google's).
 */
export function fromGraphLicenseRecord(record: Partial<GraphLicense> | null | undefined) {
  return {
    applies_to: record?.appliesTo ?? null,
    capability_status: record?.capabilityStatus ?? null,
    seats_suspended: record?.prepaidUnits?.suspended ?? null,
    seats_in_warning: record?.prepaidUnits?.warning ?? null,
  };
}

/**
 * Whether Microsoft 365 reports an account as a guest. The single rule; the Microsoft
 * reconcile into the directory writes the answer on the account's platform_accounts
 * row (is_guest_account), and the person is filed from all their accounts
 * (filePersonByPlatformAccounts in lib/person-store.ts).
 *
 * Before (proven on the obilabs.dev trial, 2026-09-11): guests were recognised only by
 * "#EXT#" in the sign-in name, and every unlicensed account was filed as a contact.
 * Graph states the answer directly, and a contact in Helios means someone outside the
 * organization with no account at all (an address-book entry), so an unlicensed member
 * account is not one.
 *
 *   guest      Graph's member type is Guest, or created by invitation, or has an
 *              external-user state, or (fallback) #EXT# in the sign-in name
 *   not guest  every other account. What it is FOR (person, shared mailbox, room) is
 *              the account purpose, read from the mailbox where permitted.
 */
export function isMicrosoftGuest(
  user: Pick<Partial<GraphUser>, 'userType' | 'creationType' | 'externalUserState' | 'userPrincipalName'>, // vocabulary-allow: Microsoft Graph user fields
): boolean {
  if (user.userType === 'Guest') return true; // vocabulary-allow: Microsoft Graph user field
  if (user.creationType === 'Invitation') return true;
  if (user.externalUserState) return true;
  return String(user.userPrincipalName || '').includes('#EXT#');
}
