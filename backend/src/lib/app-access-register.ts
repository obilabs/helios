/**
 * The app register's read model: what an admin sees, worked out from the
 * Google events stored in `app_access_events` and the pull state.
 *
 * The rule throughout: nothing is shown as settled or safe without an event
 * that says so. No successful pull means "not checked"; a pull with no change
 * in it means "not confirmed" (Google's default lets any app connect); org
 * units that disagree are "mixed"; values Helios has not seen on a real tenant
 * are shown as Google wrote them.
 */
import { mapUnconfiguredAppsValue, type UnconfiguredAppsValue } from './app-access-events.js';
import { reduceUnconfiguredAppsPolicies, type GooglePolicy, type PolicyTarget } from './app-access-policy.js';

export interface StoredEvent {
  id: string;
  source: string;
  eventName: string;
  occurredAt: string | Date;
  actorEmail: string | null;
  clientId: string | null;
  appName: string | null;
  orgUnit: string | null;
  oldValue: string | null;
  newValue: string | null;
  scopes: string[] | null;
  scopeRisk: Record<string, string> | null;
}

export interface PullState {
  last_success_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  /** The earliest time the stored log covers. */
  covered_from: string | null;
  /** The last pull stopped at its page limit, so some events may be missing. */
  truncated: boolean;
}

export type AppAccess = 'blocked' | 'limited' | 'not_configured' | 'other';

/** Only values seen on a real tenant are mapped; the rest stay as written. */
export function mapAppAccessValue(value: string | null): AppAccess {
  if (value === 'Blocked') return 'blocked';
  if (value === 'Limited') return 'limited';
  if (value === 'Unconfigured') return 'not_configured';
  return 'other';
}

export interface AppDecision {
  client_id: string;
  app_name: string | null;
  org_unit: string | null;
  access: AppAccess;
  raw_value: string | null;
  by: string | null;
  at: string;
}

export type BlockedAttempt = { client_id: string | null; app_name: string | null; person_email: string | null; reason: string | null; count: number; first_at: string; last_at: string };

export interface OrgUnitTree {
  /** The top-level org unit's name, as Google returns it; null if it could not be read. */
  rootName: string | null;
  /** Names of every other org unit that exists now. */
  childNames: string[];
  /** The top level's id (no `id:` prefix), needed to read the Policy API's answer. */
  rootId?: string | null;
  /** Every org unit's id to its name, the top level included. */
  namesById?: Record<string, string>;
}

/** The last Policy API read of the unconfigured-apps setting (app_access_policy_state). */
export interface PolicyReadState {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  /** scope_missing, api_disabled, not_connected or error, for the last failed attempt. */
  lastErrorKind: string | null;
  /** The policies from the last successful read. */
  policies: GooglePolicy[] | null;
  truncated: boolean;
}

export type PolicyCheckStatus = 'ok' | 'not_read' | 'scope_missing' | 'api_disabled' | 'not_connected' | 'error';

export interface RegisterOptions {
  /**
   * The workspace's org units, from Google. A change in the named top level
   * covers the whole workspace; a change in a unit that no longer exists
   * (deleted or renamed) is shown but does not decide the verdict. Null when
   * Google could not be asked: then no change is taken as the whole workspace.
   */
  orgUnits?: OrgUnitTree | null;
  /** Refused sign-ins already grouped (by the database); otherwise grouped from `events`. */
  denyGroups?: BlockedAttempt[];
  /** The Policy API read of the setting, when Helios has tried one. */
  policy?: PolicyReadState | null;
}

export interface RegisterSummary {
  posture: {
    /** 'partial': only sub-units were changed; the top level follows Google's default as far as the log shows. */
    status: 'not_checked' | 'not_confirmed' | UnconfiguredAppsValue | 'mixed' | 'partial';
    /** True only when a change at the top level is in the log and Helios could tell it was the top level. */
    root_confirmed: boolean;
    checked_from: string | null;
    /**
     * 'policy': read from Google's settings (Policy API), which also covers a
     * workspace that never changed the setting. 'log': worked out from Google's
     * admin log only (slice 1), because the setting could not be read.
     */
    source: 'policy' | 'log';
    /** When the setting was read from Google, for source 'policy'. */
    read_at: string | null;
    by_org_unit: Array<{
      org_unit: string | null;
      scope: 'workspace' | 'org_unit' | 'group' | 'conditional' | 'unknown';
      value: UnconfiguredAppsValue;
      raw_value: string | null;
      /** True when this is Google's default, not a choice anyone made. */
      is_default?: boolean;
      changed_by: string | null;
      /** Null when Google's settings show the value but the log has no change for it. */
      changed_at: string | null;
    }>;
    policy_check: { status: PolicyCheckStatus; last_success_at: string | null; last_attempt_at: string | null; error: string | null };
  };
  requests: Array<{
    client_id: string;
    app_name: string | null;
    requester: string | null;
    requested_at: string;
    age_days: number;
    scopes: string[];
    scope_risk: Record<string, string> | null;
    status: 'waiting' | 'decided' | 'asked_again';
    /** The app's most recent decision in Google, in any org unit. */
    current: AppDecision | null;
  }>;
  blocked_attempts: BlockedAttempt[];
  app_decisions: AppDecision[];
  pull: PullState;
}

