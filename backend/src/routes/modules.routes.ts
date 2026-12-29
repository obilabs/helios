import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { sessionHolds } from '../utils/roles.js';
import { db } from '../database/connection.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { googleWorkspaceSyncService } from '../services/google-workspace-sync.service.js';
import { syncSettingsNeedSaving, SYNC_SETTINGS_NEED_SAVING, SYNC_SETTINGS_NEED_SAVING_CODE } from '../lib/sync-settings.js';
import { logger } from '../utils/logger.js';
import { encodeServiceAccountKey, decodeServiceAccountKey } from '../services/gw-credentials.js';
import { REQUIRED_SCOPES } from '../config/google-scopes.js';
import { forgetAllowedImpersonationDomains } from '../lib/google-delegation-subject.js';
import { fail, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { orgOf, refuseBadId } from '../lib/signature-replies.js';
import { serviceFailureText } from '../lib/service-reply.js';
import { moduleConfigReply, type GoogleModuleConfig } from '../lib/google-user.js';
import { MODULE_CONFIG_NAMES, MODULE_CREDENTIAL_NAMES } from '../lib/platform-names.js';
import { refuseRetiredNames, retiredNamesCheck } from '../lib/retired-names.js';

/*
 * Replies are core's shapes (lib/api-reply.ts):
 *
 *   200 { data, next_cursor }    the modules, the synced Google users
 *   200 { data }                 one module, an enable or disable, a connection test,
 *                                a saved configuration, a sync result
 *   400 invalid_request          `limit` outside 1 to 500, or a cursor this server did not issue
 *   400 invalid_id               the module id in the path is not a UUID
 *   400 validation_failed        the service account, admin address or domain is missing
 *   400 invalid_request          a field under its old name; the message names the new one
 *   400 already_enabled, already_disabled
 *   400 connection_failed        Google refused the test (Helios's own explanation)
 *   400 not_configured           a sync before Google Workspace is configured
 *   404 not_found                no such module
 *   500 internal_error           fixed text; never what the database or Google said
 *
 * A failure is logged with fixed text and the organization id only.
 */

const router = Router();

// Service-account key encryption lives in ../services/gw-credentials.ts — the
// single owner of the gw_credentials.service_account_key format. This file
// previously defined its OWN aes-256-cbc encrypt/decrypt, which is exactly how
// the column ended up with two incompatible writers (audit 2026-07-23).

/**
 * @openapi
 * /modules:
 *   get:
 *     summary: List all modules
 *     description: Get all available modules and their enabled status for the organization.
 *     tags: [Modules]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: List of modules
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string, format: uuid }
 *                       name: { type: string }
 *                       slug: { type: string }
 *                       description: { type: string }
 *                       version: { type: string }
 *                       icon: { type: string, nullable: true }
 *                       is_available: { type: boolean }
 *                       is_enabled: { type: boolean }
 *                       config: { type: object, nullable: true, description: "The module's settings, for a session that may read settings" }
 *                       enabled_at: { type: string, format: date-time, nullable: true }
 *                       stats: { type: object }
 *                 next_cursor: { type: string, nullable: true }
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const q = readListQuery(req, res);
    if (!q) return;

    // Get all modules from modules table
    // Note: module_type, is_core, requires_modules columns don't exist in current schema
    const modulesResult = await db.query(`
      SELECT
        m.id,
        m.slug as slug,
        m.name as name,
        m.description,
        m.version,
        m.icon,
        m.is_available,
        COALESCE(om.is_enabled, false) as is_enabled,
        om.config,
        om.created_at as enabled_at
      FROM modules m
      LEFT JOIN organization_modules om
        ON om.module_id = m.id
        AND om.organization_id = $1
      WHERE m.is_available = true
      ORDER BY m.name, m.id
      LIMIT $2 OFFSET $3
    `, [organizationId, q.limit + 1, q.offset]);

    // Get stats for enabled modules
    const modules = await Promise.all(modulesResult.rows.map(async (module: any) => {
      const stats: any = {};

      if (module.is_enabled && module.slug === 'google_workspace') {
        // Get Google Workspace stats
        const userCountResult = await db.query(
          'SELECT COUNT(*) as count FROM gw_synced_users WHERE organization_id = $1',
          [organizationId]
        );
        const groupCountResult = await db.query(
          'SELECT COUNT(*) as count FROM gw_groups WHERE organization_id = $1',
          [organizationId]
        );

        stats.users = parseInt(userCountResult.rows[0].count);
        stats.groups = parseInt(groupCountResult.rows[0].count);
      }

      return {
        id: module.id,
        name: module.name,
        slug: module.slug,
        description: module.description,
        version: module.version,
        icon: module.icon,
        is_available: module.is_available,
        is_enabled: module.is_enabled,
        // The module's settings (domain, admin address) are settings:read.
        config: sessionHolds(req.user, 'settings:read') ? moduleConfigReply(module.config) : undefined,
        enabled_at: module.enabled_at,
        stats
      };
    }));

    return listReply(res, modules, q);
  } catch {
    logger.error('Failed to get modules', orgOf(req));
    return serverError(res, 'Failed to retrieve modules');
  }
});

/**
 * GET /api/v1/modules/:id
 * Get a single module by ID
 */
router.get('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { id } = req.params;
    if (refuseBadId(res, id, 'module')) return;

    // Get module from modules table
    const moduleResult = await db.query(`
      SELECT
        m.id,
        m.slug as slug,
        m.name as name,
        m.description,
        m.version,
        m.icon,
        m.is_available,
        COALESCE(om.is_enabled, false) as is_enabled,
        om.config,
        om.created_at as enabled_at
      FROM modules m
      LEFT JOIN organization_modules om
        ON om.module_id = m.id
        AND om.organization_id = $1
      WHERE m.id = $2
    `, [organizationId, id]);

    if (moduleResult.rows.length === 0) {
      return notFound(res, 'Module not found');
    }

    const module = moduleResult.rows[0];

    // Get stats if enabled
    const stats: any = {};
    if (module.is_enabled && module.slug === 'google_workspace') {
      const userCountResult = await db.query(
        'SELECT COUNT(*) as count FROM gw_synced_users WHERE organization_id = $1',
        [organizationId]
      );
      const groupCountResult = await db.query(
        'SELECT COUNT(*) as count FROM gw_groups WHERE organization_id = $1',
        [organizationId]
      );

      stats.users = parseInt(userCountResult.rows[0].count);
      stats.groups = parseInt(groupCountResult.rows[0].count);
    }

    return ok(res, {
        id: module.id,
        name: module.name,
        slug: module.slug,
        description: module.description,
        version: module.version,
        icon: module.icon,
        is_available: module.is_available,
        is_enabled: module.is_enabled,
        // The module's settings (domain, admin address) are settings:read.
        config: sessionHolds(req.user, 'settings:read') ? moduleConfigReply(module.config) : undefined,
        enabled_at: module.enabled_at,
        stats
    });
  } catch {
    logger.error('Failed to get module', orgOf(req));
    return serverError(res, 'Failed to retrieve module');
  }
});

