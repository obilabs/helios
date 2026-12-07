import { Router, Request, Response } from 'express';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken, requireAdmin } from '../middleware/auth.js';
import { verifyAuditChain } from '../lib/audit-chain.js';
import { redactSecretsInText } from '../lib/audit-redaction.js';

const router = Router();

router.use(authenticateToken);

/**
 * @openapi
 * /api/v1/organization/audit-logs:
 *   get:
 *     summary: List audit logs
 *     description: Get audit logs for the organization with filtering options including actor attribution.
 *     tags: [Audit Logs]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: action
 *         schema:
 *           type: string
 *         description: Filter by action type
 *       - in: query
 *         name: userId
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Filter by user ID
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter logs after this date
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter logs before this date
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search in description and metadata
 *       - in: query
 *         name: actorType
 *         schema:
 *           type: string
 *           enum: [internal, service, vendor]
 *         description: Filter by actor type
 *       - in: query
 *         name: vendorName
 *         schema:
 *           type: string
 *         description: Filter by vendor name (only applicable when actorType is vendor)
 *       - in: query
 *         name: technician
 *         schema:
 *           type: string
 *         description: Filter by technician name or email
 *       - in: query
 *         name: ticketReference
 *         schema:
 *           type: string
 *         description: Filter by ticket reference
 *       - in: query
 *         name: result
 *         schema:
 *           type: string
 *           enum: [success, partial, failure, denied]
 *         description: Filter by action result
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 100
 *         description: Maximum number of results
 *       - in: query
 *         name: offset
 *         schema:
 *           type: integer
 *           default: 0
 *         description: Number of results to skip
 *     responses:
 *       200:
 *         description: Audit logs with actor attribution
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       action:
 *                         type: string
 *                       resourceType:
 *                         type: string
 *                       description:
 *                         type: string
 *                       actorEmail:
 *                         type: string
 *                       actorType:
 *                         type: string
 *                         enum: [internal, service, vendor]
 *                       vendorName:
 *                         type: string
 *                       vendorTechnicianName:
 *                         type: string
 *                       vendorTechnicianEmail:
 *                         type: string
 *                       ticketReference:
 *                         type: string
 *                       result:
 *                         type: string
 *                         enum: [success, partial, failure, denied]
 *                       createdAt:
 *                         type: string
 *                         format: date-time
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requireAdmin, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const {
      action,
      userId,
      startDate,
      endDate,
      limit = 100,
      offset = 0,
      search,
      actorType,
      vendorName,
      technician,
      ticketReference,
      result
    } = req.query;

    let query = `
      SELECT
        al.id,
        al.organization_id,
        al.user_id,
        al.actor_id,
        al.action,
        al.resource_type,
        al.resource_id,
        al.description,
        al.metadata,
        al.ip_address,
        al.user_agent,
        al.created_at,
        al.actor_type,
        al.api_key_id,
        al.api_key_name,
        al.vendor_name,
        al.vendor_technician_name,
        al.vendor_technician_email,
        al.ticket_reference,
        al.service_name,
        al.service_owner,
        al.result,
        u.email as actor_email,
        u.first_name as actor_first_name,
        u.last_name as actor_last_name
      FROM audit_logs_unified al
      LEFT JOIN organization_users u ON al.actor_id = u.id
      WHERE al.organization_id = $1
    `;

    const params: any[] = [organizationId];

    if (action) {
      params.push(action);
      query += ` AND al.action LIKE $${params.length}`;
    }

    if (userId) {
      params.push(userId);
      query += ` AND al.user_id = $${params.length}`;
    }

    if (startDate) {
      params.push(startDate);
      query += ` AND al.created_at >= $${params.length}`;
    }

    if (endDate) {
      params.push(endDate);
      query += ` AND al.created_at <= $${params.length}`;
    }

    if (search) {
      params.push(`%${search}%`);
      query += ` AND (al.description ILIKE $${params.length} OR al.metadata::text ILIKE $${params.length})`;
    }

    // Actor attribution filters
    if (actorType) {
      params.push(actorType);
      query += ` AND al.actor_type = $${params.length}`;
    }

    if (vendorName) {
      params.push(`%${vendorName}%`);
      query += ` AND al.vendor_name ILIKE $${params.length}`;
    }

    if (technician) {
      params.push(`%${technician}%`);
      query += ` AND (al.vendor_technician_name ILIKE $${params.length} OR al.vendor_technician_email ILIKE $${params.length})`;
    }

    if (ticketReference) {
      params.push(`%${ticketReference}%`);
      query += ` AND al.ticket_reference ILIKE $${params.length}`;
    }

    if (result) {
      params.push(result);
      query += ` AND al.result = $${params.length}`;
    }

    query += ` ORDER BY al.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);

    const result_data = await db.query(query, params);

    res.json({
      success: true,
      data: result_data.rows
    });
  } catch (error: any) {
    logger.error('Failed to fetch audit logs', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to fetch audit logs' });
  }
});

/**
 * @openapi
 * /api/v1/organization/audit-logs/export:
 *   get:
 *     summary: Export audit logs
 *     description: Export audit logs to CSV format with actor attribution fields.
 *     tags: [Audit Logs]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: action
 *         schema:
 *           type: string
 *         description: Filter by action type
 *       - in: query
 *         name: userId
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Filter by user ID
 *       - in: query
 *         name: startDate
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter logs after this date
 *       - in: query
 *         name: endDate
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter logs before this date
 *       - in: query
 *         name: actorType
 *         schema:
 *           type: string
 *           enum: [internal, service, vendor]
 *         description: Filter by actor type
 *       - in: query
 *         name: vendorName
 *         schema:
 *           type: string
 *         description: Filter by vendor name
 *       - in: query
 *         name: result
 *         schema:
 *           type: string
 *           enum: [success, partial, failure, denied]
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
router.get('/export', requireAdmin, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { action, userId, startDate, endDate, actorType, vendorName, result } = req.query;

    let query = `
      SELECT
        al.created_at,
        u.email as actor_email,
        al.action,
        al.resource_type,
        al.resource_id,
        al.description,
        al.ip_address,
        al.actor_type,
        al.vendor_name,
        al.vendor_technician_name,
        al.vendor_technician_email,
        al.ticket_reference,
        al.api_key_name,
        al.service_name,
        al.result
      FROM audit_logs_unified al
      LEFT JOIN organization_users u ON al.actor_id = u.id
      WHERE al.organization_id = $1
    `;

    const params: any[] = [organizationId];

    if (action) {
      params.push(action);
      query += ` AND al.action LIKE $${params.length}`;
    }

    if (userId) {
      params.push(userId);
      query += ` AND al.user_id = $${params.length}`;
    }

    if (startDate) {
      params.push(startDate);
      query += ` AND al.created_at >= $${params.length}`;
    }

    if (endDate) {
      params.push(endDate);
      query += ` AND al.created_at <= $${params.length}`;
    }

    if (actorType) {
      params.push(actorType);
      query += ` AND al.actor_type = $${params.length}`;
    }

    if (vendorName) {
      params.push(`%${vendorName}%`);
      query += ` AND al.vendor_name ILIKE $${params.length}`;
    }

    if (result) {
      params.push(result);
      query += ` AND al.result = $${params.length}`;
    }

    query += ` ORDER BY al.created_at DESC`;

    const export_result = await db.query(query, params);

    // Generate CSV with actor attribution columns
    const headers = [
      'Timestamp', 'Actor Type', 'Actor', 'Vendor', 'Technician', 'Technician Email',
      'Ticket', 'API Key', 'Service', 'Action', 'Resource Type', 'Resource ID',
      'Description', 'Result', 'IP Address'
    ];
    const csv = [
      headers.join(','),
      ...export_result.rows.map((row: any) => [
        new Date(row.created_at).toISOString(),
        row.actor_type || 'internal',
        row.actor_email || 'System',
        row.vendor_name || '',
        row.vendor_technician_name || '',
        row.vendor_technician_email || '',
        row.ticket_reference || '',
        row.api_key_name || '',
        row.service_name || '',
        row.action,
        row.resource_type || '',
        row.resource_id || '',
        `"${(row.description || '').replace(/"/g, '""')}"`,
        row.result || 'success',
        row.ip_address || ''
      ].join(','))
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="audit-logs-${new Date().toISOString().split('T')[0]}.csv"`);
    res.send(csv);
  } catch (error: any) {
    logger.error('Failed to export audit logs', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to export audit logs' });
  }
});

/**
 * @openapi
 * /api/v1/organization/audit-logs/console:
 *   post:
 *     summary: Log a console command
 *     description: Record a Developer Console command execution to the audit log.
 *     tags: [Audit Logs]
 *     security:
 *       - BearerAuth: []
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
 *               durationMs:
 *                 type: integer
 *                 description: Execution duration in milliseconds
 *                 example: 250
 *               resultStatus:
 *                 type: string
 *                 enum: [success, error]
 *                 description: Whether the command succeeded or failed
 *                 example: "success"
 *               resultCount:
 *                 type: integer
 *                 description: Number of results returned (if applicable)
 *                 example: 42
 *               errorMessage:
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
 *                 success:
 *                   type: boolean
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
router.post('/console', async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { durationMs, resultStatus, resultCount } = req.body;

    if (!req.body.command || typeof req.body.command !== 'string') {
      return res.status(400).json({ success: false, error: 'Command is required' });
    }

    // A command can carry a password (`--password=...`); keep only the redacted text.
    const command = redactSecretsInText(req.body.command);
    const errorMessage = typeof req.body.errorMessage === 'string' ? redactSecretsInText(req.body.errorMessage) : undefined;

    // Truncate command for description (max 500 chars)
    const description = command.length > 500 ? command.substring(0, 497) + '...' : command;

    // Build metadata object
    const metadata: Record<string, any> = {
      command,
      duration_ms: durationMs,
      result_status: resultStatus || 'success',
    };

    if (resultCount !== undefined) {
      metadata.result_count = resultCount;
    }

    if (errorMessage) {
      metadata.error_message = errorMessage;
    }

    // Get IP and user agent from request
    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.connection?.remoteAddress;
    const userAgent = req.headers['user-agent'];

    const result = await db.query(
      `INSERT INTO activity_logs (
        id, organization_id, user_id, actor_id, action, resource_type,
        description, metadata, ip_address, user_agent, actor_type, result, created_at
      ) VALUES (
        gen_random_uuid(), $1, $2, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW()
      ) RETURNING id`,
      [
        organizationId,
        userId,
        'console_command_executed',
        'developer_console',
        description,
        JSON.stringify(metadata),
        ipAddress,
        userAgent,
        'internal',
        resultStatus || 'success'
      ]
    );

    logger.info('Console command logged', {
      userId,
      command: description,
      durationMs,
      resultStatus
    });

    res.status(201).json({
      success: true,
      data: { id: result.rows[0].id }
    });
  } catch (error: any) {
    logger.error('Failed to log console command', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to log console command' });
  }
});

/**
 * @openapi
 * /api/v1/organization/audit-logs/integrity:
 *   get:
 *     summary: Verify the security audit chain
 *     description: >
 *       Walks the hash chain on `security_audit_logs` (migration 101) and
 *       reports the first break with its row id. Read-only; it cannot repair
 *       anything, because a repairable audit trail is not evidence.
 *       Returns 200 with `data.ok: false` when the chain is broken — a broken
 *       chain is a successful verification with a bad answer, not a request
 *       failure.
 *     tags: [Audit Logs]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: fromSeq
 *         schema:
 *           type: integer
 *           minimum: 1
 *         description: Verify only from this chain_seq, for a suffix from a known-good point
 *       - in: query
 *         name: legacyTimezone
 *         schema:
 *           type: string
 *         description: >
 *           The TimeZone pre-101 rows were written under, if not this session's.
 *           A default install writes under UTC.
 *     responses:
 *       200:
 *         description: Verification result
 *       400:
 *         description: Invalid query parameter
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Verification failed
 */
