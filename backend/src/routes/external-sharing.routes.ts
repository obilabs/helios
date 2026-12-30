import { requirePermission } from '../middleware/require-permission.js';
import { Router } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { driveSharingAuditService, type RiskLevel, type ExternalShare } from '../services/drive-sharing-audit.service.js';
import { logger } from '../utils/logger.js';
import { revokeActor } from '../lib/request-actor.js';
import { refuseRetiredNames, retiredNamesCheck } from '../lib/retired-names.js';
import { fail, ok, serverError } from '../lib/api-reply.js';

const router = Router();

const refuseOldScanNames = refuseRetiredNames({ folderId: 'folder_id', sharedDriveId: 'shared_drive_id', maxFiles: 'max_files' });
const refuseOldExportNames = refuseRetiredNames({ riskLevel: 'risk_level', maxFiles: 'max_files' });
const refuseOldShareNames = refuseRetiredNames({ fileId: 'file_id', permissionId: 'permission_id', ownerEmail: 'owner_email' });
/** The same names in the shares of a bulk revoke. */
const refusedOldShare = retiredNamesCheck({ fileId: 'file_id', permissionId: 'permission_id', ownerEmail: 'owner_email' });

// All routes require authentication and admin role
router.use(authenticateToken);

/**
 * @openapi
 * /api/v1/external-sharing/scan:
 *   post:
 *     summary: Scan for externally shared files
 *     description: |
 *       Scans Google Drive for files shared outside the organization.
 *       Identifies files shared with external users, personal accounts, or anyone with a link.
 *     tags: [External Sharing]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               folder_id:
 *                 type: string
 *                 description: Specific folder ID to scan (optional)
 *               shared_drive_id:
 *                 type: string
 *                 description: Specific Shared Drive ID to scan (optional)
 *               max_files:
 *                 type: number
 *                 description: Maximum number of files to scan (default 1000)
 *                 default: 1000
 *     responses:
 *       200:
 *         description: Scan results with external shares found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     shares:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/ExternalShare'
 *                     summary:
 *                       $ref: '#/components/schemas/AuditSummary'
 *       400:
 *         description: The scan could not run (`scan_failed`)
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.post('/scan', requirePermission('security:write'), refuseOldScanNames, async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const { folder_id: folderId, shared_drive_id: sharedDriveId, max_files: maxFiles } = req.body;

    logger.info('Starting external sharing scan', {
      organizationId,
      folderId,
      sharedDriveId,
      maxFiles,
      requestId: req.headers['x-request-id'],
    });

    const result = await driveSharingAuditService.scanForExternalSharing(organizationId, {
      folderId,
      sharedDriveId,
      maxFiles: maxFiles || 1000,
    });

    if (!result.success) {
      return fail(res, 400, 'scan_failed', result.error || 'The scan could not run.');
    }

    return ok(res, { shares: result.shares ?? [], summary: result.summary });
  } catch (error: any) {
    logger.error('Scan request failed', { error: error.message });
    return serverError(res, 'Failed to scan for external sharing');
  }
});

/**
 * @openapi
 * /api/v1/external-sharing/summary:
 *   get:
 *     summary: Get external sharing summary
 *     description: Quick scan to get summary statistics of external sharing
 *     tags: [External Sharing]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Summary statistics
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/AuditSummary'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/summary', requirePermission('security:read'), async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;

    // Quick scan with smaller limit for summary
    const result = await driveSharingAuditService.scanForExternalSharing(organizationId, {
      maxFiles: 500,
    });

    if (!result.success) {
      return fail(res, 400, 'scan_failed', result.error || 'The scan could not run.');
    }

    return ok(res, result.summary);
  } catch (error: any) {
    logger.error('Summary request failed', { error: error.message });
    return serverError(res, 'Failed to get external sharing summary');
  }
});

/**
 * @openapi
 * /api/v1/external-sharing/risk/{level}:
 *   get:
 *     summary: Get shares by risk level
 *     description: Get externally shared files filtered by risk level
 *     tags: [External Sharing]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: level
 *         required: true
 *         schema:
 *           type: string
 *           enum: [high, medium, low]
 *         description: Risk level to filter by
 *       - in: query
 *         name: limit
 *         schema:
 *           type: number
 *           default: 100
 *         description: Maximum number of shares to return
 *     responses:
 *       200:
 *         description: Shares at the specified risk level
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   description: One scan's findings (the scan runs on each call), not a paged list
 *                   properties:
 *                     shares:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/ExternalShare'
 *                     truncated:
 *                       type: boolean
 *                       description: The scan stopped at its file limit; shares past it are not listed
 *                     accounts_not_scanned:
 *                       type: array
 *                       items:
 *                         type: object
 *       400:
 *         description: Unknown risk level (`invalid_risk_level`) or the scan could not run (`scan_failed`)
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/risk/:level', requirePermission('security:read'), async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const level = req.params.level as RiskLevel;
    const limit = parseInt(req.query.limit as string) || 100;

    if (!['high', 'medium', 'low'].includes(level)) {
      return fail(res, 400, 'invalid_risk_level', 'Invalid risk level. Must be high, medium, or low.');
    }

    const result = await driveSharingAuditService.getSharesByRiskLevel(organizationId, level, limit);

    if (!result.success) {
      return fail(res, 400, 'scan_failed', result.error || 'The scan could not run.');
    }

    // One scan's findings, not a paged list: the scan runs again on every call
    // and reads at most 500 files, so it says when it stopped short.
    return ok(res, {
      shares: result.shares ?? [],
      truncated: !!result.truncated,
      accounts_not_scanned: result.accounts_not_scanned ?? [],
    });
  } catch (error: any) {
    logger.error('Risk level query failed', { error: error.message });
    return serverError(res, 'Failed to get shares by risk level');
  }
});

/**
 * @openapi
 * /api/v1/external-sharing/file/{file_id}:
 *   get:
 *     summary: Get sharing details for a file
 *     description: Get detailed sharing information for a specific file
 *     tags: [External Sharing]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: file_id
 *         required: true
 *         schema:
 *           type: string
 *         description: Google Drive file ID
 *     responses:
 *       200:
 *         description: File sharing details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *       400:
 *         description: The file could not be read (`lookup_failed`)
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.get('/file/:file_id', requirePermission('security:read'), async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const { file_id: fileId } = req.params;

    const result = await driveSharingAuditService.getFileSharing(organizationId, fileId);

    if (!result.success) {
      const notFound = !!result.error?.includes('not found');
      return fail(res, notFound ? 404 : 400, notFound ? 'not_found' : 'lookup_failed', result.error || 'The file could not be read.');
    }

    return ok(res, result.file);
  } catch (error: any) {
    logger.error('Get file sharing failed', { error: error.message });
    return serverError(res, 'Failed to get file sharing details');
  }
});

/**
 * @openapi
 * /api/v1/external-sharing/revoke:
 *   post:
 *     operationId: revoke_external_sharing
 *     summary: Revoke external access
 *     description: Revoke external sharing access for a specific file
 *     tags: [External Sharing]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - file_id
 *               - permission_id
 *             properties:
 *               file_id:
 *                 type: string
 *                 description: Google Drive file ID
 *               permission_id:
 *                 type: string
 *                 description: Permission ID to revoke
 *     responses:
 *       200:
 *         description: Access revoked successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     revoked:
 *                       type: boolean
 *                     file_id:
 *                       type: string
 *                     permission_id:
 *                       type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       400:
 *         description: An id is missing (`fields_required`) or Google refused (`revoke_failed`)
 */
