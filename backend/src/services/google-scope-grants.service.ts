/**
 * Asks Google which scopes Helios's service account was granted, one scope at a
 * time: a token exchange for that scope alone. Google issues a token for a
 * granted scope and answers `unauthorized_client` for one that is not in the
 * domain-wide delegation list. No data is read.
 *
 * Runs after Google Workspace is connected, once a day on the scheduler tick,
 * and on request (POST /api/v1/google-workspace/permissions/check). Never throws.
 */
import { JWT } from 'google-auth-library';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { decodeServiceAccountKey } from './gw-credentials.js';
import { PERMISSION_FEATURES, DELEGATION_SCOPES } from '../config/google-scopes.js';
import { buildPermissionStatus, classifyGrantError, type PermissionStatus, type ScopeGrant } from '../lib/google-permissions.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** One token exchange for one scope. Replaceable in tests. */
export type ScopeProbe = (creds: { client_email: string; private_key: string }, subject: string, scope: string) => Promise<void>;

const tokenExchange: ScopeProbe = async (creds, subject, scope) => {
  const jwt = new JWT({ email: creds.client_email, key: creds.private_key, scopes: [scope], subject });
  await jwt.authorize();
};

export class GoogleScopeGrantsService {
  private lastCheckAt: Map<string, number> = new Map();
  private inFlight: Map<string, Promise<PermissionStatus | null>> = new Map();

  constructor(private probe: ScopeProbe = tokenExchange) {}

  /** Check every scope Helios can use. Null when Google Workspace is not connected. */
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
        'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId],
      );
      const row = r.rows[0];
      if (!row?.service_account_key || !row?.admin_email) return null;
      const creds = decodeServiceAccountKey<{ client_email: string; private_key: string }>(row.service_account_key);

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
      const status = buildPermissionStatus(PERMISSION_FEATURES, grants);
      if (status.missing.length > 0) {
        logger.info('Google permission check: some features are not granted', {
          organizationId,
          features: status.features.filter((f) => f.status === 'missing').map((f) => f.id),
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
    return buildPermissionStatus(PERMISSION_FEATURES, grants);
  }
}

export const googleScopeGrants = new GoogleScopeGrantsService();
