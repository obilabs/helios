/**
 * People in the @obilabs/core shapes (GET/POST /organization/users, GET/PUT/
 * DELETE /organization/users/:id, PATCH .../restore), joined with what Helios
 * knows beyond core's person item (GET /users/details, GET /users/:id/details)
 * into the one model the screens use.
 *
 * A write answers core's person item. When the person was saved but a step the
 * caller asked for did not happen (a Google licence, a group, Microsoft 365, the
 * setup email), the reply is an error with code `partially_applied` and
 * `details.person_id`: see isPartiallyApplied.
 */
import type { Person } from '@obilabs/core';
import { API_BASE_URL, ApiError, api, apiAll, authFetch, errorMessage, refusalCode } from '../config/api';
import { PEOPLE_PATH } from '../config/apiPaths';
import { googleSetupUntil } from './googleSetup';

export { PEOPLE_PATH };

const one = (id: string) => `${PEOPLE_PATH}/${encodeURIComponent(id)}`;

/** What Helios knows about a person beyond core's item (backend lib/person-details.ts). */
export interface PersonDetails {
  id: string;
  status: string;
  is_active: boolean;
  role: string | null;
  role_names: string[];
  /** Google Workspace or Microsoft 365 reports one of the person's accounts as a guest. */
  has_guest_account: boolean;
  is_external_admin: boolean;
  account_purpose: string;
  account_status: string | null;
  platforms: string[];
  source: string;
  google_workspace_id: string | null;
  google_workspace_state: string | null;
  google_workspace_sync_status: string | null;
  google_workspace_last_sync: string | null;
  /** Null without a Google Workspace account. */
  google_workspace_is_guest_account: boolean | null;
  microsoft_365_id: string | null;
  microsoft_365_upn: string | null;
  microsoft_365_sync_status: string | null;
  microsoft_365_last_sync: string | null;
  /** Null without a Microsoft 365 account. */
  microsoft_365_is_guest_account: boolean | null;
  last_sign_in_at: string | null;
  bio: string | null;
  timezone: string | null;
  preferred_language: string | null;
  work_phone_extension: string | null;
  professional_designations: unknown;
  organizational_unit: string | null;
  org_unit_path: string | null;
  github_username: string | null;
  slack_user_id: string | null;
  jumpcloud_user_id: string | null;
  associate_id: string | null;
  google: {
    google_id: string;
    department: string | null;
    org_unit_path: string | null;
    job_title_name: string | null;
    last_sign_in_at: string | null;
    is_suspended: boolean;
  } | null;
  google_setup_remaining_ms: number | null;
  /** Single-person details only. */
  alternate_email?: string | null;
  /** Single-person details only: what the latest create, delete or restore left for the admin. */
  notices?: PersonNotice[];
  /** Single-person details only: what the change to the person's email address left with an old one. */
  email_change_unfinished?: UnfinishedEmail[];
  /** Single-person details only: their Microsoft 365 account is deleted there, or Helios could not see whether it is. */
  microsoft_365_restorable?: boolean;
}

/** What still has an address the person was changed from: an account, or (`helios`) what they sign in to Helios with. */
export interface UnfinishedEmail { source: 'google_workspace' | 'microsoft_365' | 'helios'; old_emails: string[] }

/**
 * A note the latest write on a person left for the admin (backend
 * lib/person-notices.ts). Never carries a password.
 */
export interface PersonNotice {
  action: 'create' | 'delete' | 'restore' | 'link';
  code: string;
  message: string;
  created_at: string;
  /** How a restore went at one provider. */
  provider?: 'google_workspace' | 'microsoft_365';
  outcome?: 'restored' | 'new_account' | 'linked_existing' | 'not_deleted' | 'not_possible' | 'failed';
}

/** What a restore does when Google keeps the account no longer: a new one from the snapshot, the other one that has the address now, or none. */
export type RestoreChoice = 'new_account' | 'link_existing' | 'without';

