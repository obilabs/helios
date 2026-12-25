/**
 * Wording for the app register. Kept apart from the component so the rules are
 * tested: nothing reads as safe or settled without an event from Google that
 * says so, and values Helios has not seen are shown as Google wrote them.
 */

export type PostureStatus = 'not_checked' | 'not_confirmed' | 'allow' | 'sign_in_only' | 'block' | 'other' | 'mixed' | 'partial';
export type Tone = 'ok' | 'warning' | 'neutral';

export interface PostureOrgUnit {
  org_unit: string | null;
  /** 'workspace': the top level; 'org_unit': a sub-unit; 'group' / 'conditional': a group or some users only; 'unknown': Helios could not tell. */
  scope?: 'workspace' | 'org_unit' | 'group' | 'conditional' | 'unknown';
  value: 'allow' | 'sign_in_only' | 'block' | 'other';
  raw_value: string | null;
  /** Google's default, not a choice anyone made (only known from Google's settings). */
  is_default?: boolean;
  changed_by: string | null;
  /** Null when Google's settings show the value but the log has no change for it. */
  changed_at: string | null;
}

/** Where the posture came from: Google's settings (Policy API) or Google's admin log only. */
export interface PostureSource {
  source: 'policy' | 'log';
  readAt: string | null;
}

export type PolicyCheckStatus = 'ok' | 'not_read' | 'scope_missing' | 'api_disabled' | 'not_connected' | 'error';

export interface AppDecision {
  client_id: string;
  app_name: string | null;
  org_unit: string | null;
  access: 'blocked' | 'limited' | 'not_configured' | 'other';
  raw_value: string | null;
  by: string | null;
  at: string;
}

export const formatDate = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';

export const who = (email: string | null): string => email || 'Unknown or system';

const orgUnitName = (o: string | null) => o || 'an org unit';

/** Lists org units for the mixed/partial messages; a unit Google no longer has is marked. */
function unitList(units: PostureOrgUnit[]): string {
  const treeKnown = units.some((o) => o.scope === 'workspace' || o.scope === 'org_unit');
  const mark = (o: PostureOrgUnit) =>
    o.scope === 'group' ? ' (group)'
      : o.scope === 'conditional' ? ' (some users only)'
        : treeKnown && o.scope === 'unknown' ? ' (no longer in Google)' : '';
  return units
    .map((o) => `${orgUnitName(o.org_unit)}${mark(o)}: "${o.raw_value ?? 'unknown'}"${o.is_default ? " (Google's default)" : ''}`)
    .join('; ');
}

/** " by X on Y" when the log says who changed it; otherwise nothing (never an empty "on"). */
function setBy(o: PostureOrgUnit | undefined): string {
  return o?.changed_at ? ` by ${who(o.changed_by)} on ${formatDate(o.changed_at)}` : '';
}

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function postureText(
  status: PostureStatus,
  byOrgUnit: PostureOrgUnit[],
  checkedFrom: string | null,
  lastError: string | null,
  rootConfirmed = false,
  from: PostureSource = { source: 'log', readAt: null },
): { tone: Tone; title: string; detail: string } {
  const first = byOrgUnit.find((o) => o.scope === 'workspace') ?? byOrgUnit[0];
  const fromSettings = from.source === 'policy';
  // Read from Google's settings: say when, so a stale read is visible.
  const readNote = fromSettings && from.readAt ? ` Read from Google's settings on ${formatDate(from.readAt)}.` : '';
  const where = orgUnitName(first?.org_unit ?? null);
  switch (status) {
    case 'not_checked':
      return {
        tone: 'neutral',
        title: 'Not checked yet',
        detail: lastError
          ? `Helios could not read Google's admin log: ${lastError}`
          : "Helios has not read Google's admin log yet.",
      };
    case 'not_confirmed':
      return {
        tone: 'warning',
        title: 'Probably open to any third-party app',
        detail: `Google's default lets any third-party app connect. Helios found no change to this setting in Google's log${checkedFrom ? ` since ${formatDate(checkedFrom)}` : ''}. Check it in Google to be sure.`,
      };
    case 'allow':
      if (fromSettings && first?.is_default) {
        return {
          tone: 'warning',
          title: 'Any third-party app can connect',
          detail: `This is Google's default and it has not been changed.${readNote}`,
        };
      }
      return {
        tone: 'warning',
        title: 'Any third-party app can connect',
        detail: `Set to "${first?.raw_value ?? 'Allow'}" in ${where}${setBy(first)}.${readNote}`,
      };
    case 'block':
      if (!rootConfirmed) {
        return {
          tone: 'neutral',
          title: `Only approved apps in ${where}`,
          detail: `Set to "${first?.raw_value ?? "Don't Allow"}"${setBy(first)}. Helios could not confirm this covers the whole workspace; check in Google.`,
        };
      }
      return {
        tone: 'ok',
        title: 'Only apps you approve can connect',
        detail: `Set to "${first?.raw_value ?? "Don't Allow"}" in ${where}${setBy(first)}.${readNote}`,
      };
    case 'sign_in_only': {
      const label = `"${first?.raw_value ?? 'Allow Sign in with Google only'}"`;
      return {
        tone: rootConfirmed ? 'ok' : 'neutral',
        title: rootConfirmed
          ? 'Only sign-in apps connect without approval'
          : `Only sign-in apps without approval in ${where}`,
        detail: rootConfirmed
          ? `Set to ${label} in ${where}${setBy(first)}. Apps that ask for more than a name, email and picture need an admin's approval.${readNote}`
          : `Set to ${label}${setBy(first)}. Apps that ask for more than a name, email and picture need an admin's approval. Helios could not confirm this covers the whole workspace; check in Google.`,
      };
    }
    case 'partial': {
      const changed = fromSettings ? byOrgUnit.filter((o) => o.scope !== 'workspace') : byOrgUnit;
      return {
        tone: 'warning',
        title: 'Changed only in some org units',
        detail: fromSettings
          ? `${unitList(changed)}. The rest of the workspace keeps Google's default: any app can connect.${readNote}`
          : `${unitList(changed)}. Google's log shows no change for the rest of the workspace, which keeps Google's default: any app can connect.`,
      };
    }
    case 'other':
      return {
        tone: 'neutral',
        title: `Set to "${first?.raw_value ?? 'unknown'}"`,
        detail: `In ${where}${setBy(first)}. Check in Google what this allows.${readNote}`,
      };
    case 'mixed':
      return {
        tone: 'warning',
        title: 'Org units are set differently',
        detail: fromSettings ? `${unitList(byOrgUnit)}.${readNote}` : unitList(byOrgUnit),
      };
  }
}