const refusedOldConfigName = retiredNamesCheck(MODULE_CONFIG_NAMES);

/**
 * @openapi
 * /modules/{module_slug}/enable:
 *   post:
 *     summary: Enable a module
 *     description: Enable a module for the organization. Requires admin permission.
 *     tags: [Modules]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: module_slug
 *         required: true
 *         schema:
 *           type: string
 *         description: Module slug (e.g., google_workspace, microsoft_365)
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               config:
 *                 type: object
 *                 description: "The module's settings. For Google Workspace: `domain`, `admin_email`, `project_id`, `client_email`"
 *     responses:
 *       200:
 *         description: Module enabled successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     slug: { type: string }
 *                     name: { type: string }
 *                     is_enabled: { type: boolean }
 *       400:
 *         description: Module already enabled
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.post('/:module_slug/enable', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { module_slug: moduleSlug } = req.params;
    const { config } = req.body ?? {};
    if (refusedOldConfigName(res, config)) return;

    // Get module from modules table
    const moduleResult = await db.query(`
      SELECT
        m.id,
        m.slug,
        m.name,
        COALESCE(om.is_enabled, false) as is_enabled
      FROM modules m
      LEFT JOIN organization_modules om
        ON om.module_id = m.id
        AND om.organization_id = $1
      WHERE m.slug = $2
    `, [organizationId, moduleSlug]);

    if (moduleResult.rows.length === 0) {
      return notFound(res, 'Module not found');
    }

    const module = moduleResult.rows[0];

    if (module.is_enabled) {
      return fail(res, 400, 'already_enabled', 'Module is already enabled');
    }

    // Enable module (dependencies check removed - columns don't exist in current schema)
    await db.query(`
      INSERT INTO organization_modules (
        organization_id, module_id, is_enabled, config
      )
      VALUES ($1, $2, true, $3)
      ON CONFLICT (organization_id, module_id)
      DO UPDATE SET
        is_enabled = true,
        config = EXCLUDED.config,
        updated_at = NOW()
    `, [organizationId, module.id, config ? JSON.stringify(config) : null]);

    logger.info('Module enabled', {
      organizationId,
      moduleKey: moduleSlug,
      userId,
      moduleName: module.name
    });

    return ok(res, { slug: module.slug, name: module.name, is_enabled: true });
  } catch {
    logger.error('Failed to enable module', orgOf(req));
    return serverError(res, 'Failed to enable module');
  }
});

/**
 * @openapi
 * /modules/{module_slug}/disable:
 *   post:
 *     summary: Disable a module
 *     description: Disable a module for the organization. Requires admin permission.
 *     tags: [Modules]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: module_slug
 *         required: true
 *         schema:
 *           type: string
 *         description: Module slug
 *     responses:
 *       200:
 *         description: Module disabled successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     slug: { type: string }
 *                     name: { type: string }
 *                     is_enabled: { type: boolean }
 *       400:
 *         description: Module already disabled
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.post('/:module_slug/disable', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { module_slug: moduleSlug } = req.params;

    // Get module from modules table
    const moduleResult = await db.query(`
      SELECT
        m.id,
        m.slug,
        m.name,
        COALESCE(om.is_enabled, false) as is_enabled
      FROM modules m
      LEFT JOIN organization_modules om
        ON om.module_id = m.id
        AND om.organization_id = $1
      WHERE m.slug = $2
    `, [organizationId, moduleSlug]);

    if (moduleResult.rows.length === 0) {
      return notFound(res, 'Module not found');
    }

    const module = moduleResult.rows[0];

    if (!module.is_enabled) {
      return fail(res, 400, 'already_disabled', 'Module is already disabled');
    }

    // Disable module (dependency checks removed - columns don't exist in current schema)
    await db.query(`
      UPDATE organization_modules
      SET
        is_enabled = false,
        updated_at = NOW()
      WHERE organization_id = $1
        AND module_id = $2
    `, [organizationId, module.id]);

    logger.info('Module disabled', {
      organizationId,
      moduleKey: moduleSlug,
      userId,
      moduleName: module.name
    });

    return ok(res, { slug: module.slug, name: module.name, is_enabled: false });
  } catch {
    logger.error('Failed to disable module', orgOf(req));
    return serverError(res, 'Failed to disable module');
  }
});

/**
 * POST /api/v1/modules/google-workspace/test
 * Test Google Workspace connection with domain-wide delegation
 */