/** A Google Workspace account in the directory cache that no person holds (GET /users/google-only). */
export interface GoogleOnlyAccount {
  id: string;
  google_id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  display_name: string | null;
  is_admin: boolean;
  is_suspended: boolean;
  org_unit_path: string | null;
  department: string | null;
  job_title_name: string | null;
  last_sign_in_at: string | null;
  created_at: string | null;
}

/**
 * A person as the screens read them. The names are the ones the screens have
 * always used, so a screen reads `firstName`, `job_title_name`, `reports_to_id`
 * whichever route the person came from.
 */
export interface PersonView {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  displayName: string;
  preferredName?: string;
  pronouns?: string;
  role: string;
  roleNames: string[];
  isActive: boolean;
  /** The stored status (active, invited, staged, suspended, deleted). */
  userStatus?: string;
  /** Google's suspension, when it differs from Helios's. */
  status?: string;
  /** Staff or contact (core's person_type). */
  personType?: 'staff' | 'contact';
  /** One of the person's Google Workspace or Microsoft 365 accounts is a guest account. */
  hasGuestAccount?: boolean;
  accountPurpose: string;
  platforms: string[];
  source?: string;
  /** The company a contact is linked to (core's company_name). */
  company?: string;
  job_title_name?: string;
  job_title_id?: string;
  department?: string;
  department_id?: string;
  departmentName?: string;
  location?: string;
  location_id?: string;
  cost_center_name?: string;
  employment_type_name?: string;
  reports_to_id?: string;
  reports_to_name?: string;
  employeeId?: string;
  startDate?: string;
  endDate?: string;
  mobile_phone?: string;
  work_phone?: string;
  workPhoneExtension?: string;
  photo_url?: string;
  bio?: string;
  timezone?: string;
  preferredLanguage?: string;
  professionalDesignations?: unknown;
  organizationalUnit?: string;
  orgUnitPath?: string;
  googleWorkspaceId?: string;
  googleWorkspaceState?: string;
  googleWorkspaceSyncStatus?: string;
  googleWorkspaceLastSync?: string;
  googleWorkspaceIsGuestAccount?: boolean;
  microsoft365Id?: string;
  microsoft365Upn?: string;
  microsoft365SyncStatus?: string;
  microsoft365LastSync?: string;
  microsoft365IsGuestAccount?: boolean;
  githubUsername?: string;
  slackUserId?: string;
  jumpcloudUserId?: string;
  associateId?: string;
  last_sign_in_at?: string;
  isExternalAdmin?: boolean;
  alternateEmail?: string;
  createdAt?: string;
  updatedAt?: string;
  deletedAt?: string;
  googleWorkspaceData?: {
    googleId: string;
    department: string | null;
    orgUnitPath: string | null;
    job_title_name: string | null;
    last_sign_in_at: string | null;
    isSuspended: boolean;
  };
  /** Changes to this new Google account are paused until this time (this browser's clock). */
  googleSetupUntil?: number;
  /** A Google account in the directory cache that no person holds yet. */
  googleOnly?: boolean;
}

const opt = (v: string | null | undefined): string | undefined => (v === null || v === undefined || v === '' ? undefined : v);

