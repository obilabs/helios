/**
 * App access pull: copies Google's report events about third-party app access
 * into app_access_events, and records what it covered in app_access_pull_state.
 *
 * Read: access requests and refused sign-ins (token report), an admin's access
 * decision on an app and changes to the unconfigured-apps setting (admin
 * report). Existing scope only (admin.reports.audit.readonly).
 *
 * Window: the first pull reads 180 days (the Reports API limit). Every later
 * pull re-reads a fixed 7 days, because token events can reach the report
 * hours late; a cursor on the newest stored event would skip them for good.
 * Rows are unique on Google's event, so re-reading stores nothing twice.
 *
 * Runs beside the login pull on the scheduler tick, at most once an hour, and on
 * request (POST /security/app-access/sync). Never throws.
 */
import { db } from '../database/connection.js';
import { googleWorkspaceService } from './google-workspace.service.js';
import { featureFlagsService } from './feature-flags.service.js';
import { logger } from '../utils/logger.js';
import { KEPT_EVENTS, mapReportItem, type AppAccessSource, type AppAccessEventRow } from '../lib/app-access-events.js';
import type { BlockedAttempt, OrgUnitTree, PolicyReadState } from '../lib/app-access-register.js';
import { UNCONFIGURED_APPS_FILTER, type GooglePolicy } from '../lib/app-access-policy.js';

export const APP_REGISTER_FLAG = 'security.app_register';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const APP_ACCESS_FIRST_PULL_MS = 180 * DAY_MS;
export const APP_ACCESS_REREAD_MS = 7 * DAY_MS;
export const APP_ACCESS_MIN_INTERVAL_MS = HOUR_MS;
/** Re-read this much before the last successful read, so nothing that arrived late is skipped. */
export const APP_ACCESS_OVERLAP_MS = 2 * HOUR_MS;
const ORG_UNIT_CACHE_MS = HOUR_MS;

export interface AppAccessPullResult {
  success: boolean;
  fetched: number;
  stored: number;
  truncated: boolean;
  error?: string;
  window: { startTime: Date; endTime: Date };
  /** The Policy API read of the unconfigured-apps setting, run after the events. */
  policy?: { success: boolean; count: number; errorKind?: string; error?: string };
}

/**
 * `lastSuccessAt`: when a pull last succeeded, or null if none has. Later pulls
 * re-read at least 7 days, and further back when the last success is older
 * (downtime, failing pulls), never more than Google's 180 days.
 */
export function computeAppAccessWindow(lastSuccessAt: string | Date | null, now: Date): { startTime: Date; endTime: Date } {
  const earliest = now.getTime() - APP_ACCESS_FIRST_PULL_MS;
  const last = lastSuccessAt ? new Date(lastSuccessAt).getTime() : NaN;
  if (Number.isNaN(last)) return { startTime: new Date(earliest), endTime: now };
  const start = Math.max(earliest, Math.min(now.getTime() - APP_ACCESS_REREAD_MS, last - APP_ACCESS_OVERLAP_MS));
  return { startTime: new Date(start), endTime: now };
}

function isScopeNotAuthorized(message: string | undefined): boolean {
  return !!message && message.includes('unauthorized_client');
}

function isNotConnected(message: string | undefined): boolean {
  return message === 'No credentials found' || message === 'No admin email configured';
}

export class AppAccessActivitySyncService {
  private lastPullAt: Map<string, number> = new Map();
  private inFlight: Map<string, Promise<AppAccessPullResult>> = new Map();
  private scopeWarned: Set<string> = new Set();
  private policyWarned: Set<string> = new Set();
  private orgUnitCache: Map<string, { at: number; tree: OrgUnitTree }> = new Map();

  /** The scheduled pull runs only when the app register is switched on. Never throws. */
  async pullIfEnabledAndDue(organizationId: string, now: Date = new Date()): Promise<AppAccessPullResult | null> {
    const on = await featureFlagsService.isEnabled(APP_REGISTER_FLAG).catch((): boolean => false);
    if (!on) return null;
    return this.pullIfDue(organizationId, now);
  }

  async pull(organizationId: string, now: Date = new Date()): Promise<AppAccessPullResult> {
    const running = this.inFlight.get(organizationId);
    if (running) return running;
    // The setting is read after the events and independently of them: a missing
    // optional Policy API scope never stops the event pull, and the reverse.
    const p = this.runPull(organizationId, now)
      .then(async (result) => ({ ...result, policy: await this.readPolicy(organizationId, now) }))
      .finally(() => this.inFlight.delete(organizationId));
    this.inFlight.set(organizationId, p);
    return p;
  }

