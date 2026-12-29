/**
 * Asks Google which scopes Helios's service account was granted, and whether
 * the Google API behind each feature is turned on in its Cloud project.
 *
 * Scopes: one token exchange per scope, for that scope alone. Google issues a
 * token for a granted scope and answers `unauthorized_client` for one that is
 * not in the domain-wide delegation list. No data is read.
 *
 * APIs: a granted scope does nothing while its API is off in the Cloud project
 * (the call fails with SERVICE_DISABLED), and the token exchange cannot tell.
 * So Helios makes one small read per API (at most one record, discarded, never
 * stored) and only looks at whether Google says the API is turned off.
 *
 * Runs after Google Workspace is connected, once a day on the scheduler tick,
 * and on request (POST /api/v1/google-workspace/permissions/check). Never throws.
 */
import { JWT } from 'google-auth-library';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { decodeServiceAccountKey } from './gw-credentials.js';
import { PERMISSION_FEATURES, DELEGATION_SCOPES, GOOGLE_API_LIST } from '../config/google-scopes.js';
import {
  buildPermissionStatus, classifyGrantError, classifyApiError,
  type ApiState, type PermissionStatus, type ScopeGrant,
} from '../lib/google-permissions.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const A = 'https://www.googleapis.com/auth/';

type Creds = { client_email: string; private_key: string; project_id?: string };

/** One token exchange for one scope. Replaceable in tests. */
export type ScopeProbe = (creds: Creds, subject: string, scope: string) => Promise<void>;

/** One small GET to an API with a token for one scope. Replaceable in tests. */
export type ApiProbe = (creds: Creds, subject: string, scope: string, url: string) => Promise<void>;

/**
 * The request that shows each API is on: the cheapest read that API has, and a
 * scope of a feature that uses it. Any answer except "turned off" means on.
 */
export const API_PROBES: Record<string, { scope: string; url: (ctx: { domain: string; adminEmail: string }) => string }> = {
  'admin.googleapis.com': {
    scope: `${A}admin.directory.user`,
    url: () => 'https://admin.googleapis.com/admin/directory/v1/users?customer=my_customer&maxResults=1&fields=kind',
  },
  'cloudidentity.googleapis.com': {
    scope: `${A}cloud-identity.policies.readonly`,
    url: () => 'https://cloudidentity.googleapis.com/v1/policies?pageSize=1',
  },
  'licensing.googleapis.com': {
    scope: `${A}apps.licensing`,
    url: ({ domain }) => `https://licensing.googleapis.com/apps/licensing/v1/product/Google-Apps/users?customerId=${encodeURIComponent(domain)}&maxResults=1&fields=kind`,
  },
  'gmail.googleapis.com': {
    scope: `${A}gmail.settings.basic`,
    url: () => 'https://gmail.googleapis.com/gmail/v1/users/me/settings/language',
  },
  'drive.googleapis.com': {
    scope: `${A}drive.readonly`,
    url: () => 'https://www.googleapis.com/drive/v3/about?fields=kind',
  },
  'calendar-json.googleapis.com': {
    scope: `${A}calendar`,
    url: () => 'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1&fields=kind',
  },
  'groupssettings.googleapis.com': {
    // The admin's own address is not a group: Google answers "not found" when
    // the API is on, and SERVICE_DISABLED when it is off. Nothing is read.
    scope: `${A}apps.groups.settings`,
    url: ({ adminEmail }) => `https://www.googleapis.com/groups/v1/groups/${encodeURIComponent(adminEmail)}?alt=json`,
  },
  'vault.googleapis.com': {
    scope: `${A}ediscovery`,
    url: () => 'https://vault.googleapis.com/v1/matters?pageSize=1&fields=nextPageToken',
  },
};

const tokenExchange: ScopeProbe = async (creds, subject, scope) => {
  const jwt = new JWT({ email: creds.client_email, key: creds.private_key, scopes: [scope], subject });
  await jwt.authorize();
};

const apiRequest: ApiProbe = async (creds, subject, scope, url) => {
  const jwt = new JWT({ email: creds.client_email, key: creds.private_key, scopes: [scope], subject });
  await jwt.request({ url, method: 'GET', timeout: 15000 });
};

export class GoogleScopeGrantsService {
  private lastCheckAt: Map<string, number> = new Map();
  private inFlight: Map<string, Promise<PermissionStatus | null>> = new Map();

  constructor(private probe: ScopeProbe = tokenExchange, private apiProbe: ApiProbe = apiRequest) {}

  /** Check every scope and API Helios can use. Null when Google Workspace is not connected. */
  async check(organizationId: string, now: Date = new Date()): Promise<PermissionStatus | null> {
    const running = this.inFlight.get(organizationId);
    if (running) return running;
    const p = this.runCheck(organizationId, now).finally(() => this.inFlight.delete(organizationId));
    this.inFlight.set(organizationId, p);
    return p;
  }

