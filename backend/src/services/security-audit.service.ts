/**
 * The audit log writer.
 *
 * Every audit row Helios writes goes into @obilabs/core's `audit_logs`, the
 * append-only, hash-chained log, through one database function,
 * `helios_audit_write()` (backend/database/init.sql). This service is the
 * TypeScript side of it; the database functions that audit their own changes
 * (group members, lib/group-members.ts) call the same function. A static test
 * (audit-writers.test.ts) refuses any other writer.
 *
 * Who acted is core's actor type:
 *   - 'account': a signed-in person (actorId = the account). A failed sign-in
 *     for an address with no account keeps the address, actor_id NULL.
 *   - 'api_key': a service key (actorId = the key).
 *   - 'provider': an outside firm through a vendor or MTP pairing key
 *     (actorId = the key, actorEmail = the person the firm reported).
 *   - 'system': Helios itself (sync, scheduled work, operator scripts).
 * Names are read at read time (core's audit_log_actor_name()), so an erased
 * person reads "Deleted user".
 *
 * Fields core's row has no column for (request id, user agent, session,
 * ticket, error, risk score) are kept in changes_after._audit. A flag for
 * review is a row in helios_audit_reviews, never a change to the entry.
 *
 * Usage:
 *   await securityAudit.log({
 *     action: 'auth.sign_in.success',
 *     actorId: accountId,
 *     actorEmail: email,
 *     organizationId: orgId,
 *     outcome: 'success'
 *   });
 */

import { db } from '../database/connection.js';
import type { ActorType } from '../lib/audit-actor.js';
import { recordAuditWriteFailure } from '../lib/audit-write-failures.js';

// Action categories for filtering
export type ActionCategory = 'auth' | 'admin' | 'data' | 'security' | 'api' | 'sync';

// Who acted: core's audit actor types (lib/audit-actor.ts).
export type { ActorType };

// Outcome types
export type Outcome = 'success' | 'failure' | 'partial' | 'blocked';