router.post('/google-workspace/test', requirePermission('admin:full'), refuseRetiredNames(MODULE_CREDENTIAL_NAMES), async (req: Request, res: Response) => {
  try {
    const { service_account: serviceAccount, admin_email: adminEmail, domain } = req.body ?? {};

    if (!serviceAccount || !adminEmail || !domain) {
      return fail(res, 400, 'validation_failed', 'Service account, admin email, and domain are required');
    }

    // Validate service account structure
    const requiredFields = [
      'type', 'project_id', 'private_key_id', 'private_key',
      'client_email', 'client_id', 'auth_uri', 'token_uri'
    ];

    const missingFields = requiredFields.filter(field => !serviceAccount[field]);
    if (missingFields.length > 0) {
      // Names the missing fields, never a value.
      return fail(res, 400, 'validation_failed', `Invalid service account. Missing fields: ${missingFields.join(', ')}`,
        { fields: missingFields.map((field) => ({ field, message: 'required' })) });
    }

    // Test the connection
    const testResult = await googleWorkspaceService.testConnectionWithDelegation(
      serviceAccount,
      adminEmail,
      domain
    );

    if (testResult.success) {
      return ok(res, { connected: true, details: testResult.details });
    }
    // Helios's own explanation of the failure (its `message`), not Google's words.
    return fail(res, 400, 'connection_failed',
      serviceFailureText({ message: testResult.message }, 'Connection test failed'));
  } catch {
    logger.error('Failed to test Google Workspace connection', orgOf(req));
    return serverError(res, 'Failed to test connection');
  }
});