const iso = (t: string | Date) => new Date(t).toISOString();
const time = (t: string | Date) => new Date(t).getTime();
const DAY_MS = 24 * 60 * 60 * 1000;

function latestBy<T extends StoredEvent>(events: T[], key: (e: T) => string): Map<string, T> {
  const out = new Map<string, T>();
  for (const e of events) {
    const k = key(e);
    const prev = out.get(k);
    if (!prev || time(e.occurredAt) >= time(prev.occurredAt)) out.set(k, e);
  }
  return out;
}

function toDecision(e: StoredEvent): AppDecision {
  return { client_id: e.clientId as string, app_name: e.appName, org_unit: e.orgUnit, access: mapAppAccessValue(e.newValue),
    raw_value: e.newValue, by: e.actorEmail, at: iso(e.occurredAt) };
}

/** Where the Policy API read stands: never tried, last attempt failed (and why), or fine. */
export function policyCheckOf(policy: PolicyReadState | null): RegisterSummary['posture']['policy_check'] {
  if (!policy || !policy.lastAttemptAt) return { status: 'not_read', last_success_at: null, last_attempt_at: null, error: null };
  const failedLast = !!policy.lastErrorKind && (!policy.lastSuccessAt || time(policy.lastAttemptAt) > time(policy.lastSuccessAt));
  const known: PolicyCheckStatus[] = ['scope_missing', 'api_disabled', 'not_connected', 'error'];
  const status: PolicyCheckStatus = failedLast
    ? (known.includes(policy.lastErrorKind as PolicyCheckStatus) ? (policy.lastErrorKind as PolicyCheckStatus) : 'error')
    : 'ok';
  return { status, last_success_at: policy.lastSuccessAt, last_attempt_at: policy.lastAttemptAt, error: failedLast ? policy.lastError : null };
}