  async pullIfDue(organizationId: string, now: Date = new Date()): Promise<AppAccessPullResult | null> {
    const last = this.lastPullAt.get(organizationId);
    if (last !== undefined && now.getTime() - last < APP_ACCESS_MIN_INTERVAL_MS) return null;
    return this.pull(organizationId, now);
  }

  private async runPull(organizationId: string, now: Date): Promise<AppAccessPullResult> {
    this.lastPullAt.set(organizationId, now.getTime());
    let window = computeAppAccessWindow(null, now);
    try {
      const state = await db.query(
        'SELECT last_success_at, covered_from FROM app_access_pull_state WHERE organization_id = $1',
        [organizationId],
      );
      window = computeAppAccessWindow(state.rows[0]?.last_success_at ?? null, now);

      let fetched = 0;
      let stored = 0;
      let truncated = false;
      // Google returns newest first, so a pull cut short misses the oldest events:
      // coverage then starts at the oldest event actually read.
      let coveredFrom = window.startTime;
      for (const source of Object.keys(KEPT_EVENTS) as AppAccessSource[]) {
        for (const eventName of KEPT_EVENTS[source]) {
          const res = await googleWorkspaceService.fetchReportActivities(organizationId, source, eventName, window);
          if (!res.success) {
            await this.recordFailure(organizationId, now, res.error);
            return { success: false, fetched, stored, truncated, error: res.error, window };
          }
          if (res.truncated) {
            truncated = true;
            const times = res.items.map((i: any) => new Date(i?.id?.time).getTime()).filter((t: number) => !Number.isNaN(t));
            if (times.length > 0) coveredFrom = new Date(Math.max(coveredFrom.getTime(), Math.min(...times)));
          }
          for (const item of res.items) {
            for (const row of mapReportItem(source, item)) {
              if (row.eventName !== eventName) continue;
              fetched++;
              stored += await this.storeRow(organizationId, row);
            }
          }
        }
      }

      await db.query(
        `INSERT INTO app_access_pull_state
           (organization_id, last_attempt_at, last_success_at, last_error, covered_from, truncated, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (organization_id) DO UPDATE SET
           last_attempt_at = EXCLUDED.last_attempt_at,
           last_success_at = EXCLUDED.last_success_at,
           last_error = EXCLUDED.last_error,
           covered_from = LEAST(app_access_pull_state.covered_from, EXCLUDED.covered_from),
           truncated = EXCLUDED.truncated,
           updated_at = NOW()`,
        [organizationId, now, now, null, coveredFrom, truncated],
      );
      if (truncated) {
        logger.warn('App access pull stopped at the page limit; some events in the window were not read', { organizationId });
      }
      return { success: true, fetched, stored, truncated, window };
    } catch (error: any) {
      const message = String(error?.message || error);
      await this.recordFailure(organizationId, now, message).catch((): void => undefined);
      return { success: false, fetched: 0, stored: 0, truncated: false, error: message, window };
    }
  }

  private async storeRow(organizationId: string, row: AppAccessEventRow): Promise<number> {
    const res = await db.query(
      `INSERT INTO app_access_events
         (organization_id, source, event_name, occurred_at, actor_email, actor_profile_id, actor_caller_type,
          client_id, app_name, org_unit, old_value, new_value, scopes, scope_risk, google_event_key, raw)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (organization_id, google_event_key) DO NOTHING`,
      [organizationId, row.source, row.eventName, row.occurredAt, row.actorEmail, row.actorProfileId, row.actorCallerType,
        row.clientId, row.appName, row.orgUnit, row.oldValue, row.newValue, row.scopes,
        row.scopeRisk ? JSON.stringify(row.scopeRisk) : null, row.googleEventKey, JSON.stringify(row.raw)],
    );
    return res.rowCount ?? 0;
  }