router.post('/revoke', requirePermission('security:write'), refuseOldShareNames, async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const { file_id: fileId, permission_id: permissionId, owner_email: ownerEmail } = req.body;

    if (!fileId || !permissionId) {
      return fail(res, 400, 'fields_required', 'file_id and permission_id are required');
    }

    logger.info('Revoking external access', {
      organizationId,
      fileId,
      permissionId,
      requestId: req.headers['x-request-id'],
    });

    const result = await driveSharingAuditService.revokeAccess(
      organizationId,
      fileId,
      permissionId,
      typeof ownerEmail === 'string' ? ownerEmail : undefined,
      revokeActor(req)
    );

    if (!result.success) {
      return fail(res, 400, 'revoke_failed', result.error || 'The access could not be revoked.');
    }

    return ok(res, { revoked: true, file_id: fileId, permission_id: permissionId });
  } catch (error: any) {
    logger.error('Revoke access failed', { error: error.message });
    return serverError(res, 'Failed to revoke external access');
  }
});

/**
 * @openapi
 * /api/v1/external-sharing/bulk-revoke:
 *   post:
 *     operationId: bulk_revoke_external_sharing
 *     summary: Bulk revoke external access
 *     description: Revoke external sharing access for multiple files at once
 *     tags: [External Sharing]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - shares
 *             properties:
 *               shares:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required:
 *                     - file_id
 *                     - permission_id
 *                   properties:
 *                     file_id:
 *                       type: string
 *                     permission_id:
 *                       type: string
 *     responses:
 *       200:
 *         description: Bulk revoke results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   description: Always 200; `succeeded` is false when any share was not revoked
 *                   properties:
 *                     succeeded:
 *                       type: boolean
 *                     success_count:
 *                       type: number
 *                     failure_count:
 *                       type: number
 *                     results:
 *                       type: array
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/bulk-revoke', requirePermission('security:write'), async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const { shares } = req.body;

    if (!shares || !Array.isArray(shares) || shares.length === 0) {
      return fail(res, 400, 'fields_required', 'shares array is required and must not be empty');
    }

    if (refusedOldShare(res, shares)) return;

    // Validate all shares have required fields
    for (const share of shares) {
      if (!share.file_id || !share.permission_id) {
        return fail(res, 400, 'fields_required', 'Each share must have file_id and permission_id');
      }
    }

    // Limit bulk operations
    if (shares.length > 100) {
      return fail(res, 400, 'too_many_shares', 'Maximum 100 shares can be revoked at once');
    }

    logger.info('Bulk revoking external access', {
      organizationId,
      count: shares.length,
      requestId: req.headers['x-request-id'],
    });

    const result = await driveSharingAuditService.bulkRevokeAccess(organizationId, shares, revokeActor(req));

    // Always 200, as before: `succeeded` is false when any share was not
    // revoked (the audit log reads it), and each result says which.
    return ok(res, {
      succeeded: result.success,
      success_count: result.success_count,
      failure_count: result.failure_count,
      results: result.results,
    });
  } catch (error: any) {
    logger.error('Bulk revoke failed', { error: error.message });
    return serverError(res, 'Failed to bulk revoke external access');
  }
});

/**
 * @openapi
 * /api/v1/external-sharing/export:
 *   post:
 *     summary: Export sharing report
 *     description: Export external sharing audit results as CSV
 *     tags: [External Sharing]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               risk_level:
 *                 type: string
 *                 enum: [all, high, medium, low]
 *                 description: Filter by risk level (default all)
 *               max_files:
 *                 type: number
 *                 description: Maximum files to include in export
 *     responses:
 *       200:
 *         description: CSV report
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/export', requirePermission('security:read'), refuseOldExportNames, async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const { risk_level: riskLevel, max_files: maxFiles } = req.body;

    // Scan for shares
    const result = await driveSharingAuditService.scanForExternalSharing(organizationId, {
      maxFiles: maxFiles || 1000,
    });

    if (!result.success) {
      return fail(res, 400, 'scan_failed', result.error || 'The scan could not run.');
    }

    let shares = result.shares || [];

    // Filter by risk level if specified
    if (riskLevel && riskLevel !== 'all') {
      shares = shares.filter(s => s.risk_level === riskLevel);
    }

    // Generate CSV
    const csv = driveSharingAuditService.generateCsvReport(shares);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="external-sharing-report-${new Date().toISOString().split('T')[0]}.csv"`);

    return res.send(csv);
  } catch (error: any) {
    logger.error('Export failed', { error: error.message });
    return serverError(res, 'Failed to export sharing report');
  }
});

export default router;
