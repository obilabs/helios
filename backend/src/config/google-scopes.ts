/**
 * Canonical Google Workspace OAuth scopes Helios requests via domain-wide
 * delegation. THIS is the single source of truth.
 *
 * Why this file exists: the scopes used to be duplicated across every JWT client
 * in the service layer, and `getDomainWideDelegationInfo()` advertised only a
 * partial list (5 of them). A Workspace admin who authorised only the advertised
 * scopes got silent 403s on every feature whose scope wasn't listed — Drive
 * sharing-audit, signature management, licensing, offboarding data transfer.
 * That is the "silence indistinguishable from success" failure mode. Keep the
 * setup UI, the delegation-info API, and the runtime clients all reading from
 * here so the list an admin authorises always matches what the code actually
 * requests.
 *
 * Permissions by feature (2026-12-01, Mike): the scopes are grouped into the
 * features they power. One group, "Connect and sync", is required; every other
 * feature asks Google only for its own scopes, so an admin who leaves a feature
 * out at setup loses that feature and nothing else. The setup screen ticks every
 * feature by default (one copy, one paste, everything works), says what each one
 * does and what is lost without it, and Helios checks after connecting which
 * scopes Google actually granted.
 */

export interface ScopeDetail {
  scope: string
  reason: string
}

/** A Google API that must be turned on in the service account's Cloud project. */
export interface GoogleApi {
  /** Google's service name, as the Cloud console and its enable link use it. */
  id: string
  /** The name the Cloud console's API library shows. */
  name: string
}

/**
 * The APIs Helios calls. A permission granted in domain-wide delegation does
 * nothing while its API is off in the Cloud project: the call fails with
 * SERVICE_DISABLED. Reports, data transfer, devices, rooms and custom
 * attributes are all part of the Admin SDK API.
 */
export const GOOGLE_APIS = {
  admin: { id: 'admin.googleapis.com', name: 'Admin SDK API' },
  cloudIdentity: { id: 'cloudidentity.googleapis.com', name: 'Cloud Identity API' },
  licensing: { id: 'licensing.googleapis.com', name: 'Enterprise License Manager API' },
  gmail: { id: 'gmail.googleapis.com', name: 'Gmail API' },
  drive: { id: 'drive.googleapis.com', name: 'Google Drive API' },
  calendar: { id: 'calendar-json.googleapis.com', name: 'Google Calendar API' },
  groupsSettings: { id: 'groupssettings.googleapis.com', name: 'Groups Settings API' },
  vault: { id: 'vault.googleapis.com', name: 'Google Vault API' },
} as const satisfies Record<string, GoogleApi>

export interface PermissionFeature {
  id: string
  name: string
  /** What Helios does with these permissions, in the admin's words. */
  does: string
  /** What stops working if the feature is left out. Null for the required group. */
  without_it: string | null
  required: boolean
  /**
   * Opt-in: left unticked on the setup screen and never counted as missing. For
   * features whose permission reaches people's content (D-050, D-083), so an
   * install grants it only when an admin chooses to.
   */
  opt_in?: boolean
  /** The Google API this feature calls; it must be on in the Cloud project. */
  api: GoogleApi
  scopes: ScopeDetail[]
}

const A = 'https://www.googleapis.com/auth/'

/**
 * Every permission Helios can use, grouped by the feature that needs it. Each
 * scope belongs to exactly one feature (the contract test enforces it).
 */
