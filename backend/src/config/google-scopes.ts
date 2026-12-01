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
 * Least privilege: each scope carries the reason it is needed so the connect
 * screen can show the admin exactly what they are granting and why.
 */

export interface ScopeDetail {
  scope: string
  reason: string
}

export const SCOPE_DETAILS: ScopeDetail[] = [
  { scope: 'https://www.googleapis.com/auth/admin.directory.user', reason: 'Read and manage Workspace users (create, suspend, offboard).' },
  { scope: 'https://www.googleapis.com/auth/admin.directory.user.security', reason: 'Manage user security settings (2-step verification, recovery, app passwords) during on/offboarding.' },
  { scope: 'https://www.googleapis.com/auth/admin.directory.group', reason: 'Read and manage groups.' },
  { scope: 'https://www.googleapis.com/auth/admin.directory.group.member', reason: 'Add and remove group members.' },
  { scope: 'https://www.googleapis.com/auth/admin.directory.orgunit', reason: 'Read and manage organizational units.' },
  { scope: 'https://www.googleapis.com/auth/admin.directory.domain', reason: 'Read domain configuration.' },
  { scope: 'https://www.googleapis.com/auth/admin.directory.device.mobile', reason: 'View and act on mobile devices during offboarding.' },
  { scope: 'https://www.googleapis.com/auth/admin.reports.audit.readonly', reason: 'Read the admin audit log (activity feed and compliance evidence).' },
  { scope: 'https://www.googleapis.com/auth/admin.reports.usage.readonly', reason: 'Read usage reports (adoption metrics).' },
  { scope: 'https://www.googleapis.com/auth/admin.datatransfer', reason: "Transfer a departing user's Drive and Calendar data during offboarding." },
  { scope: 'https://www.googleapis.com/auth/apps.licensing', reason: 'Read and assign Workspace licenses.' },
  { scope: 'https://www.googleapis.com/auth/calendar', reason: 'Manage calendars and their sharing (hand-off during lifecycle actions). Rooms and equipment need the separate calendar-resource scope.' },
  { scope: 'https://www.googleapis.com/auth/drive', reason: 'External-sharing audit and bulk-revoke of Drive permissions.' },
  { scope: 'https://www.googleapis.com/auth/drive.file', reason: 'Access files Helios itself creates.' },
  { scope: 'https://www.googleapis.com/auth/drive.readonly', reason: 'Read-only Drive access for the external-sharing audit.' },
  { scope: 'https://www.googleapis.com/auth/gmail.settings.basic', reason: 'Read and apply Gmail settings (e.g. delegation) during lifecycle actions.' },
  { scope: 'https://www.googleapis.com/auth/gmail.settings.sharing', reason: 'Manage email signatures and sending settings.' },
]

/**
 * BASE scopes: minted by the transparent proxy on EVERY call and requested by the
 * base API clients. Because Google's domain-wide delegation is all-or-nothing per
 * token exchange, EVERY scope here must be authorised by every connected tenant or
 * all calls 401 — so adding a scope here is a breaking change for existing tenants
 * (they must re-authorise). Keep this list to what the product needs on the common
 * path; niche/optional capabilities go in OPTIONAL_SCOPE_DETAILS instead.
 */
export const REQUIRED_SCOPES: string[] = SCOPE_DETAILS.map((s) => s.scope)

/** Comma-separated form Google's Admin Console expects when authorising a client. */
export const REQUIRED_SCOPES_CSV: string = REQUIRED_SCOPES.join(',')

/**
 * OPTIONAL scopes: needed only by specific niche features (e.g. Google Vault holds
 * via `ediscovery`). They are NOT minted by the proxy default — the feature's own
 * client requests them directly — so adding one here NEVER blanket-401s a tenant
 * that didn't authorise it; that one feature simply fails until it is authorised.
 * They ARE advertised in the delegation list below, so a one-time DWD authorisation
 * can cover them upfront (recommended: authorise the full set at setup, so a later
 * release that lights up an optional feature needs no re-authorisation).
 */
export const OPTIONAL_SCOPE_DETAILS: ScopeDetail[] = [
  { scope: 'https://www.googleapis.com/auth/ediscovery', reason: "Create Google Vault holds to preserve a departing user's Mail and Drive before deletion (Business Plus and above)." },
  { scope: 'https://www.googleapis.com/auth/admin.directory.userschema', reason: 'Define custom user attributes (schemas) so Helios-specific fields can be stored on the Google user record.' },
  // Buildings, rooms and equipment. The `calendar` contract scope does NOT cover
  // these: Google refuses resources.calendars.list without one of the two below
  // (verified live 2026-09-11, ACCESS_TOKEN_SCOPE_INSUFFICIENT). Exact string
  // match again, so reads and writes each need their own authorisation.
  { scope: 'https://www.googleapis.com/auth/admin.directory.resource.calendar.readonly', reason: 'List buildings, rooms and equipment (calendar resources).' },
  { scope: 'https://www.googleapis.com/auth/admin.directory.resource.calendar', reason: 'Create, update and delete buildings, rooms and equipment through the API.' },
  // API relay (Settings > Security): under enforcement a read forwards with a
  // read-only token. DWD matches scope strings exactly, so those read-only
  // variants must be authorised separately or the relay cannot narrow. Verified
  // live 2026-09-08: a tenant with the full scope refuses the readonly one.
  { scope: 'https://www.googleapis.com/auth/admin.directory.user.readonly', reason: 'API relay: read-only tokens for user reads.' },
  { scope: 'https://www.googleapis.com/auth/admin.directory.group.readonly', reason: 'API relay: read-only tokens for group reads.' },
  { scope: 'https://www.googleapis.com/auth/admin.directory.orgunit.readonly', reason: 'API relay: read-only tokens for org unit reads.' },
  { scope: 'https://www.googleapis.com/auth/admin.directory.domain.readonly', reason: 'API relay: read-only tokens for domain reads.' },
  // Group scenarios (D-048): apply a scenario's group settings (who can post,
  // moderation, spam handling, replies, Collaborative Inbox) and read them back
  // to verify. Optional, per call only: a workspace without it still creates
  // plain groups through the contract `admin.directory.group` scope.
  { scope: 'https://www.googleapis.com/auth/apps.groups.settings', reason: 'Apply and verify group settings when a group is created from a scenario (who can post, moderation, replies, Collaborative Inbox).' },
  // App register (D-076, D-079): read the workspace's setting for apps that no
  // admin has configured ("any app can connect"). Read-only; the Policy API
  // cannot change this setting. Optional, per call only.
  { scope: 'https://www.googleapis.com/auth/cloud-identity.policies.readonly', reason: "Read Google's setting for third-party apps no admin has configured, so the app register can say whether any app can connect." },
]