/**
 * POST /api/v1/modules/google-workspace/configure
 * Configure Google Workspace with domain-wide delegation
 */
router.post('/google-workspace/configure', requirePermission('admin:full'), refuseRetiredNames(MODULE_CREDENTIAL_NAMES), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { service_account: serviceAccount, admin_email: adminEmail, domain } = req.body ?? {};

    if (!serviceAccount || !adminEmail || !domain) {
      return fail(res, 400, 'validation_failed', 'Service account, admin email, and domain are required');
    }

    // Encrypt the service account key
    const encryptedKey = encodeServiceAccountKey(serviceAccount);

    // Store credentials
    await db.query(`
      INSERT INTO gw_credentials (
        organization_id,
        service_account_key,
        admin_email,
        domain,
        scopes,
        is_valid,
        last_validated_at,
        created_at,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5, true, NOW(), NOW(), NOW())
      ON CONFLICT (organization_id)
      DO UPDATE SET
        service_account_key = $2,
        admin_email = $3,
        domain = $4,
        scopes = $5,
        is_valid = true,
        last_validated_at = NOW(),
        updated_at = NOW()
    `, [
      organizationId,
      encryptedKey,
      adminEmail,
      domain,
      // Record the exact scope set Helios requests via DWD. Sourced from the
      // canonical list (config/google-scopes.ts) rather than an inline copy —
      // this column previously hardcoded only 5 of the 17 scopes, drifting from
      // what the runtime clients actually mint JWTs for.
      REQUIRED_SCOPES
    ]);
    // A new binding may be another workspace: its domains are read afresh.
    forgetAllowedImpersonationDomains(organizationId);

    // Mark module as configured
    const moduleResult = await db.query(
      'SELECT id FROM modules WHERE slug = $1',
      ['google_workspace']
    );

    if (moduleResult.rows.length > 0) {
      await db.query(`
        UPDATE organization_modules
        SET is_configured = true,
            config = $3,
            updated_at = NOW()
        WHERE organization_id = $1 AND module_id = $2
      `, [
        organizationId,
        moduleResult.rows[0].id,
        JSON.stringify({
          domain,
          admin_email: adminEmail,
          project_id: serviceAccount.project_id,
          client_email: serviceAccount.client_email
        } satisfies GoogleModuleConfig)
      ]);
    }

    return ok(res, { configured: true });
  } catch {
    logger.error('Failed to configure Google Workspace', orgOf(req));
    return serverError(res, 'Failed to save configuration');
  }
});