/**
 * What to tell the admin about Helios's own read of the setting (Policy API).
 * Null when there is nothing to fix. The register still works from Google's
 * admin log without it, but the log cannot show a setting nobody changed.
 */
export function policyCheckText(
  status: PolicyCheckStatus,
  error: string | null,
  source: 'policy' | 'log',
  readAt: string | null,
): { kind: 'scope' | 'api' | 'error'; title: string; detail: string } | null {
  const fallback = source === 'policy' && readAt
    ? ` The register shows the last read, from ${formatDate(readAt)}.`
    : " Until then the register works from Google's admin log, which shows only changes.";
  switch (status) {
    case 'scope_missing':
      return {
        kind: 'scope',
        title: 'Helios cannot read this setting directly yet',
        detail: `To read it, add the read-only scope below to Helios in Google's domain-wide delegation.${fallback}`,
      };
    case 'api_disabled':
      return {
        kind: 'api',
        title: 'Helios cannot read this setting directly yet',
        detail: `Turn on the Cloud Identity API in the Google Cloud project that holds Helios's service account.${fallback}`,
      };
    case 'error':
      return {
        kind: 'error',
        title: 'Reading this setting from Google failed',
        detail: `${error ? `Google said: ${error}. ` : ''}Helios tries again within the hour.${fallback}`,
      };
    default:
      return null;
  }
}

export function accessText(d: Pick<AppDecision, 'access' | 'raw_value'>): string {
  switch (d.access) {
    case 'blocked': return 'Blocked';
    case 'limited': return 'Limited';
    case 'not_configured': return 'Not configured';
    default: return d.raw_value ?? 'Unknown';
  }
}

export function requestStatusText(status: 'waiting' | 'decided' | 'asked_again', current: AppDecision | null): string {
  if (status === 'waiting') return 'Waiting for a decision in Google';
  if (!current) return 'Decided in Google';
  const where = `${accessText(current)} in ${orgUnitName(current.org_unit)} by ${who(current.by)}, ${formatDate(current.at)}`;
  return status === 'decided' ? `Decided: ${where}` : `Asked again after the decision (${where})`;
}

export function rejectionText(reason: string | null): string {
  if (reason === 'SCOPE_BLOCK') return 'App not approved (workspace setting)';
  if (reason === 'EXPLICIT_ADMIN_BLOCK') return 'App blocked by an admin';
  return reason ?? 'Refused';
}

export function riskSummary(scopeRisk: Record<string, string> | null): string {
  if (!scopeRisk) return '';
  const counts: Record<string, number> = {};
  for (const r of Object.values(scopeRisk)) counts[r] = (counts[r] || 0) + 1;
  return Object.entries(counts).map(([r, n]) => `${n} ${r.toLowerCase()}`).join(', ');
}