export const PERMISSION_FEATURES: PermissionFeature[] = [
  {
    id: 'core',
    name: 'Connect and sync',
    does: 'Reads and manages users, groups, group members, org units and domains. This is what connecting Helios to Google needs.',
    without_it: null,
    required: true,
    api: GOOGLE_APIS.admin,
    scopes: [
      { scope: `${A}admin.directory.user`, reason: 'Read and manage Workspace users (create, suspend, offboard).' },
      { scope: `${A}admin.directory.group`, reason: 'Read and manage groups.' },
      { scope: `${A}admin.directory.group.member`, reason: 'Read, add and remove group members.' },
      { scope: `${A}admin.directory.orgunit`, reason: 'Read and manage organizational units.' },
      { scope: `${A}admin.directory.domain`, reason: 'Read domain configuration.' },
    ],
  },
  {
    id: 'account_security',
    name: 'Connected apps and sign-out',
    does: 'Lists the third-party apps people have connected, removes an app\'s access, signs people out of their sessions, and manages 2-step verification backup codes and app passwords.',
    without_it: 'The connected apps list stays empty, and offboarding cannot remove app access or sign the person out.',
    required: false,
    api: GOOGLE_APIS.admin,
    scopes: [
      { scope: `${A}admin.directory.user.security`, reason: 'Read and remove app access, sign users out, manage backup codes and app passwords.' },
    ],
  },
  {
    id: 'audit_logs',
    name: 'Activity and audit log',
    does: "Reads Google's admin and sign-in logs: the activity feed, sign-in history, and app access requests and decisions for the app register.",
    without_it: 'No activity feed, no sign-in history, and the app register cannot show requests or decisions.',
    required: false,
    api: GOOGLE_APIS.admin,
    scopes: [
      { scope: `${A}admin.reports.audit.readonly`, reason: 'Read the admin audit log (activity feed and compliance evidence).' },
    ],
  },
  {
    id: 'app_access_setting',
    name: 'App access setting',
    does: "Reads Google's setting for third-party apps no admin has configured, so the app register can say whether any app can connect.",
    without_it: 'The app register can only see changes to that setting in the audit log, not the setting itself.',
    required: false,
    api: GOOGLE_APIS.cloudIdentity,
    scopes: [
      { scope: `${A}cloud-identity.policies.readonly`, reason: "Read Google's setting for third-party apps no admin has configured, so the app register can say whether any app can connect." },
    ],
  },
  {
    id: 'usage_reports',
    name: 'Usage reports',
    does: "Reads Google's usage reports. Helios uses them for licence totals: how many licences you have, for the editions Google reports a total for.",
    without_it: 'Licence totals are not shown.',
    required: false,
    api: GOOGLE_APIS.admin,
    scopes: [
      { scope: `${A}admin.reports.usage.readonly`, reason: 'Read usage reports (licence totals).' },
    ],
  },
  {
    id: 'licences',
    name: 'Licences',
    does: 'Reads who holds which Google Workspace licence, and assigns or removes licences.',
    without_it: 'No licence view, onboarding cannot assign licences, and the snapshot an offboarding takes has no licence list.',
    required: false,
    api: GOOGLE_APIS.licensing,
    scopes: [
      { scope: `${A}apps.licensing`, reason: 'Read and assign Workspace licenses.' },
    ],
  },
  {
    id: 'mail_settings',
    name: 'Mail settings',
    does: 'Manages email signatures, forwarding, out-of-office replies and mailbox delegation.',
    without_it: 'No signature management, and offboarding cannot forward mail or give someone access to the mailbox.',
    required: false,
    api: GOOGLE_APIS.gmail,
    scopes: [
      { scope: `${A}gmail.settings.basic`, reason: 'Read and apply Gmail settings (forwarding, vacation replies, signatures).' },
      { scope: `${A}gmail.settings.sharing`, reason: 'Manage mailbox delegation and sending addresses, and turn forwarding on or off.' },
    ],
  },
  {
    id: 'data_transfer',
    name: 'Hand over Drive and Calendar',
    does: "Transfers a departing person's Drive files and calendars to someone else.",
    without_it: 'Offboarding cannot hand over Drive files or calendars.',
    required: false,
    api: GOOGLE_APIS.admin,
    scopes: [
      { scope: `${A}admin.datatransfer`, reason: "Transfer a departing user's Drive and Calendar data during offboarding." },
    ],
  },
  {
    id: 'drive',
    name: 'Drive sharing',
    does: 'Finds files shared outside your organisation and removes that sharing, and stores files Helios creates.',
    without_it: 'No external sharing audit and no bulk removal of sharing.',
    required: false,
    api: GOOGLE_APIS.drive,
    scopes: [
      { scope: `${A}drive`, reason: 'External-sharing audit and bulk-revoke of Drive permissions.' },
      { scope: `${A}drive.file`, reason: 'Access files Helios itself creates.' },
      { scope: `${A}drive.readonly`, reason: 'Read-only Drive access for the external-sharing audit.' },
    ],
  },
  {
    id: 'calendar',
    name: 'Calendars',
    does: "Manages people's calendars and their sharing, for example handing a calendar over when someone leaves.",
    without_it: 'Lifecycle actions cannot change calendars or calendar sharing.',
    required: false,
    api: GOOGLE_APIS.calendar,
    scopes: [
      { scope: `${A}calendar`, reason: 'Manage calendars and their sharing (hand-off during lifecycle actions). Rooms and equipment need the separate calendar-resource scope.' },
    ],
  },
  {
    id: 'mobile_devices',
    name: 'Mobile devices',
    does: 'Lets the Google API proxy read and act on the phones and tablets that sync with Google Workspace. No page lists them, and offboarding does not block or wipe them.',
    without_it: 'The Google API proxy cannot reach mobile devices.',
    required: false,
    api: GOOGLE_APIS.admin,
    scopes: [
      { scope: `${A}admin.directory.device.mobile`, reason: 'View and act on mobile devices through the Google API proxy.' },
    ],
  },
  {
    id: 'rooms',
    name: 'Rooms and equipment',
    does: 'Lists, creates and changes buildings, meeting rooms and equipment.',
    without_it: 'No rooms and equipment page.',
    required: false,
    api: GOOGLE_APIS.admin,
    scopes: [
      { scope: `${A}admin.directory.resource.calendar.readonly`, reason: 'List buildings, rooms and equipment (calendar resources).' },
      { scope: `${A}admin.directory.resource.calendar`, reason: 'Create, update and delete buildings, rooms and equipment through the API.' },
    ],
  },
  {
    id: 'group_settings',
    name: 'Group settings',
    does: 'Applies and checks a group\'s settings (who can post, moderation, replies, Collaborative Inbox) when a group is created from a scenario.',
    without_it: 'Groups are still created, but their settings are left at Google\'s defaults.',
    required: false,
    api: GOOGLE_APIS.groupsSettings,
    scopes: [
      { scope: `${A}apps.groups.settings`, reason: 'Apply and verify group settings when a group is created from a scenario (who can post, moderation, replies, Collaborative Inbox).' },
    ],
  },
  {
    id: 'vault',
    name: 'Vault holds',
    does: "Places a Google Vault hold to keep a departing person's mail and files before the account is deleted (Business Plus and above).",
    without_it: 'Offboarding cannot place a Vault hold.',
    required: false,
    api: GOOGLE_APIS.vault,
    scopes: [
      { scope: `${A}ediscovery`, reason: "Create Google Vault holds to preserve a departing user's Mail and Drive before deletion (Business Plus and above)." },
    ],
  },
  {
    id: 'custom_attributes',
    name: 'Custom user attributes',
    does: 'Adds Helios fields, such as account purpose, to the Google user record.',
    without_it: 'Helios-specific fields are kept in Helios only.',
    required: false,
    api: GOOGLE_APIS.admin,
    scopes: [
      { scope: `${A}admin.directory.userschema`, reason: 'Define custom user attributes (schemas) so Helios-specific fields can be stored on the Google user record.' },
    ],
  },
  {
    // D-050 / D-083: the only feature that reaches mail content. Opt-in, minted
    // only for the Gmail messages paths, never part of REQUIRED_SCOPES.
    // gmail.modify covers search, Trash and restore; permanent delete would need
    // the full mail scope and is deliberately not offered.
    id: 'mail_search',
    name: 'Mail Search',
    does: 'Finds a message an admin names (by sender, subject or message ID) in every mailbox and moves the copies to Trash, where Gmail keeps them 30 days. Message bodies are never shown or stored, and every search and removal is recorded.',
    without_it: 'Mail Search cannot run. Nothing else needs this permission.',
    required: false,
    opt_in: true,
    api: GOOGLE_APIS.gmail,
    scopes: [
      { scope: `${A}gmail.modify`, reason: 'Search mailboxes for a named message and move it to Trash or back (no permanent delete).' },
    ],
  },
  {
    // DWD matches scope strings exactly: a tenant with the full directory scope
    // refuses a token for the read-only one (verified live 2026-09-08), so the
    // relay can only narrow a read if these are authorised separately.
    id: 'api_relay',
    name: 'Read-only API relay',
    does: "Lets the API relay (Settings > Security) use read-only access for reads, so a tool connected through Helios can look but not change.",
    without_it: 'The API relay cannot narrow reads to read-only access.',
    required: false,
    api: GOOGLE_APIS.admin,
    scopes: [
      { scope: `${A}admin.directory.user.readonly`, reason: 'API relay: read-only tokens for user reads.' },
      { scope: `${A}admin.directory.group.readonly`, reason: 'API relay: read-only tokens for group reads.' },
      { scope: `${A}admin.directory.orgunit.readonly`, reason: 'API relay: read-only tokens for org unit reads.' },
      { scope: `${A}admin.directory.domain.readonly`, reason: 'API relay: read-only tokens for domain reads.' },
    ],
  },
]