/** Core's person item, with Helios's details when there are any, as the screens' model. */
export function toPersonView(p: Person, d?: PersonDetails | null, receivedAt: number = Date.now()): PersonView {
  const first = p.first_name ?? '';
  const last = p.last_name ?? '';
  const view: PersonView = {
    id: p.id,
    email: p.email ?? '',
    firstName: first,
    lastName: last,
    displayName: `${first} ${last}`.trim() || (p.email ?? ''),
    preferredName: opt(p.preferred_name),
    pronouns: opt(p.pronouns),
    role: d?.role ?? 'user',
    roleNames: d?.role_names ?? [],
    isActive: d ? d.is_active : p.deleted_at === null,
    userStatus: d?.status,
    personType: p.person_type === 'contact' ? 'contact' : 'staff',
    hasGuestAccount: d?.has_guest_account ?? false,
    accountPurpose: d?.account_purpose ?? 'person',
    platforms: d?.platforms ?? ['local'],
    source: d?.source,
    company: opt(p.company_name),
    job_title_name: opt(p.job_title_name),
    job_title_id: opt(p.job_title_id),
    department: opt(p.department_name),
    department_id: opt(p.department_id),
    departmentName: opt(p.department_name),
    location: opt(p.location_name),
    location_id: opt(p.location_id),
    cost_center_name: opt(p.cost_center_name),
    employment_type_name: opt(p.employment_type_name),
    reports_to_id: opt(p.reports_to_id),
    reports_to_name: opt(p.reports_to_name),
    employeeId: opt(p.employee_id),
    startDate: opt(p.start_date),
    endDate: opt(p.end_date),
    mobile_phone: opt(p.mobile_phone),
    work_phone: opt(p.work_phone),
    photo_url: opt(p.photo_url),
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    deletedAt: opt(p.deleted_at),
  };
  if (!d) return view;
  const google = d.google;
  return {
    ...view,
    // Google's suspension shows as the status, as the list always did.
    status: google?.is_suspended && d.status !== 'deleted' ? 'suspended' : undefined,
    workPhoneExtension: opt(d.work_phone_extension),
    bio: opt(d.bio),
    timezone: opt(d.timezone),
    preferredLanguage: opt(d.preferred_language),
    professionalDesignations: d.professional_designations ?? undefined,
    organizationalUnit: opt(d.organizational_unit),
    orgUnitPath: opt(d.org_unit_path),
    googleWorkspaceId: opt(d.google_workspace_id),
    googleWorkspaceState: opt(d.google_workspace_state),
    googleWorkspaceSyncStatus: opt(d.google_workspace_sync_status),
    googleWorkspaceLastSync: opt(d.google_workspace_last_sync),
    googleWorkspaceIsGuestAccount: d.google_workspace_is_guest_account ?? undefined,
    microsoft365Id: opt(d.microsoft_365_id),
    microsoft365Upn: opt(d.microsoft_365_upn),
    microsoft365SyncStatus: opt(d.microsoft_365_sync_status),
    microsoft365LastSync: opt(d.microsoft_365_last_sync),
    microsoft365IsGuestAccount: d.microsoft_365_is_guest_account ?? undefined,
    githubUsername: opt(d.github_username),
    slackUserId: opt(d.slack_user_id),
    jumpcloudUserId: opt(d.jumpcloud_user_id),
    associateId: opt(d.associate_id),
    last_sign_in_at: opt(d.last_sign_in_at),
    isExternalAdmin: d.is_external_admin,
    alternateEmail: opt(d.alternate_email ?? null),
    googleWorkspaceData: google ? {
      googleId: google.google_id,
      department: google.department,
      orgUnitPath: google.org_unit_path,
      job_title_name: google.job_title_name,
      last_sign_in_at: google.last_sign_in_at,
      isSuspended: google.is_suspended,
    } : undefined,
    googleSetupUntil: googleSetupUntil(d.google_setup_remaining_ms, receivedAt),
  };
}

/** A Google account no person holds, as a row of the Users list. */
export function googleOnlyView(g: GoogleOnlyAccount): PersonView {
  const first = g.first_name || g.email.split('@')[0] || '';
  return {
    id: g.id,
    email: g.email,
    firstName: first,
    lastName: g.last_name ?? '',
    displayName: g.display_name || `${first} ${g.last_name ?? ''}`.trim(),
    role: g.is_admin ? 'admin' : 'user',
    roleNames: [],
    isActive: !g.is_suspended,
    status: g.is_suspended ? 'suspended' : 'active',
    accountPurpose: 'person',
    platforms: ['google_workspace'],
    source: 'google_workspace',
    department: opt(g.department),
    organizationalUnit: opt(g.org_unit_path),
    job_title_name: opt(g.job_title_name),
    last_sign_in_at: opt(g.last_sign_in_at),
    createdAt: opt(g.created_at),
    googleOnly: true,
  };
}

function withQuery(path: string, query: string | URLSearchParams | undefined, limit: number): string {
  const q = new URLSearchParams(typeof query === 'string' ? query.replace(/^\?/, '') : query);
  if (!q.has('limit')) q.set('limit', String(limit));
  return `${path}?${q.toString()}`;
}

