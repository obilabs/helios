/**
 * GET /health: whether this process and its database are up, for probes and
 * monitors. A page, not part of the API: outside /api/v1, open to anyone, and
 * the body is the bare object rather than `{ data }`.
 */
import { Router, type Request, type Response } from 'express';
import { db } from '../database/connection.js';
import { dbInitializer } from '../database/init.js';
import { getAuditWriteFailures } from '../lib/audit-write-failures.js';
import { logger } from '../utils/logger.js';

const router = Router();

router.get('/', async (req: Request, res: Response) => {
  try {
    const dbHealth = await db.healthCheck();
    const platformSetupComplete = await dbInitializer.isPlatformSetupComplete();

    res.json({
      status: 'healthy',
      database: dbHealth ? 'connected' : 'disconnected',
      platform_setup: platformSetupComplete ? 'complete' : 'pending',
      // Audit writes that failed since this process started. Anything above
      // zero means the audit log is missing entries; the error log names them.
      audit_write_failures: getAuditWriteFailures().sinceStart,
      timestamp: new Date().toISOString(),
      version: process.env['npm_package_version'] || '1.0.0',
      request_id: req.requestId,
    });
  } catch (error) {
    logger.error('Health check failed', { error, requestId: req.requestId });
    res.status(503).json({
      status: 'unhealthy',
      error: 'Health check failed',
      timestamp: new Date().toISOString(),
      request_id: req.requestId,
    });
  }
});

export default router;