/**
 * The FULL set an admin should authorise in Admin Console → API Controls →
 * Domain-wide delegation = base + optional. Advertise this (not just the base) in
 * the setup UI / copy-paste list / deep-link, so one authorisation covers every
 * current feature — required now and optional-but-may-be-used-later.
 */
export const DELEGATION_SCOPE_DETAILS: ScopeDetail[] = [...SCOPE_DETAILS, ...OPTIONAL_SCOPE_DETAILS]
export const DELEGATION_SCOPES: string[] = DELEGATION_SCOPE_DETAILS.map((s) => s.scope)
export const DELEGATION_SCOPES_CSV: string = DELEGATION_SCOPES.join(',')

// ---------------------------------------------------------------------------
// Scope contract v1 (frozen 2026-09-08) and per-call minting.
// ---------------------------------------------------------------------------
//
// Google domain-wide delegation is all-or-nothing PER TOKEN EXCHANGE: a JWT that
// asks for one scope the tenant has not authorised is refused outright, so every
// call that minted "the full list" failed the moment the list grew. That is how
// adding `userschema` in August 2026 broke every connected workspace.
//
// Two rules, enforced by google-scopes.contract.test.ts:
//
//   1. REQUIRED_SCOPES is a WIRE CONTRACT. Its content hash is pinned. Changing
//      it is a deliberate decision recorded in the north-star tracker, then the
//      pin is bumped. Existing tenants must re-authorise after such a change.
//
//   2. Nothing mints the full list per call. `googleScopesForPath()` returns the
//      minimal scopes for one request. Paths it does not know fall back to the
//      frozen contract, never to a wider set, so a new optional scope can only
//      ever be requested by the path that needs it. An unauthorised optional
//      scope fails that one feature with a clear 401; nothing else notices.

export const SCOPE_CONTRACT_VERSION = 1

const G = 'https://www.googleapis.com/auth/'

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
  // (AGENT-RULES.md). So reads mint the same contract scope as writes; the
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
  // Reports (readonly scopes are the contract scopes here).
  { test: /^admin\/reports\/activity/, read: [`${G}admin.reports.audit.readonly`], write: [`${G}admin.reports.audit.readonly`] },
  { test: /^admin\/reports\/usage/, read: [`${G}admin.reports.usage.readonly`], write: [`${G}admin.reports.usage.readonly`] },
  // Data transfer.
  { test: /^admin\/datatransfer/, read: [`${G}admin.datatransfer`], write: [`${G}admin.datatransfer`] },
  // Licensing.
  { test: /^apps\/licensing/, read: [`${G}apps.licensing`], write: [`${G}apps.licensing`] },
  // Gmail settings: sendAs, delegates and forwarding need the sharing scope; the rest basic.
  { test: /^gmail\/users\/[^/]+\/settings\/(sendAs|delegates|forwardingAddresses)/, read: [`${G}gmail.settings.basic`, `${G}gmail.settings.sharing`], write: [`${G}gmail.settings.basic`, `${G}gmail.settings.sharing`] },
  { test: /^gmail\/users\/[^/]+\/settings/, read: [`${G}gmail.settings.basic`], write: [`${G}gmail.settings.basic`] },
  // Calendar and Drive (drive.readonly IS a contract scope, so reads can use it).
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
 * frozen v1 contract (never wider). `fellBack` tells the caller so it can log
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
 * hard-coded in each service. Contract scopes only: an optional scope here would
 * fail every call from that client on a tenant that has not authorised it. A
 * call that needs an optional scope builds its own client from
 * googleScopesForPath() (see listCalendarResources).
 */
export const ADMIN_SDK_CLIENT_SCOPES = {
  /** google-workspace.service: users, groups, org units, domains, admin audit log. */
  workspace: googleScopesForPaths('POST', [
    'admin/directory/v1/users',
    'admin/directory/v1/groups',
    'admin/directory/v1/customer/my_customer/orgunits',
    'admin/directory/v1/customer/my_customer/domains',
    'admin/reports/v1/activity/users/all/applications/admin',
  ]),
  /** user-onboarding.service: create the user, add to groups, place in an org unit. */
  onboarding: googleScopesForPaths('POST', [
    'admin/directory/v1/users',
    'admin/directory/v1/groups',
    'admin/directory/v1/customer/my_customer/orgunits',
  ]),
  /** user-offboarding.service: suspend, revoke tokens and sign out, leave groups, mobile devices. */
  offboarding: googleScopesForPaths('POST', [
    'admin/directory/v1/users',
    'admin/directory/v1/users/{userKey}/tokens',
    'admin/directory/v1/groups',
    'admin/directory/v1/customer/my_customer/devices/mobile',
  ]),
}