/** Core's person items for a query (every page). For pickers and lookups that need no Helios fields. */
export async function loadPersonItems(query?: string | URLSearchParams): Promise<Person[]> {
  return apiAll<Person>(withQuery(PEOPLE_PATH, query, 500));
}

/** One page of core's person items (search boxes that show a handful). */
export async function searchPersonItems(query: string | URLSearchParams, limit: number): Promise<Person[]> {
  return api<Person[]>(withQuery(PEOPLE_PATH, query, limit));
}

/** People for a query with their Helios details (every page of both, joined by id). */
export async function loadPeople(query?: string | URLSearchParams): Promise<PersonView[]> {
  const [items, details] = await Promise.all([
    loadPersonItems(query),
    apiAll<PersonDetails>(withQuery(`${PEOPLE_PATH}/details`, query, 500)),
  ]);
  const receivedAt = Date.now();
  const byId = new Map(details.map((d) => [d.id, d]));
  return items.map((p) => toPersonView(p, byId.get(p.id), receivedAt));
}

/** Google accounts in the directory cache that no person holds yet. */
export async function loadGoogleOnlyAccounts(): Promise<PersonView[]> {
  return (await apiAll<GoogleOnlyAccount>(`${PEOPLE_PATH}/google-only?limit=500`)).map(googleOnlyView);
}

/** Core's item for one person. */
export function loadPersonItem(id: string): Promise<Person> {
  return api<Person>(one(id));
}

/** Helios's details for one person (with their alternate address). */
export function loadPersonDetails(id: string): Promise<PersonDetails> {
  return api<PersonDetails>(`${one(id)}/details`);
}

/**
 * The notes a write of this kind just left on the person. Read right after the
 * write; a failure to read them is not the write's failure, so it gives none.
 */
export async function loadNotices(id: string, action: PersonNotice['action']): Promise<PersonNotice[]> {
  try {
    const d = await loadPersonDetails(id);
    return (d.notices ?? []).filter((n) => n.action === action);
  } catch {
    return [];
  }
}

/** One person with their Helios details. */
export async function loadPerson(id: string): Promise<PersonView> {
  const [p, d] = await Promise.all([loadPersonItem(id), loadPersonDetails(id)]);
  return toPersonView(p, d);
}

/** The person a partially_applied error says was saved, or null for any other error. */
export function isPartiallyApplied(err: unknown): { personId: string | null; message: string } | null {
  if (!(err instanceof ApiError) || err.code !== 'partially_applied') return null;
  const id = (err.details as { person_id?: unknown } | undefined)?.person_id;
  return { personId: typeof id === 'string' ? id : null, message: err.message };
}

/** What PUT /organization/users/:id takes. A name the server does not know is refused or not read, so it is typed here. The email address changes on its own (lib/emailChange.ts). */
export interface PersonUpdateBody {
  first_name?: string | null;
  last_name?: string | null;
  role?: string | null;
  department?: string | null;
  job_title_name?: string | null;
  organizational_unit?: string | null;
  location?: string | null;
  employment_type_name?: string | null;
  reports_to_id?: string | null;
  mobile_phone?: string | null;
  work_phone?: string | null;
  github_username?: string | null;
  slack_user_id?: string | null;
  jumpcloud_user_id?: string | null;
  associate_id?: string | null;
  account_purpose?: string | null;
  /**
   * Links an existing outside account by the platform's own id. Helios looks it
   * up first; `confirm_*_email` names the account when the reply asks (409
   * `account_confirmation_required`).
   */
  google_workspace_id?: string;
  confirm_google_workspace_email?: string;
  microsoft_365_id?: string;
  confirm_microsoft_365_email?: string;
  /** The links that are let go, as `details.confirm_link_changes` of that reply lists them. */
  confirm_link_changes?: string[];
}

/** What POST /organization/users takes on top. */
export interface PersonCreateBody extends PersonUpdateBody {
  email: string;
  password?: string;
  password_setup_method?: 'admin_set' | 'email_link';
  alternate_email?: string;
  expiry_hours?: number;
  create_in_google?: boolean;
  create_in_microsoft?: boolean;
  change_password_at_next_login?: boolean;
  license_id?: string;
  secondary_emails?: string[];
  groups?: string[];
}