/** The required group: what connecting and syncing need. */
export const SCOPE_DETAILS: ScopeDetail[] = PERMISSION_FEATURES.filter((f) => f.required).flatMap((f) => f.scopes)

/**
 * The contract: the only scopes every connected workspace must authorise, and
 * what unknown paths fall back to. Kept to "Connect and sync" so that leaving
 * any feature out at setup never breaks another feature.
 */
export const REQUIRED_SCOPES: string[] = SCOPE_DETAILS.map((s) => s.scope)

/** Comma-separated form Google's Admin Console expects when authorising a client. */
export const REQUIRED_SCOPES_CSV: string = REQUIRED_SCOPES.join(',')

/**
 * Every feature's scopes. None is minted by default: each feature's own client
 * requests only its scopes, so a scope an admin left out fails that one feature
 * and nothing else.
 */
export const OPTIONAL_SCOPE_DETAILS: ScopeDetail[] = PERMISSION_FEATURES.filter((f) => !f.required).flatMap((f) => f.scopes)

/**
 * The FULL set an admin is asked to authorise in Admin Console → API Controls →
 * Domain-wide delegation, in feature order. The setup screen offers all of it by
 * default, so one authorisation covers every feature.
 */
export const DELEGATION_SCOPE_DETAILS: ScopeDetail[] = PERMISSION_FEATURES.flatMap((f) => f.scopes)
export const DELEGATION_SCOPES: string[] = DELEGATION_SCOPE_DETAILS.map((s) => s.scope)
export const DELEGATION_SCOPES_CSV: string = DELEGATION_SCOPES.join(',')