/**
 * POST /api/v1/modules/google-workspace/sync
 * Trigger Google Workspace sync
 */
router.post('/google-workspace/sync', requirePermission('sync:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    // Get credentials
    const credResult = await db.query(
      'SELECT * FROM gw_credentials WHERE organization_id = $1',
      [organizationId]
    );

    if (credResult.rows.length === 0) {
      return fail(res, 400, 'not_configured', 'Google Workspace not configured');
    }

    if (await syncSettingsNeedSaving(organizationId!)) {
      return fail(res, 409, SYNC_SETTINGS_NEED_SAVING_CODE, SYNC_SETTINGS_NEED_SAVING);
    }

    const credentials = credResult.rows[0];

    // Decrypt service account key
    const serviceAccount = decodeServiceAccountKey(credentials.service_account_key);

    // Update sync status
    await db.query(`
      UPDATE organization_modules om
      SET sync_status = 'syncing', sync_error = NULL, updated_at = NOW()
      FROM modules m
      WHERE om.module_id = m.id
        AND om.organization_id = $1
        AND m.slug = 'google_workspace'
    `, [organizationId]);

    // Perform sync
    const syncResult = await googleWorkspaceSyncService.performFullSync(
      organizationId,
      credentials.domain,
      credentials.admin_email,
      serviceAccount
    );

    // Update sync status with results
    const status = syncResult.success ? 'success' : 'error';
    const error = syncResult.error || null;

    await db.query(`
      UPDATE organization_modules om
      SET sync_status = $2,
          sync_error = $3,
          last_sync_at = NOW(),
          updated_at = NOW()
      FROM modules m
      WHERE om.module_id = m.id
        AND om.organization_id = $1
        AND m.slug = 'google_workspace'
    `, [organizationId, status, error]);

    // The result as `data` (200, as before, whether or not it finished). A
    // sync that did not finish keeps Google's words in the module's sync
    // status above; the reply carries fixed text.
    const { error: _syncError, ...counts } = syncResult as typeof syncResult & { error?: string };
    return ok(res, syncResult.success ? counts : { ...counts, error: 'The sync did not finish. The module sync status records why.' });
  } catch (error: any) {
    logger.error('Failed to sync Google Workspace', orgOf(req));

    // Update sync status to error (the module's own record of why)
    try {
      await db.query(`
        UPDATE organization_modules om
        SET sync_status = 'error',
            sync_error = $2,
            updated_at = NOW()
        FROM modules m
        WHERE om.module_id = m.id
          AND om.organization_id = $1
          AND m.slug = 'google_workspace'
      `, [req.user?.organizationId, error?.message]);
    } catch {
      logger.error('Failed to record the sync failure', orgOf(req));
    }

    return serverError(res, 'Sync failed');
  }
});

/**
 * GET /api/v1/modules/google-workspace/users
 * Get synced Google Workspace users
 */
router.get('/google-workspace/users', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const q = readListQuery(req, res);
    if (!q) return;
    const { search } = req.query;

    let query = `
      SELECT
        id,
        google_id,
        email,
        given_name,
        family_name,
        full_name,
        is_admin,
        is_suspended,
        org_unit_path,
        department,
        job_title_name,
        last_login_time,
        creation_time,
        last_sync_at
      FROM gw_synced_users
      WHERE organization_id = $1
    `;
    const params: any[] = [organizationId];

    if (search) {
      query += ` AND (email ILIKE $${params.length + 1} OR full_name ILIKE $${params.length + 1})`;
      params.push(`%${search}%`);
    }

    query += ` ORDER BY full_name ASC, id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(q.limit + 1, q.offset);

    const result = await db.query(query, params);

    return listReply(res, result.rows, q);
  } catch {
    logger.error('Failed to get Google Workspace users', orgOf(req));
    return serverError(res, 'Failed to retrieve users');
  }
});

export default router;