  /** A failed pull leaves the last success time as it was. */
  private async recordFailure(organizationId: string, now: Date, reason: string | undefined): Promise<void> {
    await db.query(
      `INSERT INTO app_access_pull_state (organization_id, last_attempt_at, last_success_at, last_error, covered_from, truncated, updated_at)
       VALUES ($1, $2, NULL, $3, NULL, false, NOW())
       ON CONFLICT (organization_id) DO UPDATE SET
         last_attempt_at = EXCLUDED.last_attempt_at,
         last_error = EXCLUDED.last_error,
         updated_at = NOW()`,
      [organizationId, now, reason || 'unknown'],
    );
    if (isNotConnected(reason)) {
      logger.debug('App access pull skipped: Google Workspace is not connected', { organizationId });
      return;
    }
    if (isScopeNotAuthorized(reason)) {
      if (this.scopeWarned.has(organizationId)) return;
      this.scopeWarned.add(organizationId);
      logger.warn(
        'App access pull failed: the admin.reports.audit.readonly scope is not authorised for the service account. ' +
          'The app register cannot show requests or decisions until it is added in Google Admin Console > Security > ' +
          'API Controls > Domain-wide delegation. This is logged once per backend start.',
        { organizationId, reason },
      );
      return;
    }
    logger.warn('App access pull failed', { organizationId, reason: reason || 'unknown' });
  }

  /**
   * Events for the register. Settings and decisions are few and always loaded in
   * full (dropping an old one would change what the register says); requests are
   * the newest 5,000; refused sign-ins are grouped by the database (loadDenyGroups).
   */
  async loadEvents(organizationId: string): Promise<any[]> {
    const res = await db.query(
      `(SELECT id, source, event_name, occurred_at, actor_email, client_id, app_name, org_unit,
               old_value, new_value, scopes, scope_risk, google_event_key
          FROM app_access_events
         WHERE organization_id = $1
           AND event_name IN ('CHANGE_APP_ACCESS', 'CHANGE_UNCONFIGURED_APPS_ACCESS'))
       UNION ALL
       (SELECT id, source, event_name, occurred_at, actor_email, client_id, app_name, org_unit,
               old_value, new_value, scopes, scope_risk, google_event_key
          FROM app_access_events
         WHERE organization_id = $1 AND event_name = 'request'
         ORDER BY occurred_at DESC
         LIMIT 5000)
       ORDER BY occurred_at DESC, google_event_key DESC`,
      [organizationId],
    );
    return res.rows.map((r: any) => ({
      id: r.id, source: r.source, eventName: r.event_name, occurredAt: r.occurred_at, actorEmail: r.actor_email,
      clientId: r.client_id, appName: r.app_name, orgUnit: r.org_unit, oldValue: r.old_value, newValue: r.new_value,
      scopes: r.scopes, scopeRisk: r.scope_risk,
    }));
  }

  /** Refused sign-ins grouped by app, person and reason. */
  async loadDenyGroups(organizationId: string): Promise<BlockedAttempt[]> {
    const res = await db.query(
      `SELECT client_id, MAX(app_name) AS app_name, actor_email, new_value AS reason,
              COUNT(*)::int AS count, MIN(occurred_at) AS first_at, MAX(occurred_at) AS last_at
         FROM app_access_events
        WHERE organization_id = $1 AND event_name = 'deny'
        GROUP BY client_id, actor_email, new_value
        ORDER BY MAX(occurred_at) DESC
        LIMIT 500`,
      [organizationId],
    );
    return res.rows.map((r: any) => ({
      clientId: r.client_id, appName: r.app_name, user: r.actor_email, reason: r.reason, count: Number(r.count),
      firstAt: new Date(r.first_at).toISOString(), lastAt: new Date(r.last_at).toISOString(),
    }));
  }

  /**
   * The workspace's org units (top level and the rest), cached for an hour; null
   * when Google could not be asked (then the register does not claim the whole
   * workspace). A name in `mustInclude` that the cached tree lacks may be a unit
   * created since, so Google is asked again.
   */
  async loadOrgUnitTree(organizationId: string, now: number = Date.now(), mustInclude: string[] = []): Promise<OrgUnitTree | null> {
    const cached = this.orgUnitCache.get(organizationId);
    const known = (n: string, t: OrgUnitTree) => n === t.rootName || t.childNames.includes(n);
    if (cached && now - cached.at < ORG_UNIT_CACHE_MS && mustInclude.every((n) => known(n, cached.tree))) return cached.tree;
    try {
      const res = await googleWorkspaceService.getOrgUnitTree(organizationId);
      if (!res?.success) return null;
      const tree: OrgUnitTree = { rootName: res.rootName, childNames: res.childNames, rootId: res.rootId ?? null, namesById: res.namesById ?? {} };
      this.orgUnitCache.set(organizationId, { at: now, tree });
      return tree;
    } catch {
      return null;
    }
  }