export function buildRegisterSummary(events: StoredEvent[], pull: PullState, now: Date = new Date(), opts: RegisterOptions = {}): RegisterSummary {
  const of = (name: string) => events.filter((e) => e.eventName === name);
  const tree = opts.orgUnits ?? null;
  const rootKnown = !!tree?.rootName;
  const scopeOf = (orgUnit: string | null): 'workspace' | 'org_unit' | 'unknown' => {
    if (!tree || orgUnit === null) return 'unknown';
    if (tree.rootName && orgUnit === tree.rootName) return 'workspace';
    if (tree.childNames.includes(orgUnit)) return 'org_unit';
    return 'unknown'; // deleted or renamed since the change
  };

  // Posture: the latest value per org unit.
  const settings = [...latestBy(of('CHANGE_UNCONFIGURED_APPS_ACCESS'), (e) => e.orgUnit ?? '').values()]
    .sort((a, b) => (a.orgUnit ?? '').localeCompare(b.orgUnit ?? ''))
    .map((e) => ({ org_unit: e.orgUnit, scope: scopeOf(e.orgUnit), value: mapUnconfiguredAppsValue(e.newValue), raw_value: e.newValue, changed_by: e.actorEmail, changed_at: iso(e.occurredAt) }));
  // With the top level known, units that no longer exist do not decide the verdict.
  const relevant = rootKnown ? settings.filter((s) => s.scope !== 'unknown') : settings;
  const rootSetting = relevant.find((s) => s.scope === 'workspace');
  let status: RegisterSummary['posture']['status'];
  if (!pull.last_success_at) status = 'not_checked';
  else if (relevant.length === 0) status = 'not_confirmed';
  else if (new Set(relevant.map((s) => s.value)).size > 1) status = 'mixed';
  else if (rootKnown && !rootSetting) status = 'partial';
  else status = relevant[0].value;
  let rootConfirmed = !!pull.last_success_at && !!rootSetting;
  let source: 'policy' | 'log' = 'log';
  let byOrgUnit: RegisterSummary['posture']['by_org_unit'] = settings;

  // Google's settings, when Helios could read them, decide the posture: they
  // also cover a workspace that never changed the setting. The log is kept for
  // who changed it and when, and wins only when it records a change made after
  // the last read (the next read will catch up).
  const policy = opts.policy ?? null;
  const policyCheck = policyCheckOf(policy);
  if (policy?.lastSuccessAt && policy.policies && tree) {
    const reduced = reduceUnconfiguredAppsPolicies(policy.policies, {
      rootId: tree.rootId ?? null,
      rootName: tree.rootName,
      names: tree.namesById ?? {},
      childCount: tree.childNames.length,
    });
    const readAt = time(policy.lastSuccessAt);
    const changedSince = of('CHANGE_UNCONFIGURED_APPS_ACCESS').some((e) => time(e.occurredAt) > readAt);
    if (reduced.workspace && !changedSince) {
      source = 'policy';
      rootConfirmed = true;
      const lastChange = latestBy(of('CHANGE_UNCONFIGURED_APPS_ACCESS'), (e) => e.orgUnit ?? '');
      const entry = (t: PolicyTarget, scope: RegisterSummary['posture']['by_org_unit'][number]['scope']) => {
        const name = t.group ? `Group ${t.group.replace(/^groups\//, '')}` : t.orgUnit;
        const ev = !t.group && t.orgUnit ? lastChange.get(t.orgUnit) : undefined;
        // The log's who/when is shown only when it agrees with the setting read.
        const agrees = !!ev && mapUnconfiguredAppsValue(ev.newValue) === t.setting.value;
        return {
          org_unit: name, scope, value: t.setting.value, raw_value: t.setting.label, is_default: t.setting.isDefault,
          changed_by: agrees ? ev!.actorEmail : null, changed_at: agrees ? iso(ev!.occurredAt) : null,
        };
      };
      byOrgUnit = [
        entry(reduced.workspace, 'workspace'),
        ...reduced.exceptions.map((t) => entry(t, t.kind === 'group' ? 'group' : t.kind === 'conditional' ? 'conditional' : 'org_unit')),
      ];
      if (reduced.exceptions.length === 0) status = reduced.workspace.setting.value;
      else if (reduced.workspace.setting.isDefault) status = 'partial';
      else status = 'mixed';
    }
  }

  // Decisions: the latest per app per org unit.
  const decisionEvents = of('CHANGE_APP_ACCESS').filter((e) => e.clientId);
  const appDecisions = [...latestBy(decisionEvents, (e) => `${e.clientId}\u0000${e.orgUnit ?? ''}`).values()]
    .map(toDecision)
    .sort((a, b) => a.client_id.localeCompare(b.client_id) || (a.org_unit ?? '').localeCompare(b.org_unit ?? ''));
  const currentByApp = latestBy(decisionEvents, (e) => e.clientId as string);

  // Requests: the latest per person per app, newest first.
  const requests = [...latestBy(of('request').filter((e) => e.clientId), (e) => `${e.clientId}\u0000${e.actorEmail ?? ''}`).values()]
    .sort((a, b) => time(b.occurredAt) - time(a.occurredAt))
    .map((e) => {
      const cur = currentByApp.get(e.clientId as string);
      const current = cur ? toDecision(cur) : null;
      let reqStatus: 'waiting' | 'decided' | 'asked_again';
      if (!current || current.access === 'not_configured') reqStatus = 'waiting';
      else if (time(current.at) >= time(e.occurredAt)) reqStatus = 'decided';
      else reqStatus = 'asked_again';
      return {
        client_id: e.clientId as string,
        app_name: e.appName,
        requester: e.actorEmail,
        requested_at: iso(e.occurredAt),
        age_days: Math.floor((now.getTime() - time(e.occurredAt)) / DAY_MS),
        scopes: e.scopes ?? [],
        scope_risk: e.scopeRisk,
        status: reqStatus,
        current,
      };
    });

  // Refused sign-ins: grouped by app, person and reason, most recent first.
  const groups = new Map<string, BlockedAttempt>();
  for (const e of of('deny')) {
    const k = `${e.clientId ?? ''}\u0000${e.actorEmail ?? ''}\u0000${e.newValue ?? ''}`;
    const g = groups.get(k);
    const at = iso(e.occurredAt);
    if (!g) groups.set(k, { client_id: e.clientId, app_name: e.appName, person_email: e.actorEmail, reason: e.newValue, count: 1, first_at: at, last_at: at });
    else {
      g.count++;
      if (at < g.first_at) g.first_at = at;
      if (at > g.last_at) g.last_at = at;
    }
  }
  const blockedAttempts = (opts.denyGroups ?? [...groups.values()]).slice().sort((a, b) => b.last_at.localeCompare(a.last_at));

  return {
    posture: {
      status, root_confirmed: rootConfirmed, checked_from: pull.covered_from, source,
      read_at: source === 'policy' ? iso(policy!.lastSuccessAt as string) : null,
      by_org_unit: byOrgUnit, policy_check: policyCheck,
    },
    requests,
    blocked_attempts: blockedAttempts,
    app_decisions: appDecisions,
    pull,
  };
}
