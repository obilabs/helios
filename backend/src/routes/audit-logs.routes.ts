import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import type { AuditLog } from '@obilabs/core';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { verifyAuditChain } from '../lib/audit-chain.js';
import { redactSecretsInText } from '../lib/audit-redaction.js';
import { auditLogFilterSql, auditLogFilterError } from '../lib/audit-log-filters.js';
import { securityAudit } from '../services/security-audit.service.js';
import { auditRequestId } from '../lib/audited-change.js';
import { auditActorOf } from '../lib/audit-actor.js';
import { badRequest, created, forbidden, listReply, noContent, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { refuseRetiredNames } from '../lib/retired-names.js';

/** The most rows one export holds; narrow the filters for more (the answer says so in X-Export-Truncated). */
const EXPORT_LIMIT = 50_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Core's audit log item, read from helios_audit_entries (SQL). */
const AUDIT_ENTRY_COLUMNS = `al.id, al.actor_type, al.actor_id, al.actor_name, al.actor_email, al.actor_ip,
  al.provider_name, al.action, al.action_category, al.target_type, al.target_id, al.target_name,
  al.changes_before, al.changes_after, al.changed_fields, al.outcome, al.created_at, al.chain_seq,
  al.previous_hash, al.record_hash`;

/** A row in core's audit log item shape (@obilabs/core auditLog). */
function auditEntry(row: any): AuditLog {
  return {
    id: row.id,
    actor_type: row.actor_type,
    actor_id: row.actor_id ?? null,
    actor_name: row.actor_name,
    actor_email: row.actor_email ?? null,
    actor_ip: row.actor_ip ?? null,
    provider_name: row.provider_name ?? null,
    action: row.action,
    action_category: row.action_category ?? null,
    target_type: row.target_type ?? null,
    target_id: row.target_id ?? null,
    target_name: row.target_name ?? null,
    changes_before: row.changes_before ?? null,
    changes_after: row.changes_after ?? null,
    changed_fields: row.changed_fields ?? null,
    outcome: row.outcome,
    created_at: new Date(row.created_at).toISOString(),
    chain_seq: Number(row.chain_seq),
    previous_hash: row.previous_hash ?? null,
    record_hash: row.record_hash,
  };
}

/** One CSV cell, quoted, with a leading formula character neutralised. */
function csvCell(value: string): string {
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${text.replace(/"/g, '""')}"`;
}

const router = Router();

/** Field names this API had before they were snake_case: refused, naming the new one. */
const refuseOldFilters = refuseRetiredNames({
  actorId: 'actor_id', startDate: 'start_date', endDate: 'end_date', actorType: 'actor_type',
  providerName: 'provider_name', ticketReference: 'ticket_reference',
});
const refuseOldConsoleNames = refuseRetiredNames({
  durationMs: 'duration_ms', resultStatus: 'result_status', resultCount: 'result_count', errorMessage: 'error_message',
});

router.use(authenticateToken);

/**
 * @openapi
 * /organization/audit-logs:
 *   get:
 *     summary: List audit logs
 *     description: Get audit logs for the organization with filtering options including actor attribution.
 *     tags: [Audit Logs]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: action
 *         schema:
 *           type: string
 *         description: Filter by action name (exact)
 *       - in: query
 *         name: actor_id
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Filter by actor (an account, or a key)
 *       - in: query
 *         name: start_date
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter logs after this date
 *       - in: query
 *         name: end_date
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter logs before this date
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search the action, target, actor and changes
 *       - in: query
 *         name: actor_type
 *         schema:
 *           type: string
 *           enum: [account, api_key, provider, system]
 *         description: Filter by actor type
 *       - in: query
 *         name: provider_name
 *         schema:
 *           type: string
 *         description: Filter by provider name (provider rows)
 *       - in: query
 *         name: technician
 *         schema:
 *           type: string
 *         description: Filter by technician name or email
 *       - in: query
 *         name: ticket_reference
 *         schema:
 *           type: string
 *         description: Filter by ticket reference
 *       - in: query
 *         name: outcome
 *         schema:
 *           type: string
 *           enum: [success, failure, partial, blocked]
 *         description: Filter by action result
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *           default: 100
 *         description: Entries per page
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: The next_cursor of the previous page
 *     responses:
 *       200:
 *         description: Core audit_logs.list, newest first
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 next_cursor:
 *                   type: string
 *                   nullable: true
 *                 data:
 *                   type: array
 *                   items:
 *                     description: >
 *                       Core's audit log item (@obilabs/core). actor_name
 *                       and actor_email are read at read time: an erased person
 *                       reads "Deleted user" and has no email.
 *                     type: object
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('audit:read'), refuseOldFilters, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const q = readListQuery(req, res);
    if (!q) return;

    const filterError = auditLogFilterError(req.query);
    if (filterError) return badRequest(res, filterError);

    const params: unknown[] = [organizationId];
    let query = `SELECT ${AUDIT_ENTRY_COLUMNS} FROM helios_audit_entries al WHERE al.organization_id = $1`;
    query += auditLogFilterSql(req.query, params);
    query += ` ORDER BY al.chain_seq DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(q.limit + 1, q.offset);

    const result = await db.query(query, params);
    return listReply(res, result.rows.map(auditEntry), q);
  } catch (error: any) {
    logger.error('Failed to fetch audit logs', { error: error.message });
    return serverError(res, 'Failed to fetch audit logs');
  }
});

/**
 * @openapi
 * /organization/audit-logs/export:
 *   get:
 *     summary: Export audit logs
 *     description: Export audit logs to CSV format with actor attribution fields.
 *     tags: [Audit Logs]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: action
 *         schema:
 *           type: string
 *         description: Filter by action name (exact)
 *       - in: query
 *         name: actor_id
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Filter by actor (an account, or a key)
 *       - in: query
 *         name: start_date
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter logs after this date
 *       - in: query
 *         name: end_date
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter logs before this date
 *       - in: query
 *         name: actor_type
 *         schema:
 *           type: string
 *           enum: [account, api_key, provider, system]
 *         description: Filter by actor type
 *       - in: query
 *         name: provider_name
 *         schema:
 *           type: string
 *         description: Filter by provider name
 *       - in: query
 *         name: outcome
 *         schema:
 *           type: string
 *           enum: [success, failure, partial, blocked]
 *         description: Filter by action result
 *     responses:
 *       200:
 *         description: CSV file
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/export', requirePermission('audit:read'), refuseOldFilters, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const filterError = auditLogFilterError(req.query);
    if (filterError) return badRequest(res, filterError);

    const params: unknown[] = [organizationId];
    let query = `SELECT al.created_at, al.actor_type, al.actor_name, al.actor_email, al.provider_name,
                        al.changes_after -> '_audit' ->> 'ticket_reference' AS ticket_reference,
                        al.action, al.target_type, al.target_id, al.target_name, al.outcome,
                        al.actor_ip, al.chain_seq, al.record_hash
                   FROM helios_audit_entries al WHERE al.organization_id = $1`;
    query += auditLogFilterSql(req.query, params);
    query += ` ORDER BY al.chain_seq DESC LIMIT ${EXPORT_LIMIT + 1}`;

    const result = await db.query(query, params);
    const truncated = result.rows.length > EXPORT_LIMIT;
    const entries = truncated ? result.rows.slice(0, EXPORT_LIMIT) : result.rows;

    // The export is itself recorded, before the file is sent.
    const actor = auditActorOf(req);
    await securityAudit.logRequired({
      action: 'audit_logs.export',
      actionCategory: 'security',
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorEmail: actor.actorEmail,
      context: actor.context,
      actorIp: req.ip || undefined,
      actorUserAgent: req.get('User-Agent') || undefined,
      organizationId,
      requestId: auditRequestId(req),
      targetType: 'audit_logs',
      outcome: 'success',
      changesAfter: {
        filters: Object.fromEntries(Object.entries(req.query).filter(([, v]) => typeof v === 'string')),
        rows: entries.length,
        truncated,
      },
    });

    // A provider row names the provider first; the person is as the provider reported them.
    const headers = [
      'Timestamp', 'Actor Type', 'Actor', 'Reported Person', 'Actor Email', 'Ticket', 'Action',
      'Target Type', 'Target ID', 'Target', 'Outcome', 'IP Address', 'Chain Seq', 'Record Hash',
    ];
    const rows = entries.map((e: any) => {
      const provider = e.actor_type === 'provider';
      return [
        new Date(e.created_at).toISOString(),
        e.actor_type,
        provider ? (e.provider_name ?? 'Provider') : e.actor_name,
        provider ? (e.actor_email ?? '') : '',
        provider ? '' : (e.actor_email ?? ''),
        e.ticket_reference ?? '',
        e.action,
        e.target_type ?? '',
        e.target_id ?? '',
        e.target_name ?? '',
        e.outcome,
        e.actor_ip ?? '',
        String(e.chain_seq),
        e.record_hash,
      ].map(csvCell).join(',');
    });

    res.setHeader('Content-Type', 'text/csv');
    if (truncated) res.setHeader('X-Export-Truncated', String(EXPORT_LIMIT));
    res.setHeader('Content-Disposition', `attachment; filename="audit-logs-${new Date().toISOString().split('T')[0]}.csv"`);
    res.send([headers.join(','), ...rows].join('\n'));
  } catch (error: any) {
    logger.error('Failed to export audit logs', { error: error.message });
    return serverError(res, 'Failed to export audit logs');
  }
});

/**
 * @openapi
 * /organization/audit-logs/console:
 *   post:
 *     operationId: log_console_command
 *     summary: Log a console command
 *     description: Record a Developer Console command execution to the audit log.
 *     tags: [Audit Logs]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - command
 *             properties:
 *               command:
 *                 type: string
 *                 description: The command that was executed
 *                 example: "helios gw users list"
 *               duration_ms:
 *                 type: integer
 *                 description: Execution duration in milliseconds
 *                 example: 250
 *               result_status:
 *                 type: string
 *                 enum: [success, error]
 *                 description: Whether the command succeeded or failed
 *                 example: "success"
 *               result_count:
 *                 type: integer
 *                 description: Number of results returned (if applicable)
 *                 example: 42
 *               error_message:
 *                 type: string
 *                 description: Error message if the command failed
 *     responses:
 *       201:
 *         description: Audit log entry created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                       format: uuid
 *       400:
 *         description: Invalid request body
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/console', requirePermission('admin:full'), refuseOldConsoleNames, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { duration_ms: durationMs, result_status: resultStatus, result_count: resultCount } = req.body;

    if (!req.body.command || typeof req.body.command !== 'string') {
      return badRequest(res, 'Command is required');
    }

    // A command can carry a password (`--password=...`); keep only the redacted text.
    const command = redactSecretsInText(req.body.command);
    const errorMessage = typeof req.body.error_message === 'string' ? redactSecretsInText(req.body.error_message) : undefined;

    // Truncate command for description (max 500 chars)
    const description = command.length > 500 ? command.substring(0, 497) + '...' : command;

    // Build metadata object
    const metadata: Record<string, any> = {
      command,
      duration_ms: durationMs,
      result_status: resultStatus === 'error' ? 'error' : 'success',
    };

    if (resultCount !== undefined) {
      metadata.result_count = resultCount;
    }

    if (errorMessage) {
      metadata.error_message = errorMessage;
    }

    const id = await securityAudit.logRequired({
      actorType: 'account',
      actorId: userId,
      actorEmail: req.user?.email,
      actorIp: req.ip || undefined,
      actorUserAgent: req.get('User-Agent') || undefined,
      action: 'console_command.run',
      actionCategory: 'admin',
      targetType: 'developer_console',
      targetIdentifier: description,
      organizationId: organizationId as string,
      requestId: auditRequestId(req),
      outcome: resultStatus === 'error' ? 'failure' : 'success',
      changesAfter: metadata,
    });

    logger.info('Console command logged', {
      userId,
      command: description,
      durationMs,
      resultStatus
    });

    return created(res, { id });
  } catch (error: any) {
    logger.error('Failed to log console command', { error: error.message });
    return serverError(res, 'Failed to log console command');
  }
});

/**
 * @openapi
 * /organization/audit-logs/integrity:
 *   get:
 *     summary: Verify the audit chain
 *     description: >
 *       Walks core's audit_logs hash chain (verify_audit_logs_chain()) and
 *       reports the first break with its row id, in the shape of core's
 *       audit chain check. Read-only; it cannot repair anything, because a repairable
 *       audit trail is not evidence. Returns 200 with `data.ok: false` when
 *       the chain is broken.
 *     tags: [Audit Logs]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Verification result
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: audit:read required
 *       500:
 *         description: Verification failed
 */
// Audit readers only: the response says exactly where the trail stops being
// trustworthy, which is also exactly what someone covering their tracks would
// want to know.
router.get('/integrity', requirePermission('audit:read'), async (_req: Request, res: Response): Promise<void> => {
  try {
    const verification = await verifyAuditChain();
    ok(res, verification);
  } catch (error: any) {
    logger.error('Audit chain verification failed', { error: error.message });
    serverError(res, 'Failed to verify the audit chain');
  }
});

/**
 * @openapi
 * /organization/audit-logs/reviews:
 *   get:
 *     summary: Review state of audit entries
 *     description: >
 *       The current flag and review state of audit entries (the newest row
 *       of each entry's review history). With `ids` (comma-separated), only
 *       those entries; otherwise every entry with a review history.
 *     tags: [Audit Logs]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Review rows
 */
router.get('/reviews', requirePermission('audit:read'), async (req: Request, res: Response) => {
  try {
    const ids = typeof req.query.ids === 'string'
      ? req.query.ids.split(',').map((v) => v.trim()).filter((v) => UUID_RE.test(v)).slice(0, 1000)
      : null;
    const result = await db.query(
      `SELECT r.audit_log_id, r.flagged, r.reviewed_at, r.reviewed_by, r.note,
              CASE WHEN r.reviewed_by IS NULL THEN NULL
                   ELSE (SELECT person_display_name(p) FROM accounts a JOIN people p ON p.id = a.person_id
                          WHERE a.id = r.reviewed_by) END AS reviewed_by_name
         FROM helios_audit_review_state r
        WHERE r.organization_id = $1 AND ($2::uuid[] IS NULL OR r.audit_log_id = ANY($2::uuid[]))
        ORDER BY r.recorded_at DESC
        LIMIT 1000`,
      [req.user?.organizationId, ids],
    );
    return ok(res, result.rows);
  } catch (error: any) {
    logger.error('Failed to fetch audit reviews', { error: error.message });
    return serverError(res, 'Failed to fetch audit reviews');
  }
});

/**
 * @openapi
 * /organization/audit-logs/{id}/review:
 *   patch:
 *     summary: Flag an audit entry, mark it reviewed, or undo either
 *     description: >
 *       Adds a row to the entry's review history (helios_audit_reviews,
 *       append-only; the newest row is the state). The entry itself never
 *       changes. An `audit_review.update` audit row, with the state before
 *       and after, is written in the same transaction; when it cannot be
 *       written nothing changes and the answer is 500. Nobody reviews,
 *       unflags or clears the review of an entry about themselves (as its
 *       actor or its target): that answers 403. Needs audit:read and
 *       security:write.
 *     tags: [Audit Logs]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               flagged: { type: boolean }
 *               reviewed: { type: boolean }
 *               note: { type: string, maxLength: 2000 }
 *     responses:
 *       204:
 *         description: Review state written
 *       400:
 *         description: Invalid body
 *       403:
 *         description: The entry is about the caller
 *       404:
 *         description: No such entry
 *       500:
 *         description: Not changed (the audit row could not be written)
 */
router.patch('/:id/review', requirePermission(['audit:read', 'security:write']), async (req: Request, res: Response) => {
  const { flagged, reviewed, note } = req.body ?? {};
  if (!UUID_RE.test(req.params.id)) {
    return notFound(res, 'Audit entry not found');
  }
  if ((flagged !== undefined && typeof flagged !== 'boolean') ||
      (reviewed !== undefined && typeof reviewed !== 'boolean') ||
      (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 2000)) ||
      (flagged === undefined && reviewed === undefined && (note === undefined || note === null))) {
    return badRequest(res, 'Give flagged, reviewed (true or false) or a note of up to 2000 characters');
  }
  try {
    const actor = auditActorOf(req);
    const result = await securityAudit.review({
      organizationId: req.user?.organizationId as string,
      auditLogId: req.params.id,
      reviewerId: req.user?.userId as string,
      flagged,
      reviewed,
      note: typeof note === 'string' ? note : null,
      audit: {
        actorType: actor.actorType,
        actorId: actor.actorId,
        actorEmail: actor.actorEmail,
        context: actor.context,
        actorIp: req.ip || undefined,
        actorUserAgent: req.get('User-Agent') || undefined,
        requestId: auditRequestId(req),
      },
    });
    if (result === 'not_found') return notFound(res, 'Audit entry not found');
    if (result === 'own') return forbidden(res, 'An entry about you is reviewed by someone else');
    return noContent(res);
  } catch (error: any) {
    logger.error('Failed to write audit review', { error: error.message });
    return serverError(res, 'Not changed: the review could not be recorded');
  }
});

export default router;