  /** The scheduler's daily check. Never throws. */
  async checkIfDue(organizationId: string, now: Date = new Date()): Promise<PermissionStatus | null> {
    const last = this.lastCheckAt.get(organizationId);
    if (last !== undefined && now.getTime() - last < DAY_MS) return null;
    return this.check(organizationId, now);
  }

  private async runCheck(organizationId: string, now: Date): Promise<PermissionStatus | null> {
    this.lastCheckAt.set(organizationId, now.getTime());
    try {
      const r = await db.query(
        'SELECT service_account_key, admin_email, domain FROM gw_credentials WHERE organization_id = $1',
        [organizationId],
      );
      const row = r.rows[0];
      if (!row?.service_account_key || !row?.admin_email) return null;
      const creds = decodeServiceAccountKey<Creds>(row.service_account_key);

      const grants: ScopeGrant[] = [];
      for (const scope of DELEGATION_SCOPES) {
        let granted: boolean | null = true;
        let error: string | null = null;
        try {
          await this.probe(creds, row.admin_email, scope);
        } catch (e) {
          ({ granted, error } = classifyGrantError(e));
        }
        grants.push({ scope, granted, error, checkedAt: now.toISOString() });
        await db.query(
          `INSERT INTO google_scope_grants (organization_id, scope, granted, error, checked_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (organization_id, scope) DO UPDATE SET
             granted = EXCLUDED.granted, error = EXCLUDED.error, checked_at = EXCLUDED.checked_at`,
          [organizationId, scope, granted, error, now],
        );
      }

      const grantedScopes = new Set(grants.filter((g) => g.granted === true).map((g) => g.scope));
      const apiStates: ApiState[] = [];
      for (const api of GOOGLE_API_LIST) {
        const spec = API_PROBES[api.id];
        let enabled: boolean | null = true;
        let error: string | null = null;
        if (!spec) {
          enabled = null;
          error = 'Helios has no check for this API';
        } else if (!grantedScopes.has(spec.scope)) {
          // Without the permission Google never reaches the API, so it cannot be checked.
          enabled = null;
          error = `Not checked: the permission ${spec.scope.replace(A, '')} is not granted`;
        } else {
          try {
            await this.apiProbe(creds, row.admin_email, spec.scope, spec.url({ domain: row.domain ?? '', adminEmail: row.admin_email }));
          } catch (e) {
            ({ enabled, error } = classifyApiError(e));
          }
        }
        apiStates.push({ api: api.id, enabled, error, checkedAt: now.toISOString() });
        await db.query(
          `INSERT INTO google_api_status (organization_id, api, enabled, error, checked_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (organization_id, api) DO UPDATE SET
             enabled = EXCLUDED.enabled, error = EXCLUDED.error, checked_at = EXCLUDED.checked_at`,
          [organizationId, api.id, enabled, error, now],
        );
      }

      const status = buildPermissionStatus(PERMISSION_FEATURES, grants, apiStates, creds.project_id ?? null);
      if (status.missing.length > 0 || status.apis_off.length > 0) {
        logger.info('Google permission check: some features are off', {
          organizationId,
          missingPermissions: status.features.filter((f) => f.status === 'missing').map((f) => f.id),
          apisOff: status.apis_off.map((a) => a.id),
        });
      }
      return status;
    } catch (error: any) {
      logger.warn('Google permission check failed', { organizationId, reason: error?.message });
      return null;
    }
  }

  /** The stored answers, as features. */
  async load(organizationId: string): Promise<PermissionStatus> {
    const r = await db.query(
      'SELECT scope, granted, error, checked_at FROM google_scope_grants WHERE organization_id = $1',
      [organizationId],
    );
    const grants: ScopeGrant[] = r.rows.map((row: any) => ({
      scope: row.scope,
      granted: row.granted === null || row.granted === undefined ? null : !!row.granted,
      error: row.error ?? null,
      checkedAt: new Date(row.checked_at).toISOString(),
    }));
    const a = await db.query(
      'SELECT api, enabled, error, checked_at FROM google_api_status WHERE organization_id = $1',
      [organizationId],
    );
    const apiStates: ApiState[] = (a.rows ?? []).map((row: any) => ({
      api: row.api,
      enabled: row.enabled === null || row.enabled === undefined ? null : !!row.enabled,
      error: row.error ?? null,
      checkedAt: new Date(row.checked_at).toISOString(),
    }));
    return buildPermissionStatus(PERMISSION_FEATURES, grants, apiStates, await this.projectId(organizationId));
  }

  /** The Cloud project from the stored key; null when there is none or it cannot be read. */
  private async projectId(organizationId: string): Promise<string | null> {
    try {
      const r = await db.query('SELECT service_account_key FROM gw_credentials WHERE organization_id = $1', [organizationId]);
      const key = r.rows[0]?.service_account_key;
      if (!key) return null;
      return decodeServiceAccountKey<Creds>(key).project_id ?? null;
    } catch {
      return null;
    }
  }
}

export const googleScopeGrants = new GoogleScopeGrantsService();
