/**
 * Wording for the app register. Kept apart from the component so the rules are
 * tested: nothing reads as safe or settled without an event from Google that
 * says so, and values Helios has not seen are shown as Google wrote them.
 */

export type PostureStatus = 'not_checked' | 'not_confirmed' | 'allow' | 'sign_in_only' | 'block' | 'other' | 'mixed' | 'partial';
export type Tone = 'ok' | 'warning' | 'neutral';

export interface PostureOrgUnit {
  orgUnit: string | null;
  /** 'workspace': the top level; 'org_unit': a sub-unit; 'unknown': Helios could not tell. */
  scope?: 'workspace' | 'org_unit' | 'unknown';
  value: 'allow' | 'sign_in_only' | 'block' | 'other';
  rawValue: string | null;
  changedBy: string | null;
  changedAt: string;
}

export interface AppDecision {
  clientId: string;
  appName: string | null;
  orgUnit: string | null;
  access: 'blocked' | 'limited' | 'not_configured' | 'other';
  rawValue: string | null;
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
  return units
    .map((o) => `${orgUnitName(o.orgUnit)}${treeKnown && o.scope === 'unknown' ? ' (no longer in Google)' : ''}: "${o.rawValue ?? 'unknown'}"`)
    .join('; ');
}

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function postureText(
  status: PostureStatus,
  byOrgUnit: PostureOrgUnit[],
  checkedFrom: string | null,
  lastError: string | null,
  rootConfirmed = false,
): { tone: Tone; title: string; detail: string } {
  const first = byOrgUnit.find((o) => o.scope === 'workspace') ?? byOrgUnit[0];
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
      return {
        tone: 'warning',
        title: 'Any third-party app can connect',
        detail: `Set to "${first?.rawValue ?? 'Allow'}" in ${orgUnitName(first?.orgUnit ?? null)} by ${who(first?.changedBy ?? null)} on ${formatDate(first?.changedAt ?? null)}.`,
      };
    case 'block':
      if (!rootConfirmed) {
        return {
          tone: 'neutral',
          title: `Only approved apps in ${orgUnitName(first?.orgUnit ?? null)}`,
          detail: `Set to "${first?.rawValue ?? "Don't Allow"}" by ${who(first?.changedBy ?? null)} on ${formatDate(first?.changedAt ?? null)}. Helios could not confirm this covers the whole workspace; check in Google.`,
        };
      }
      return {
        tone: 'ok',
        title: 'Only apps you approve can connect',
        detail: `Set to "${first?.rawValue ?? "Don't Allow"}" in ${orgUnitName(first?.orgUnit ?? null)} by ${who(first?.changedBy ?? null)} on ${formatDate(first?.changedAt ?? null)}.`,
      };
    case 'sign_in_only':
      return {
        tone: rootConfirmed ? 'ok' : 'neutral',
        title: rootConfirmed
          ? 'Only sign-in apps connect without approval'
          : `Only sign-in apps without approval in ${orgUnitName(first?.orgUnit ?? null)}`,
        detail: `Set to "${first?.rawValue ?? 'Allow Sign in with Google only'}" ${rootConfirmed ? `in ${orgUnitName(first?.orgUnit ?? null)} ` : ''}by ${who(first?.changedBy ?? null)} on ${formatDate(first?.changedAt ?? null)}. Apps that ask for more than a name, email and picture need an admin's approval.${rootConfirmed ? '' : ' Helios could not confirm this covers the whole workspace; check in Google.'}`,
      };
    case 'partial':
      return {
        tone: 'warning',
        title: 'Changed only in some org units',
        detail: `${unitList(byOrgUnit)}. Google's log shows no change for the rest of the workspace, which keeps Google's default: any app can connect.`,
      };
    case 'other':
      return {
        tone: 'neutral',
        title: `Set to "${first?.rawValue ?? 'unknown'}"`,
        detail: `In ${orgUnitName(first?.orgUnit ?? null)} by ${who(first?.changedBy ?? null)} on ${formatDate(first?.changedAt ?? null)}. Check in Google what this allows.`,
      };
    case 'mixed':
      return {
        tone: 'warning',
        title: 'Org units are set differently',
        detail: unitList(byOrgUnit),
      };
  }
}

export function accessText(d: Pick<AppDecision, 'access' | 'rawValue'>): string {
  switch (d.access) {
    case 'blocked': return 'Blocked';
    case 'limited': return 'Limited';
    case 'not_configured': return 'Not configured';
    default: return d.rawValue ?? 'Unknown';
  }
}

export function requestStatusText(status: 'waiting' | 'decided' | 'asked_again', current: AppDecision | null): string {
  if (status === 'waiting') return 'Waiting for a decision in Google';
  if (!current) return 'Decided in Google';
  const where = `${accessText(current)} in ${orgUnitName(current.orgUnit)} by ${who(current.by)}, ${formatDate(current.at)}`;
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