// Standard actions (for type safety and consistency)
export const AuditActions = {
  // Authentication
  AUTH_SIGN_IN_SUCCESS: 'auth.sign_in.success',
  AUTH_SIGN_IN_FAILURE: 'auth.sign_in.failure',
  AUTH_SIGN_OUT: 'auth.sign_out',
  AUTH_PASSWORD_CHANGE: 'auth.password.change',
  AUTH_PASSWORD_RESET: 'auth.password.reset',
  AUTH_SESSION_CREATE: 'auth.session.create',
  AUTH_SESSION_REVOKE: 'auth.session.revoke',
  AUTH_TWO_FACTOR_SETUP: 'auth.two_factor.setup',
  AUTH_TWO_FACTOR_VERIFY: 'auth.two_factor.verify',
  AUTH_TWO_FACTOR_CHALLENGE: 'auth.two_factor.challenge',
  AUTH_TWO_FACTOR_ENABLE: 'auth.two_factor.enable',
  AUTH_TWO_FACTOR_DISABLE: 'auth.two_factor.disable',
  AUTH_PASSKEY_ADD: 'auth.passkey.add',
  AUTH_PASSKEY_REMOVE: 'auth.passkey.remove',
  AUTH_PASSKEY_SIGN_IN: 'auth.passkey.sign_in',
  AUTH_TOKEN_REFRESH: 'auth.token.refresh',

  // People and accounts
  PERSON_CREATE: 'person.create',
  PERSON_UPDATE: 'person.update',
  PERSON_DELETE: 'person.delete',
  ACCOUNT_SUSPEND: 'account.suspend',
  ACCOUNT_UNSUSPEND: 'account.unsuspend',
  ACCOUNT_ROLE_CHANGE: 'account.role.change',
  ACCOUNT_PASSWORD_SET: 'account.password.set',

  // Groups
  GROUP_CREATE: 'group.create',
  GROUP_UPDATE: 'group.update',
  GROUP_DELETE: 'group.delete',
  GROUP_MEMBER_ADD: 'group_member.add',
  GROUP_MEMBER_REMOVE: 'group_member.remove',
  GROUP_RULE_CREATE: 'group_rule.create',
  GROUP_RULE_UPDATE: 'group_rule.update',
  GROUP_RULE_DELETE: 'group_rule.delete',
  GROUP_MEMBERSHIP_TYPE: 'group.membership_type',

  // Mail delegation: one person's access to another person's mailbox
  MAIL_DELEGATE_ADD: 'mail_delegate.add',
  MAIL_DELEGATE_REMOVE: 'mail_delegate.remove',

  // API Keys
  API_KEY_CREATE: 'api_key.create',
  API_KEY_REVOKE: 'api_key.revoke',
  API_KEY_USE: 'api_key.use',

  // Service Accounts
  SERVICE_ACCOUNT_ACCESS: 'service_account.access',
  SERVICE_ACCOUNT_KEY_DECRYPT: 'service_account.key.decrypt',
  SERVICE_ACCOUNT_CONFIGURE: 'service_account.configure',

  // Data Operations
  DATA_EXPORT: 'data.export',
  DATA_IMPORT: 'data.import',
  DATA_BULK_OPERATION: 'data.bulk_operation',

  // Sync Operations
  SYNC_GOOGLE_START: 'sync.google.start',
  SYNC_GOOGLE_COMPLETE: 'sync.google.complete',
  SYNC_GOOGLE_ERROR: 'sync.google.error',
  SYNC_MICROSOFT_START: 'sync.microsoft.start',
  SYNC_MICROSOFT_COMPLETE: 'sync.microsoft.complete',

  // Security Events
  SECURITY_RATE_LIMIT: 'security.rate_limit',
  SECURITY_IP_BLOCK: 'security.ip_block',
  SECURITY_SUSPICIOUS: 'security.suspicious_activity',
  SECURITY_ANOMALY: 'security.anomaly.detect',
  SECURITY_TOKEN_REVOKE: 'security.token.revoke',
  SECURITY_BULK_REVOKE: 'security.bulk.revoke',
  // Written before a revoke at Google and required: no revoke without a record
  // (D-072 tier 1). The matching action above records the outcome afterwards.
  SECURITY_TOKEN_REVOKE_REQUESTED: 'security.token.revoke.requested',
  SECURITY_BULK_REVOKE_REQUESTED: 'security.bulk.revoke.requested',
  // Removing a Drive share (External Sharing). Same pair: the request is
  // recorded first and required, the outcome after.
  SECURITY_SHARE_REVOKE_REQUESTED: 'security.share.revoke.requested',
  SECURITY_SHARE_REVOKE: 'security.share.revoke',

  // Settings
  SETTINGS_UPDATE: 'settings.update',
  MODULE_ENABLE: 'module.enable',
  MODULE_DISABLE: 'module.disable',
} as const;

export type AuditAction = typeof AuditActions[keyof typeof AuditActions] | string;

export interface AuditLogEntry {
  // Actor
  actorId?: string;
  actorType?: ActorType;
  actorEmail?: string;
  actorIp?: string;
  actorUserAgent?: string;

  // Action
  action: AuditAction;
  actionCategory?: ActionCategory;

  // Target. targetIdentifier is stored as target_name: name what was
  // changed in words a person searches for (an address, a group's name).
  targetType?: string;
  targetId?: string;
  targetIdentifier?: string;

  // Context
  sessionId?: string;
  organizationId: string;
  requestId?: string;
  ticketReference?: string;

  // Outcome
  outcome: Outcome;
  errorCode?: string;
  errorMessage?: string;

  // Changes
  changesBefore?: Record<string, any>;
  changesAfter?: Record<string, any>;

  // Security
  riskScore?: number;
  /** Opens a review (helios_audit_reviews). The entry itself never changes. */
  flagged?: boolean;
  /** Anything else for changes_after._audit (a reported name, a reason). */
  context?: Record<string, unknown>;
}

/** A client to write on: the pool, or a transaction's client. */
export interface AuditClient {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
}

/** The one statement that writes an audit row (see the header). */
export const AUDIT_WRITE_SQL =
  `SELECT helios_audit_write($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14::jsonb, $15) AS id`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOrNull = (v: string | null | undefined): string | null => (v && UUID_RE.test(v) ? v : null);

