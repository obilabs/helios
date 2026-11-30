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

export interface RegisterSummary {
  posture: {
    status: 'not_checked' | 'not_confirmed' | UnconfiguredAppsValue | 'mixed';
    checkedFrom: string | null;
    byOrgUnit: Array<{ orgUnit: string | null; value: UnconfiguredAppsValue; rawValue: string | null; changedBy: string | null; changedAt: string }>;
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
  blockedAttempts: Array<{ clientId: string | null; appName: string | null; user: string | null; reason: string | null; count: number; firstAt: string; lastAt: string }>;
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

export function buildRegisterSummary(events: StoredEvent[], pull: PullState, now: Date = new Date()): RegisterSummary {
  const of = (name: string) => events.filter((e) => e.eventName === name);

  // Posture: the latest value per org unit.
  const settings = [...latestBy(of('CHANGE_UNCONFIGURED_APPS_ACCESS'), (e) => e.orgUnit ?? '').values()]
    .sort((a, b) => (a.orgUnit ?? '').localeCompare(b.orgUnit ?? ''))
    .map((e) => ({ orgUnit: e.orgUnit, value: mapUnconfiguredAppsValue(e.newValue), rawValue: e.newValue, changedBy: e.actorEmail, changedAt: iso(e.occurredAt) }));
  let status: RegisterSummary['posture']['status'];
  if (!pull.lastSuccessAt) status = 'not_checked';
  else if (settings.length === 0) status = 'not_confirmed';
  else if (new Set(settings.map((s) => s.value)).size > 1) status = 'mixed';
  else status = settings[0].value;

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
  const groups = new Map<string, RegisterSummary['blockedAttempts'][number]>();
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
  const blockedAttempts = [...groups.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));

  return {
    posture: { status, checkedFrom: pull.coveredFrom, byOrgUnit: settings },
    requests,
    blockedAttempts,
    appDecisions,
    pull,
  };
}