/** Every API Helios can call, once each, in feature order. */
export const GOOGLE_API_LIST: GoogleApi[] = PERMISSION_FEATURES
  .map((f) => f.api)
  .filter((api, i, all) => all.findIndex((x) => x.id === api.id) === i)

/**
 * Google's page that turns on several APIs at once in a Cloud project. With the
 * project id it opens on that project; without it, Google asks which one.
 */
export function enableApisLink(apiIds: string[], projectId?: string | null): string {
  const project = projectId ? `&project=${encodeURIComponent(projectId)}` : ''
  return `https://console.cloud.google.com/flows/enableapi?apiid=${apiIds.map(encodeURIComponent).join(',')}${project}`
}

// ---------------------------------------------------------------------------
// Scope contract v2 (2026-12-01) and per-call minting.
// ---------------------------------------------------------------------------
//
// Google domain-wide delegation is all-or-nothing PER TOKEN EXCHANGE: a JWT that
// asks for one scope the tenant has not authorised is refused outright, so every
// call that minted "the full list" failed the moment the list grew. That is how
// adding `userschema` in August 2026 broke every connected workspace.
//
// v1 (2026-09-08) was 17 scopes. v2 narrows it to "Connect and sync" so a
// feature can be left out at setup (decision recorded in the north-star tracker,
// 2026-12-01; no install existed, so nobody re-authorises).
//
// Two rules, enforced by google-scopes.contract.test.ts:
//
//   1. REQUIRED_SCOPES is a WIRE CONTRACT. Its content hash is pinned. Changing
//      it is a deliberate decision recorded in the north-star tracker, then the
//      pin is bumped. Existing tenants must re-authorise after such a change.
//
//   2. Nothing mints the full list per call. `googleScopesForPath()` returns the
//      minimal scopes for one request. Paths it does not know fall back to the
//      contract, never to a wider set, so a feature's scope can only ever be
//      requested by the path that needs it. A scope the admin left out fails
//      that one feature with a clear 401; nothing else notices.