/** The parameters of AUDIT_WRITE_SQL for an entry. */
export function auditWriteParams(entry: AuditLogEntry, actionCategory: string): unknown[] {
  const context: Record<string, unknown> = {
    request_id: entry.requestId,
    user_agent: entry.actorUserAgent,
    session_id: entry.sessionId,
    ticket_reference: entry.ticketReference,
    error_code: entry.errorCode,
    error: entry.errorMessage,
    risk_score: entry.riskScore,
    ...(entry.context ?? {}),
  };
  for (const key of Object.keys(context)) {
    if (context[key] === undefined || context[key] === null || context[key] === '') delete context[key];
  }
  return [
    uuidOrNull(entry.organizationId),
    entry.actorType || 'account',
    uuidOrNull(entry.actorId),
    entry.actorEmail || null,
    entry.actorIp || null,
    entry.action,
    actionCategory,
    entry.targetType || null,
    entry.targetId ?? null,
    entry.targetIdentifier || null,
    entry.changesBefore ? JSON.stringify(entry.changesBefore) : null,
    entry.changesAfter ? JSON.stringify(entry.changesAfter) : null,
    entry.outcome,
    JSON.stringify(context),
    entry.flagged === true,
  ];
}

class SecurityAuditService {
  /**
   * Log a security event
   */
  async log(entry: AuditLogEntry, source = 'security-audit.service'): Promise<string | null> {
    try {
      return await this.insert(entry);
    } catch (error: any) {
      // Best-effort: the caller carries on. The failure is logged with the
      // action and the actor, and counted for /health.
      recordAuditWriteFailure({
        action: entry.action,
        actor: entry.actorEmail || entry.actorId || entry.actorType || 'account',
        source,
        error,
      });
      return null;
    }
  }

  /**
   * Log an event that must be recorded before the act it describes may happen
   * (D-072 tier 1). Throws when the row cannot be written, so the caller can
   * refuse the act. The failure is still logged and counted.
   */
  async logRequired(entry: AuditLogEntry): Promise<string> {
    try {
      const id = await this.insert(entry);
      if (!id) throw new Error('audit insert returned no id');
      return id;
    } catch (error: any) {
      recordAuditWriteFailure({
        action: entry.action,
        actor: entry.actorEmail || entry.actorId || entry.actorType || 'account',
        source: 'security-audit.service (required)',
        error,
      });
      throw error;
    }
  }

  /**
   * Write on a caller's client, inside its transaction: the row and the
   * change commit together or not at all. Throws when the row is not written.
   */
  async logOn(client: AuditClient, entry: AuditLogEntry): Promise<string> {
    const id = await this.insert(entry, client);
    if (!id) throw new Error('audit insert returned no id');
    return id;
  }

  private async insert(entry: AuditLogEntry, client: AuditClient = db): Promise<string | null> {
    const actionCategory = entry.actionCategory || this.deriveCategory(entry.action);
    // The chain columns (chain_seq, previous_hash, record_hash, created_at)
    // are set by core's BEFORE INSERT trigger, under its advisory lock.
    const result = await client.query(AUDIT_WRITE_SQL, auditWriteParams(entry, actionCategory));
    return result.rows[0]?.id || null;
  }

  /**
   * Log authentication event
   */
  async logAuth(params: {
    action: AuditAction;
    outcome: Outcome;
    userId?: string;
    email?: string;
    organizationId: string;
    ip?: string;
    userAgent?: string;
    sessionId?: string;
    requestId?: string;
    errorMessage?: string;
  }): Promise<string | null> {
    return this.log({
      action: params.action,
      actionCategory: 'auth',
      actorId: params.userId,
      actorEmail: params.email,
      // An unknown address is kept as the address tried (actor_id NULL).
      actorType: 'account',
      actorIp: params.ip,
      actorUserAgent: params.userAgent,
      sessionId: params.sessionId,
      organizationId: params.organizationId,
      requestId: params.requestId,
      outcome: params.outcome,
      errorMessage: params.errorMessage,
    });
  }