  /**
   * Read the unconfigured-apps setting from the Policy API and keep the answer.
   * A failed read keeps the last good answer and records why. Never throws.
   */
  async readPolicy(organizationId: string, now: Date = new Date()): Promise<{ success: boolean; count: number; errorKind?: string; error?: string }> {
    try {
      const res = await googleWorkspaceService.listPolicies(organizationId, UNCONFIGURED_APPS_FILTER);
      if (res.success) {
        await db.query(
          `INSERT INTO app_access_policy_state
             (organization_id, last_attempt_at, last_success_at, last_error, last_error_kind, policies, truncated, updated_at)
           VALUES ($1, $2, $2, NULL, NULL, $3, $4, NOW())
           ON CONFLICT (organization_id) DO UPDATE SET
             last_attempt_at = EXCLUDED.last_attempt_at,
             last_success_at = EXCLUDED.last_success_at,
             last_error = NULL,
             last_error_kind = NULL,
             policies = EXCLUDED.policies,
             truncated = EXCLUDED.truncated,
             updated_at = NOW()`,
          [organizationId, now, JSON.stringify(res.policies), res.truncated],
        );
        this.policyWarned.delete(organizationId);
        return { success: true, count: res.policies.length };
      }
      await this.recordPolicyFailure(organizationId, now, res.errorKind || 'error', res.error);
      return { success: false, count: 0, errorKind: res.errorKind || 'error', error: res.error };
    } catch (error: any) {
      const message = String(error?.message || error);
      await this.recordPolicyFailure(organizationId, now, 'error', message).catch((): void => undefined);
      return { success: false, count: 0, errorKind: 'error', error: message };
    }
  }

  private async recordPolicyFailure(organizationId: string, now: Date, kind: string, reason: string | undefined): Promise<void> {
    await db.query(
      `INSERT INTO app_access_policy_state (organization_id, last_attempt_at, last_error, last_error_kind, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (organization_id) DO UPDATE SET
         last_attempt_at = EXCLUDED.last_attempt_at,
         last_error = EXCLUDED.last_error,
         last_error_kind = EXCLUDED.last_error_kind,
         updated_at = NOW()`,
      [organizationId, now, (reason || 'unknown').slice(0, 2000), kind],
    );
    if (kind === 'not_connected' || this.policyWarned.has(organizationId)) return;
    this.policyWarned.add(organizationId);
    if (kind === 'scope_missing') {
      logger.warn(
        'App register: cannot read the unconfigured-apps setting because the optional ' +
          'cloud-identity.policies.readonly scope is not authorised for the service account. The register falls back to ' +
          "Google's admin log. Add the scope in Google Admin Console > Security > API Controls > Domain-wide delegation. " +
          'Logged once per backend start.',
        { organizationId },
      );
    } else if (kind === 'api_disabled') {
      logger.warn(
        "App register: cannot read the unconfigured-apps setting because the Cloud Identity API is not enabled in the service account's Google Cloud project. Logged once per backend start.",
        { organizationId, reason },
      );
    } else {
      logger.warn('App register: reading the unconfigured-apps setting failed', { organizationId, reason: reason || 'unknown' });
    }
  }

  async loadPolicyState(organizationId: string): Promise<PolicyReadState> {
    const res = await db.query(
      `SELECT last_attempt_at, last_success_at, last_error, last_error_kind, policies, truncated
         FROM app_access_policy_state WHERE organization_id = $1`,
      [organizationId],
    );
    const r = res.rows[0];
    const iso = (v: any) => (v ? new Date(v).toISOString() : null);
    return {
      lastAttemptAt: iso(r?.last_attempt_at),
      lastSuccessAt: iso(r?.last_success_at),
      lastError: r?.last_error ?? null,
      lastErrorKind: r?.last_error_kind ?? null,
      policies: (r?.policies as GooglePolicy[] | null) ?? null,
      truncated: !!r?.truncated,
    };
  }

  async loadPullState(organizationId: string): Promise<{ lastSuccessAt: string | null; lastAttemptAt: string | null; lastError: string | null; coveredFrom: string | null; truncated: boolean }> {
    const res = await db.query(
      'SELECT last_attempt_at, last_success_at, last_error, covered_from, truncated FROM app_access_pull_state WHERE organization_id = $1',
      [organizationId],
    );
    const r = res.rows[0];
    const iso = (v: any) => (v ? new Date(v).toISOString() : null);
    return {
      lastSuccessAt: iso(r?.last_success_at),
      lastAttemptAt: iso(r?.last_attempt_at),
      lastError: r?.last_error ?? null,
      coveredFrom: iso(r?.covered_from),
      truncated: !!r?.truncated,
    };
  }
}

export const appAccessActivitySync = new AppAccessActivitySyncService();