export const SCOPE_CONTRACT_VERSION = 2

const G = A

/**
 * Per-path scope map. Order matters: first match wins. Patterns are matched
 * against the Google API path with the leading slash and version removed
 * (`admin/directory/v1/users/x` -> `admin/directory/users/x`).
 */
interface PathScopeRule {
  test: RegExp
  read: string[]
  write: string[]
}

const PATH_SCOPES: PathScopeRule[] = [
  // Google DWD matches scope strings exactly: a tenant that authorised
  // `admin.directory.user` refuses a token for `admin.directory.user.readonly`
  // (AGENT-RULES.md). So reads mint the same scope as writes; the
  // narrowing is per API family, not per verb. Only scopes present in
  // DELEGATION_SCOPES may appear here (the contract test enforces it).
  // Directory: schemas need their own scope (optional; per-call only).
  { test: /^admin\/directory\/customer\/[^/]+\/schemas/, read: [`${G}admin.directory.userschema`], write: [`${G}admin.directory.userschema`] },
  // Directory: user security sub-resources (tokens, ASPs, verification codes, signOut).
  { test: /^admin\/directory\/users\/[^/]+\/(tokens|asps|verificationCodes|signOut)/, read: [`${G}admin.directory.user.security`], write: [`${G}admin.directory.user.security`] },
  // Directory: users (incl. undelete, aliases, photos, makeAdmin).
  { test: /^admin\/directory\/users/, read: [`${G}admin.directory.user`], write: [`${G}admin.directory.user`] },
  // Directory: group members, then groups.
  { test: /^admin\/directory\/groups\/[^/]+\/(members|hasMember)/, read: [`${G}admin.directory.group.member`], write: [`${G}admin.directory.group.member`] },
  { test: /^admin\/directory\/groups/, read: [`${G}admin.directory.group`], write: [`${G}admin.directory.group`] },
  // Directory: customer-scoped resources.
  { test: /^admin\/directory\/customer\/[^/]+\/orgunits/, read: [`${G}admin.directory.orgunit`], write: [`${G}admin.directory.orgunit`] },
  { test: /^admin\/directory\/customer\/[^/]+\/domains/, read: [`${G}admin.directory.domain`], write: [`${G}admin.directory.domain`] },
  { test: /^admin\/directory\/customer\/[^/]+\/devices\/mobile/, read: [`${G}admin.directory.device.mobile`], write: [`${G}admin.directory.device.mobile`] },
  // Directory: calendar resources (calendars, buildings, features). Optional
  // scopes, per-call only. Both variants are advertised, so unlike the contract
  // families above a read can use the readonly one.
  { test: /^admin\/directory\/customer\/[^/]+\/resources/, read: [`${G}admin.directory.resource.calendar.readonly`], write: [`${G}admin.directory.resource.calendar`] },
  // Groups Settings API (www.googleapis.com/groups/v1/groups/{email}). Optional
  // scope, per call only; there is no read-only variant.
  { test: /^groups\/groups(\/|$)/, read: [`${G}apps.groups.settings`], write: [`${G}apps.groups.settings`] },
  // Cloud Identity Policy API (cloudidentity.googleapis.com/v1/policies). Optional
  // scope, per call only. Helios only reads policies, so both verbs mint the
  // read-only scope: a write would be refused by Google, never widened.
  { test: /^policies(\/|$)/, read: [`${G}cloud-identity.policies.readonly`], write: [`${G}cloud-identity.policies.readonly`] },
  // Reports (only read-only scopes exist for these).
  { test: /^admin\/reports\/activity/, read: [`${G}admin.reports.audit.readonly`], write: [`${G}admin.reports.audit.readonly`] },
  { test: /^admin\/reports\/usage/, read: [`${G}admin.reports.usage.readonly`], write: [`${G}admin.reports.usage.readonly`] },
  // Data transfer.
  { test: /^admin\/datatransfer/, read: [`${G}admin.datatransfer`], write: [`${G}admin.datatransfer`] },
  // Licensing.
  { test: /^apps\/licensing/, read: [`${G}apps.licensing`], write: [`${G}apps.licensing`] },
  // Gmail settings: sendAs, delegates and forwarding need the sharing scope; the rest basic.
  { test: /^gmail\/users\/[^/]+\/settings\/(sendAs|delegates|forwardingAddresses)/, read: [`${G}gmail.settings.basic`, `${G}gmail.settings.sharing`], write: [`${G}gmail.settings.basic`, `${G}gmail.settings.sharing`] },
  // Auto-forwarding: Google reads it with the basic scope but only changes it
  // (on or off) with the sharing scope. Both are in the same feature, so a
  // workspace that granted one granted the other.
  { test: /^gmail\/users\/[^/]+\/settings\/autoForwarding/, read: [`${G}gmail.settings.basic`], write: [`${G}gmail.settings.basic`, `${G}gmail.settings.sharing`] },
  { test: /^gmail\/users\/[^/]+\/settings/, read: [`${G}gmail.settings.basic`], write: [`${G}gmail.settings.basic`] },
  // Gmail messages (Mail Search, D-083). Opt-in scope, per call only. Search,
  // Trash and untrash all sit under gmail.modify; there is no narrower scope
  // that can move a message to Trash.
  { test: /^gmail\/users\/[^/]+\/messages/, read: [`${G}gmail.modify`], write: [`${G}gmail.modify`] },
  // Calendar and Drive (drive.readonly is in the Drive feature, so reads can use it).
  { test: /^calendar/, read: [`${G}calendar`], write: [`${G}calendar`] },
  { test: /^drive/, read: [`${G}drive.readonly`], write: [`${G}drive`] },
]

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Strip leading slashes and any `/vN/` version segment. */
export function normaliseGooglePath(path: string): string {
  return String(path || '')
    .replace(/^\/+/, '')
    .split('/')
    .filter((seg) => seg && !/^v\d+(?:beta\d*|alpha)?$/i.test(seg))
    .join('/')
}