  /**
   * Log user management event
   */
  async logUserChange(params: {
    action: AuditAction;
    actorId: string;
    actorEmail: string;
    targetUserId: string;
    targetEmail: string;
    organizationId: string;
    changesBefore?: Record<string, any>;
    changesAfter?: Record<string, any>;
    requestId?: string;
  }): Promise<string | null> {
    return this.log({
      action: params.action,
      actionCategory: 'admin',
      actorId: params.actorId,
      actorEmail: params.actorEmail,
      actorType: 'account',
      targetType: 'person',
      targetId: params.targetUserId,
      targetIdentifier: params.targetEmail,
      organizationId: params.organizationId,
      requestId: params.requestId,
      outcome: 'success',
      changesBefore: params.changesBefore,
      changesAfter: params.changesAfter,
    });
  }

  /**
   * Log service account access (CRITICAL - track all decryption events)
   */
  async logServiceAccountAccess(params: {
    actorId: string;
    actorEmail: string;
    organizationId: string;
    purpose: string;
    serviceType: 'google' | 'microsoft';
    requestId?: string;
  }): Promise<string | null> {
    return this.log({
      action: AuditActions.SERVICE_ACCOUNT_KEY_DECRYPT,
      actionCategory: 'security',
      actorId: params.actorId,
      actorEmail: params.actorEmail,
      actorType: 'account',
      targetType: 'service_account',
      targetIdentifier: `${params.serviceType}_workspace`,
      organizationId: params.organizationId,
      requestId: params.requestId,
      outcome: 'success',
      changesAfter: { purpose: params.purpose },
      // Service account access is always notable
      riskScore: 30,
    });
  }

  /**
   * Log sync operations
   */
  async logSync(params: {
    action: AuditAction;
    organizationId: string;
    outcome: Outcome;
    details?: Record<string, any>;
    errorMessage?: string;
  }): Promise<string | null> {
    return this.log({
      action: params.action,
      actionCategory: 'sync',
      actorType: 'system',
      organizationId: params.organizationId,
      outcome: params.outcome,
      errorMessage: params.errorMessage,
      changesAfter: params.details,
    });
  }

  /**
   * Flag an entry for review, mark it reviewed, or undo either. Adds a row to
   * the entry's review history (helios_audit_reviews, append-only), never
   * changes the entry, and writes an `audit_review.update` row in the same
   * transaction: when that row cannot be written, nothing changes. Returns
   * 'not_found' when there is no such entry in the organization and 'own'
   * when the entry is about the reviewer (as actor or target): nobody reviews
   * their own entries.
   */
  async review(params: {
    organizationId: string;
    auditLogId: string;
    reviewerId: string;
    flagged?: boolean;
    reviewed?: boolean;
    note?: string | null;
    audit: Omit<AuditLogEntry, 'action' | 'outcome' | 'organizationId'>;
  }): Promise<'done' | 'not_found' | 'own'> {
    try {
      return await db.inTransaction(async () => {
        const result = await db.query(
          'SELECT state_before, state_after FROM helios_audit_review($1, $2, $3, $4::boolean, $5::boolean, $6::text)',
          [params.auditLogId, params.organizationId, params.reviewerId, params.flagged ?? null,
           params.reviewed ?? null, params.note ?? null],
        );
        if (result.rows.length === 0) return 'not_found' as const;
        await this.logRequired({
          ...params.audit,
          organizationId: params.organizationId,
          action: 'audit_review.update',
          actionCategory: 'security',
          targetType: 'audit_logs',
          targetId: params.auditLogId,
          changesBefore: result.rows[0].state_before,
          changesAfter: result.rows[0].state_after,
          outcome: 'success',
        });
        return 'done' as const;
      });
    } catch (error: any) {
      if (error?.code === '42501') return 'own';
      throw error;
    }
  }

  /**
   * Derive action category from action name
   */
  private deriveCategory(action: string): ActionCategory {
    if (action.startsWith('auth.')) return 'auth';
    if (['person.', 'account.', 'group.', 'group_member.', 'mail_delegate.', 'settings.', 'module.'].some((p) => action.startsWith(p))) return 'admin';
    if (action.startsWith('data.')) return 'data';
    if (action.startsWith('security.')) return 'security';
    if (action.startsWith('api_key.') || action.startsWith('service_account.')) return 'api';
    if (action.startsWith('sync.')) return 'sync';
    return 'admin'; // Default
  }
}

// Singleton instance
export const securityAudit = new SecurityAuditService();
