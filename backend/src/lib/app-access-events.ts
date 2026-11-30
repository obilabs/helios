/**
 * Turns Google Reports API items about third-party app access into the rows
 * Helios keeps in `app_access_events`.
 *
 * Kept: from the `token` report, access requests (`request`) and refused
 * sign-ins (`deny`); from the `admin` report, an admin's access decision on an
 * app (`CHANGE_APP_ACCESS`) and changes to the workspace setting for apps nobody
 * has configured (`CHANGE_UNCONFIGURED_APPS_ACCESS`). Everything else in an item
 * is ignored. Shapes were taken from a real tenant (see the test fixture).
 */

export type AppAccessSource = 'token' | 'admin';

export const KEPT_EVENTS: Readonly<Record<AppAccessSource, readonly string[]>> = {
  token: ['request', 'deny'],
  admin: ['CHANGE_APP_ACCESS', 'CHANGE_UNCONFIGURED_APPS_ACCESS'],
};

export interface AppAccessEventRow {
  source: AppAccessSource;
  eventName: string;
  occurredAt: string;
  /** Null when Google gives none (some system or key callers). */
  actorEmail: string | null;
  actorProfileId: string | null;
  actorCallerType: string | null;
  clientId: string | null;
  appName: string | null;
  orgUnit: string | null;
  /** Admin events: the value before the change. */
  oldValue: string | null;
  /** Admin events: the value after the change. Refused sign-ins: Google's rejection type. */
  newValue: string | null;
  scopes: string[] | null;
  /** Access requests only: Google's risk for each permission requested. */
  scopeRisk: Record<string, string> | null;
  /** Stable per Google event; stored rows are unique on it. */
  googleEventKey: string;
  /** The whole report item, kept because Google drops reports after about six months. */
  raw: unknown;
}

type Param = { name?: string; value?: string; multiValue?: string[]; multiMessageValue?: Array<{ parameter?: Param[] }> };

function param(params: Param[] | undefined, name: string): Param | undefined {
  return (params || []).find((p) => p.name === name);
}

/** Stored columns hold up to 255 characters; a longer value is cut rather than failing every later pull. */
export const MAX_TEXT = 255;
const cut = (v: string | null): string | null => (v && v.length > MAX_TEXT ? v.slice(0, MAX_TEXT) : v);

function text(params: Param[] | undefined, name: string): string | null {
  const v = param(params, name)?.value;
  return typeof v === 'string' && v.length > 0 ? cut(v) : null;
}

/** The report item without the caller's IP address and network details, which Helios does not keep. */
function withoutNetwork(item: any): unknown {
  const { ipAddress: _ip, networkInfo: _net, etag: _etag, ...rest } = item || {};
  return rest;
}

function scopeRiskOf(params: Param[] | undefined): Record<string, string> | null {
  const data = param(params, 'scope_data')?.multiMessageValue || [];
  const out: Record<string, string> = {};
  for (const m of data) {
    const scope = text(m.parameter, 'scope_name');
    const risk = text(m.parameter, 'scope_risk');
    if (scope && risk) out[scope] = risk;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** One report item can hold several events; returns a row for each event Helios keeps. */
export function mapReportItem(source: AppAccessSource, item: any): AppAccessEventRow[] {
  const time: string | undefined = item?.id?.time;
  const qualifier = item?.id?.uniqueQualifier;
  if (!time || qualifier === undefined || qualifier === null) return [];
  const actorEmail: string | null = cut(item?.actor?.email || null);
  const actorProfileId: string | null = cut(item?.actor?.profileId || null);
  const actorCallerType: string | null = cut(item?.actor?.callerType || null);
  const raw = withoutNetwork(item);
  const kept = KEPT_EVENTS[source];
  const rows: AppAccessEventRow[] = [];

  (item.events || []).forEach((event: any) => {
    const name: string | undefined = event?.name;
    if (!name || !kept.includes(name)) return;
    const p: Param[] = event.parameters || [];
    const base = {
      source,
      eventName: name,
      occurredAt: time,
      actorEmail,
      actorProfileId,
      actorCallerType,
      // Not the event's position in the item: that can differ between filtered
      // and unfiltered reads of the same item.
      googleEventKey: `${source}:${time}:${qualifier}:${name}`,
      raw,
    };
    if (source === 'token') {
      const scopes = param(p, 'scope')?.multiValue;
      rows.push({
        ...base,
        clientId: text(p, 'client_id'),
        appName: text(p, 'app_name'),
        orgUnit: null,
        oldValue: null,
        newValue: name === 'deny' ? text(p, 'rejection_type') : null,
        scopes: Array.isArray(scopes) ? scopes : null,
        scopeRisk: name === 'request' ? scopeRiskOf(p) : null,
      });
    } else {
      rows.push({
        ...base,
        clientId: text(p, 'OAUTH2_APP_ID'),
        appName: text(p, 'OAUTH2_APP_NAME'),
        orgUnit: text(p, 'ORG_UNIT_NAME'),
        oldValue: text(p, 'OLD_VALUE'),
        newValue: text(p, 'NEW_VALUE'),
        scopes: null,
        scopeRisk: null,
      });
    }
  });
  return rows;
}

export type UnconfiguredAppsValue = 'allow' | 'sign_in_only' | 'block' | 'other';

/**
 * The workspace setting for unconfigured apps, from the value Google writes in
 * the admin report. Only values seen on a real tenant are mapped; anything else
 * is 'other' and is shown as Google wrote it, never guessed.
 */
export function mapUnconfiguredAppsValue(value: string | null | undefined): UnconfiguredAppsValue {
  if (value === 'Allow') return 'allow';
  // Seen on a real tenant 2026-11-30 for "Allow users to access third-party apps
  // that only request basic info needed for Sign in with Google".
  if (value === 'Allow Sign in with Google only') return 'sign_in_only';
  if (value === "Don't Allow") return 'block';
  return 'other';
}