/** What DELETE /organization/users/:id takes. Without an action the organization's default is used. */
export interface PersonDeleteBody {
  google_action?: 'keep' | 'suspend' | 'delete';
}

export interface CreatedPerson {
  person: Person;
  /** The password setup email is waiting in the outgoing queue (Settings > Email). */
  setupEmailQueued: boolean;
}

/**
 * POST /organization/users. 201 is created; 202 is created with the setup email
 * still in the outgoing queue. A partially_applied error means the person was
 * created and a step the caller asked for was not done (isPartiallyApplied).
 */
export async function createPerson(body: PersonCreateBody): Promise<CreatedPerson> {
  const response = await authFetch(`${API_BASE_URL}${PEOPLE_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let reply: unknown = null;
  try {
    reply = await response.json();
  } catch {
    // reported below
  }
  if (!response.ok) {
    const error = (reply as { error?: unknown } | null)?.error;
    const details = typeof error === 'object' && error !== null ? (error as { details?: unknown }).details : undefined;
    throw new ApiError(
      response.status,
      refusalCode(reply) ?? `http_${response.status}`,
      errorMessage(reply, `Request failed (${response.status}).`),
      details,
    );
  }
  const person = (reply as { data?: Person } | null)?.data;
  if (!person) throw new ApiError(response.status, 'bad_reply', 'The server sent a reply this page cannot read.');
  return { person, setupEmailQueued: response.status === 202 };
}

/** PUT /organization/users/:id. A partially_applied error means it was saved in Helios only. */
export function updatePerson(id: string, body: PersonUpdateBody): Promise<Person> {
  return api<Person>(one(id), { method: 'PUT', json: body });
}

/** DELETE /organization/users/:id (soft delete; restorable). */
export function deletePerson(id: string, body: PersonDeleteBody = {}): Promise<Person> {
  return api<Person>(one(id), { method: 'DELETE', json: body });
}

/** PATCH /organization/users/:id/restore. The 409 that needs a choice lists the ones there are in `details.choices`. */
export function restorePerson(id: string, ifGoogleGone?: RestoreChoice): Promise<Person> {
  return api<Person>(`${one(id)}/restore`, { method: 'PATCH', ...(ifGoogleGone && { json: { if_google_gone: ifGoogleGone } }) });
}

export interface CreateOutcome {
  /** created: all done. queued: created, setup email not sent yet. partial: created, a step not done. */
  kind: 'created' | 'queued' | 'partial';
  message: string;
  personId: string | null;
}

/**
 * Creates a person and says what happened in words for the screen. Only a
 * refusal (nothing created) throws.
 */
export async function createPersonWithOutcome(body: PersonCreateBody): Promise<CreateOutcome> {
  const name = `${body.first_name ?? ''} ${body.last_name ?? ''}`.trim() || body.email;
  try {
    const { person, setupEmailQueued } = await createPerson(body);
    const notices = await loadNotices(person.id, 'create');
    const parts = [`${name} created${body.create_in_google ? ' in Helios and Google Workspace' : ''}${body.create_in_microsoft ? (body.create_in_google ? ' and Microsoft 365' : ' in Helios and Microsoft 365') : ''}`];
    if (body.create_in_google && body.password_setup_method === 'admin_set') {
      parts.push('Google has the password you set; they must change it at first sign-in');
    }
    if (setupEmailQueued) {
      parts.push('The password setup email has NOT been sent yet. Settings > Email shows its progress');
    }
    // Then what the server noted: a first Google password to reveal, a Microsoft 365 sign-in name.
    const message = [`${parts.join('. ')}.`, ...notices.map((n) => n.message)].join(' ');
    return { kind: setupEmailQueued ? 'queued' : 'created', message, personId: person.id };
  } catch (err) {
    const partial = isPartiallyApplied(err);
    if (!partial) throw err;
    const notices = partial.personId ? await loadNotices(partial.personId, 'create') : [];
    return { kind: 'partial', message: [partial.message, ...notices.map((n) => n.message)].join(' '), personId: partial.personId };
  }
}