// Admin-only: the response says exactly where the trail stops being
// trustworthy, which is also exactly what someone covering their tracks would
// want to know.
router.get('/integrity', requireAdmin, async (req: Request, res: Response): Promise<void> => {
  const { fromSeq, legacyTimezone } = req.query;

  let parsedFromSeq: number | undefined;
  if (fromSeq !== undefined) {
    parsedFromSeq = Number(fromSeq);
    if (!Number.isInteger(parsedFromSeq) || parsedFromSeq < 1) {
      res.status(400).json({ success: false, error: 'fromSeq must be a positive integer' });
      return;
    }
  }

  // Passed to set_config('TimeZone', ...), so keep it to the shape a timezone
  // name has rather than forwarding arbitrary text.
  let parsedTimezone: string | undefined;
  if (legacyTimezone !== undefined) {
    if (typeof legacyTimezone !== 'string' || !/^[A-Za-z0-9+\-_/]{1,64}$/.test(legacyTimezone)) {
      res.status(400).json({ success: false, error: 'legacyTimezone is not a timezone name' });
      return;
    }
    parsedTimezone = legacyTimezone;
  }

  try {
    const verification = await verifyAuditChain({
      fromSeq: parsedFromSeq,
      legacyTimezone: parsedTimezone,
    });
    res.json({ success: true, data: verification });
  } catch (error: any) {
    logger.error('Audit chain verification failed', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to verify the audit chain' });
  }
});

export default router;