/**
 * Minimal scopes to mint for one Google API call. Unknown paths return the
 * contract, "Connect and sync" (never wider). `fellBack` tells the caller so it can log
 * the gap; every fallback is a candidate row for PATH_SCOPES.
 */
export function googleScopesForPath(method: string, path: string): { scopes: string[]; fellBack: boolean } {
  const p = normaliseGooglePath(path)
  const isRead = READ_METHODS.has(String(method || 'GET').toUpperCase())
  for (const rule of PATH_SCOPES) {
    if (rule.test.test(p)) return { scopes: isRead ? rule.read : rule.write, fellBack: false }
  }
  return { scopes: REQUIRED_SCOPES, fellBack: true }
}

/**
 * Scopes for a googleapis SDK client that serves several calls: the union of
 * what each path needs, in first-seen order. Every path must have a PATH_SCOPES
 * rule; a fallback would silently widen the client to the whole contract, so it
 * throws instead.
 */
export function googleScopesForPaths(method: string, paths: string[]): string[] {
  const out: string[] = []
  for (const path of paths) {
    const { scopes, fellBack } = googleScopesForPath(method, path)
    if (fellBack) throw new Error(`google-scopes: no PATH_SCOPES rule for ${method} ${path}`)
    for (const s of scopes) if (!out.includes(s)) out.push(s)
  }
  return out
}

/**
 * Default scopes for the long-lived Admin SDK clients in the service layer
 * (`new JWT({ scopes })`), named by the calls each one serves. These used to be
 * hard-coded in each service. Contract scopes only: a feature's scope here would
 * fail every call from that client on a workspace that left the feature out. A
 * call that needs a feature's scope builds its own client from
 * googleScopesForPath() (see listCalendarResources).
 */
export const ADMIN_SDK_CLIENT_SCOPES = {
  /**
   * google-workspace.service: users, groups, org units, domains (Directory API
   * only; the audit log has its own client).
   */
  workspace: googleScopesForPaths('POST', [
    'admin/directory/v1/users',
    'admin/directory/v1/groups',
    'admin/directory/v1/customer/my_customer/orgunits',
    'admin/directory/v1/customer/my_customer/domains',
  ]),
  /** user-onboarding.service: create the user, add to groups, place in an org unit. */
  onboarding: googleScopesForPaths('POST', [
    'admin/directory/v1/users',
    'admin/directory/v1/groups',
    'admin/directory/v1/customer/my_customer/orgunits',
  ]),
}
