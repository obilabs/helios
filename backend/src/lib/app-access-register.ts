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
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  /** The earliest time the stored log covers. */
  coveredFrom: string | null;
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
  clientId: string;
  appName: string | null;
  orgUnit: string | null;
  access: AppAccess;
  rawValue: string | null;
  by: string | null;
  at: string;
}

export type BlockedAttempt = { clientId: string | null; appName: string | null; user: string | null; reason: string | null; count: number; firstAt: string; lastAt: string };

export interface OrgUnitTree {
  /** The top-level org unit's name, as Google returns it; null if it could not be read. */
  rootName: string | null;
  /** Names of every other org unit that exists now. */
  childNames: string[];
}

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
}

export interface RegisterSummary {
  posture: {
    /** 'partial': only sub-units were changed; the top level follows Google's default as far as the log shows. */
    status: 'not_checked' | 'not_confirmed' | UnconfiguredAppsValue | 'mixed' | 'partial';
    /** True only when a change at the top level is in the log and Helios could tell it was the top level. */
    rootConfirmed: boolean;
    checkedFrom: string | null;
    byOrgUnit: Array<{ orgUnit: string | null; scope: 'workspace' | 'org_unit' | 'unknown'; value: UnconfiguredAppsValue; rawValue: string | null; changedBy: string | null; changedAt: string }>;
  };
  requests: Array<{
    clientId: string;
    appName: string | null;
    requester: string | null;
    requestedAt: string;
    ageDays: number;
    scopes: string[];
    scopeRisk: Record<string, string> | null;
    status: 'waiting' | 'decided' | 'asked_again';
    /** The app's most recent decision in Google, in any org unit. */
    current: AppDecision | null;
  }>;
  blockedAttempts: BlockedAttempt[];
  appDecisions: AppDecision[];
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
  return { clientId: e.clientId as string, appName: e.appName, orgUnit: e.orgUnit, access: mapAppAccessValue(e.newValue),
    rawValue: e.newValue, by: e.actorEmail, at: iso(e.occurredAt) };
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
    .map((e) => ({ orgUnit: e.orgUnit, scope: scopeOf(e.orgUnit), value: mapUnconfiguredAppsValue(e.newValue), rawValue: e.newValue, changedBy: e.actorEmail, changedAt: iso(e.occurredAt) }));
  // With the top level known, units that no longer exist do not decide the verdict.
  const relevant = rootKnown ? settings.filter((s) => s.scope !== 'unknown') : settings;
  const rootSetting = relevant.find((s) => s.scope === 'workspace');
  let status: RegisterSummary['posture']['status'];
  if (!pull.lastSuccessAt) status = 'not_checked';
  else if (relevant.length === 0) status = 'not_confirmed';
  else if (new Set(relevant.map((s) => s.value)).size > 1) status = 'mixed';
  else if (rootKnown && !rootSetting) status = 'partial';
  else status = relevant[0].value;
  const rootConfirmed = !!pull.lastSuccessAt && !!rootSetting;

  // Decisions: the latest per app per org unit.
  const decisionEvents = of('CHANGE_APP_ACCESS').filter((e) => e.clientId);
  const appDecisions = [...latestBy(decisionEvents, (e) => `${e.clientId}\u0000${e.orgUnit ?? ''}`).values()]
    .map(toDecision)
    .sort((a, b) => a.clientId.localeCompare(b.clientId) || (a.orgUnit ?? '').localeCompare(b.orgUnit ?? ''));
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
        clientId: e.clientId as string,
        appName: e.appName,
        requester: e.actorEmail,
        requestedAt: iso(e.occurredAt),
        ageDays: Math.floor((now.getTime() - time(e.occurredAt)) / DAY_MS),
        scopes: e.scopes ?? [],
        scopeRisk: e.scopeRisk,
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
    if (!g) groups.set(k, { clientId: e.clientId, appName: e.appName, user: e.actorEmail, reason: e.newValue, count: 1, firstAt: at, lastAt: at });
    else {
      g.count++;
      if (at < g.firstAt) g.firstAt = at;
      if (at > g.lastAt) g.lastAt = at;
    }
  }
  const blockedAttempts = (opts.denyGroups ?? [...groups.values()]).slice().sort((a, b) => b.lastAt.localeCompare(a.lastAt));

  return {
    posture: { status, rootConfirmed, checkedFrom: pull.coveredFrom, byOrgUnit: settings },
    requests,
    blockedAttempts,
    appDecisions,
    pull,
  };
}
