/**
 * The one place that reads and writes Microsoft Graph's own field names for a
 * user and a licence. The rest of Helios uses the shared vocabulary, which is
 * also what the synced copy (`ms_synced_users`) stores. A new Graph user field
 * is added here, never read from Graph's object somewhere else.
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
  assignedLicenses?: Array<{ skuId: string }>;
  /** Member or Guest. */
  userType?: string | null; // vocabulary-allow: Microsoft Graph user field
  /** Invitation for B2B guests; null for accounts created in the tenant. */
  creationType?: string | null;
  /** PendingAcceptance or Accepted for external users. */
  externalUserState?: string | null;
}

/** The user fields Helios reads. One list, so the list and single-user reads agree. */
export const GRAPH_USER_SELECT = [
  'id,userPrincipalName,displayName,givenName,surname,mail,jobTitle,department,officeLocation,companyName', // vocabulary-allow: Microsoft Graph user fields
  'mobilePhone', // vocabulary-allow: Microsoft Graph user field
  'businessPhones,accountEnabled,assignedLicenses,userType,creationType,externalUserState', // vocabulary-allow: Microsoft Graph user fields
].join(',');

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
  assigned_licenses: Array<{ skuId: string }>;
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
    assigned_licenses: user.assignedLicenses || [],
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
  servicePlans?: any[];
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
    service_plans: sku.servicePlans || [],
    raw_data: sku,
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
