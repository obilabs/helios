import { requirePermission } from '../middleware/require-permission.js';
import { guardKnownTarget } from '../lib/account-guard.js';
import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { microsoftGraphService } from '../services/microsoft-graph.service.js';
import { microsoftSyncService } from '../services/microsoft-sync.service.js';
import { syncSettingsNeedSaving, SYNC_SETTINGS_NEED_SAVING, SYNC_SETTINGS_NEED_SAVING_CODE } from '../lib/sync-settings.js';
import { migrationPlanService } from '../services/migration/migration-plan.service.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { db } from '../database/connection.js';
import { AUDIT_REFUSAL, beginAudit } from '../lib/audited-change.js';
import { AuditActions } from '../services/security-audit.service.js';
import { addGroupMember, deleteGroup, peopleByMicrosoftId, removeGroupMember, requestActor, requestContext } from '../lib/group-members.js';
import { disconnectPlatform, MICROSOFT_DISCONNECTED } from '../lib/directory-link.js';
import { logger } from '../utils/logger.js';
import { badRequest, fail, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { PLATFORM_LICENSE_COLUMNS } from '../lib/platform-licenses.js';

/**
 * Microsoft 365: the connection, Helios's copy of the tenant's users, groups
 * and licences, group and licence changes, and the Microsoft 365 to Google
 * migration plan.
 *
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`,
 * `{ data, next_cursor }` for the three lists, and
 * `{ error: { code, message, details? } }`. The codes:
 *
 *   400 no_organization      the session has no organization
 *   400 validation_failed    a field is missing; `details.fields` names it
 *   400 not_configured       Microsoft 365 is not connected
 *   400 connection_failed    Microsoft refused the credentials (the reason for people)
 *   400 group_not_manageable a group kind app-only Graph cannot manage
 *   404 not_found            no such user or group in Helios's copy
 *   500 internal_error       fixed text; nothing Microsoft or the database said
 *
 * Errors from Microsoft Graph and from stored credentials are never logged
 * or sent: the log names the organization only.
 */
const router = Router();

// All Microsoft routes require authentication
router.use(authenticateToken);

/** 400 `no_organization`. */
const noOrganization = (res: Response): Response =>
  fail(res, 400, 'no_organization', 'Organization ID not found');

/** 400 `validation_failed`: the rule as the message, the field in `details.fields`. */
const invalid = (res: Response, field: string, message: string): Response =>
  fail(res, 400, 'validation_failed', message, { fields: [{ field, message }] });

/** 400 `not_configured`. */
const notConfigured = (res: Response): Response =>
  fail(res, 400, 'not_configured', 'Microsoft 365 not configured');

/** The organization of a failed call, for the log line (never the error). */
const orgOf = (req: Request) => ({ organizationId: req.user?.organizationId });

/**
 * @openapi
 * /microsoft/status:
 *   get:
 *     summary: Get Microsoft 365 connection status
 *     description: Returns the current configuration and sync status for Microsoft 365 integration.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { isConfigured, isActive, syncStatus, lastSyncAt, syncError, stats } }`"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     isConfigured:
 *                       type: boolean
 *                     isActive:
 *                       type: boolean
 *                     syncStatus:
 *                       type: string
 *                     lastSyncAt:
 *                       type: string
 *                       format: date-time
 *                     stats:
 *                       type: object
 *                       properties:
 *                         users:
 *                           type: integer
 *                         groups:
 *                           type: integer
 *                         licenses:
 *                           type: integer
 *       400:
 *         description: "No organization on the session (`no_organization`)"
 */
router.get('/status', requirePermission('settings:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const status = await microsoftSyncService.getSyncStatus(organizationId);
    ok(res, status);
  } catch {
    logger.error('Failed to get Microsoft status', orgOf(req));
    serverError(res, 'Failed to get Microsoft 365 status');
  }
});

/** The names the Microsoft tenant ID had in these bodies; answered with the new one, not "missing". */
const RETIRED_TENANT_NAMES = ['tenantId', 'tenant_id']; // vocabulary-allow: the retired names, quoted to refuse them

/** Answers 400 when a credentials body still uses a retired name; true when it did. */
function refusedTenantName(req: Request, res: Response): boolean {
  const retired = RETIRED_TENANT_NAMES.find((name) => req.body?.[name] !== undefined);
  if (retired) badRequest(res, `${retired} is no longer accepted; use microsoft_tenant_id.`);
  return retired !== undefined;
}

/**
 * @openapi
 * /microsoft/connect:
 *   post:
 *     summary: Connect Microsoft 365
 *     description: Store Microsoft 365 credentials and test the connection.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - microsoft_tenant_id
 *               - clientId
 *               - clientSecret
 *             properties:
 *               microsoft_tenant_id:
 *                 type: string
 *                 description: Microsoft's Directory (tenant) ID
 *               clientId:
 *                 type: string
 *                 description: Application (Client) ID
 *               clientSecret:
 *                 type: string
 *                 description: Client Secret
 *     responses:
 *       200:
 *         description: "Connected and the first sync started: `{ data: { connected: true, details } }`"
 *       400:
 *         description: "A credential is missing (`validation_failed`) or Microsoft refused them (`connection_failed`, the reason for people in `error.message`)"
 *       500:
 *         description: "The credentials were not stored (`internal_error`)"
 */
router.post('/connect', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { microsoft_tenant_id: microsoftTenantId, clientId, clientSecret } = req.body;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    if (refusedTenantName(req, res)) return;

    // Validate required fields
    if (!microsoftTenantId || !clientId || !clientSecret) {
      invalid(res, 'credentials', 'Tenant ID, Client ID, and Client Secret are required');
      return;
    }

    // Test the connection first
    const testResult = await microsoftGraphService.testConnection({
      microsoftTenantId,
      clientId,
      clientSecret,
    });

    if (!testResult.success) {
      fail(res, 400, 'connection_failed', testResult.message || 'Microsoft 365 refused the connection.');
      return;
    }

    // Store the credentials
    const storeResult = await microsoftGraphService.storeCredentials(
      organizationId,
      { microsoftTenantId, clientId, clientSecret },
      userId
    );

    if (!storeResult.success) {
      serverError(res, 'The Microsoft 365 credentials could not be saved.');
      return;
    }

    // Trigger initial sync
    microsoftSyncService.syncAll(organizationId).catch(() => {
      logger.error('Initial Microsoft sync failed', { organizationId });
    });

    ok(res, { connected: true, details: testResult.details });
  } catch {
    logger.error('Failed to connect Microsoft 365', orgOf(req));
    serverError(res, 'Failed to connect Microsoft 365');
  }
});

/**
 * @openapi
 * /microsoft/test:
 *   post:
 *     summary: Test Microsoft 365 credentials
 *     description: Test the provided credentials without saving them.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - microsoft_tenant_id
 *               - clientId
 *               - clientSecret
 *             properties:
 *               microsoft_tenant_id:
 *                 type: string
 *               clientId:
 *                 type: string
 *               clientSecret:
 *                 type: string
 *     responses:
 *       200:
 *         description: "`{ data: { message, details } }`"
 *       400:
 *         description: "A credential is missing (`validation_failed`) or Microsoft refused them (`connection_failed`)"
 */
router.post('/test', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { microsoft_tenant_id: microsoftTenantId, clientId, clientSecret } = req.body;

    if (refusedTenantName(req, res)) return;
    if (!microsoftTenantId || !clientId || !clientSecret) {
      invalid(res, 'credentials', 'Tenant ID, Client ID, and Client Secret are required');
      return;
    }

    const result = await microsoftGraphService.testConnection({
      microsoftTenantId,
      clientId,
      clientSecret,
    });

    if (result.success) {
      ok(res, { message: result.message, details: result.details });
    } else {
      fail(res, 400, 'connection_failed', result.message || 'Microsoft 365 refused the connection.');
    }
  } catch {
    logger.error('Microsoft test failed', orgOf(req));
    serverError(res, 'Connection test failed');
  }
});

/**
 * @openapi
 * /microsoft/sync:
 *   post:
 *     summary: Trigger Microsoft 365 sync
 *     description: Manually trigger a sync of users, groups, and licenses from Microsoft 365. Answers at once; the sync runs in the background.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { started: true } }`"
 *       409:
 *         description: "The sync settings have to be saved again first (`sync_settings_need_saving`)"
 */
router.post('/sync', requirePermission('sync:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    if (await syncSettingsNeedSaving(organizationId)) {
      fail(res, 409, SYNC_SETTINGS_NEED_SAVING_CODE, SYNC_SETTINGS_NEED_SAVING);
      return;
    }

    // Start sync in background
    microsoftSyncService.syncAll(organizationId).then((result) => {
      if (!result.success) {
        logger.error('Microsoft sync failed', { organizationId });
      }
    });

    ok(res, { started: true });
  } catch {
    logger.error('Failed to start Microsoft sync', orgOf(req));
    serverError(res, 'Failed to start sync');
  }
});

/**
 * @openapi
 * /microsoft/disconnect:
 *   delete:
 *     summary: Disconnect Microsoft 365
 *     description: Remove Microsoft 365 credentials and disable the integration. People who came only from Microsoft 365 and have no Helios account are deleted (restored on reconnect).
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: { disconnected: true } }`"
 */
router.delete('/disconnect', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const result = await microsoftGraphService.removeCredentials(organizationId);

    if (result.success) {
      // Every Microsoft 365 platform account is removed. People who came only
      // from Microsoft 365 and have no Helios account are deleted; a reconnect
      // brings them back by their Microsoft id.
      const disconnected = await disconnectPlatform(organizationId, 'microsoft_365', req.user?.userId ?? null, MICROSOFT_DISCONNECTED);
      logger.info('Microsoft 365 disconnected', { organizationId, ...disconnected });
      ok(res, { disconnected: true });
    } else {
      serverError(res, 'Failed to disconnect Microsoft 365');
    }
  } catch {
    logger.error('Failed to disconnect Microsoft 365', orgOf(req));
    serverError(res, 'Failed to disconnect Microsoft 365');
  }
});

// =====================================================
// USER MANAGEMENT ENDPOINTS
// =====================================================

/**
 * @openapi
 * /microsoft/users:
 *   get:
 *     summary: List synced Microsoft users
 *     description: Users synced from Microsoft Entra ID, by display name.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`), or no organization (`no_organization`)"
 */
router.get('/users', requirePermission('people:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const result = await db.query(
      `SELECT id, ms_id, upn, display_name, given_name, surname, email,
              job_title_name, department, office_location, company_name,
              mobile_phone, business_phones, is_account_enabled, is_admin,
              assigned_licenses, last_sync_at
       FROM ms_synced_users
       WHERE organization_id = $1
       ORDER BY display_name, id
       LIMIT $2 OFFSET $3`,
      [organizationId, q.limit + 1, q.offset]
    );

    listReply(res, result.rows, q);
  } catch {
    logger.error('Failed to list Microsoft users', orgOf(req));
    serverError(res, 'Failed to list users');
  }
});

/**
 * @openapi
 * /microsoft/users/{id}:
 *   get:
 *     summary: Get a single Microsoft user
 *     description: Returns details for a specific Microsoft user by internal ID.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: user }`"
 *       404:
 *         description: "User not found (`not_found`)"
 */
router.get('/users/:id', requirePermission('people:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { id } = req.params;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const result = await db.query(
      `SELECT id, ms_id, upn, display_name, given_name, surname, email,
              job_title_name, department, office_location, company_name,
              mobile_phone, business_phones, is_account_enabled, is_admin,
              assigned_licenses, raw_data, last_sync_at
       FROM ms_synced_users
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, id]
    );

    if (result.rows.length === 0) {
      notFound(res, 'User not found');
      return;
    }

    ok(res, result.rows[0]);
  } catch {
    logger.error('Failed to get Microsoft user', orgOf(req));
    serverError(res, 'Failed to get user');
  }
});

// =====================================================
// GROUP MANAGEMENT ENDPOINTS
// =====================================================

/**
 * @openapi
 * /microsoft/groups:
 *   get:
 *     summary: List synced Microsoft groups
 *     description: Groups synced from Microsoft Entra ID, by display name.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`), or no organization (`no_organization`)"
 */
router.get('/groups', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const result = await db.query(
      `SELECT id, ms_id, display_name, description, mail,
              mail_enabled, security_enabled, group_types, member_count, last_sync_at
       FROM ms_synced_groups
       WHERE organization_id = $1
       ORDER BY display_name, id
       LIMIT $2 OFFSET $3`,
      [organizationId, q.limit + 1, q.offset]
    );

    listReply(res, result.rows, q);
  } catch {
    logger.error('Failed to list Microsoft groups', orgOf(req));
    serverError(res, 'Failed to list groups');
  }
});

/**
 * @openapi
 * /microsoft/groups/{id}:
 *   get:
 *     summary: Get a single Microsoft group
 *     description: Returns details for a specific Microsoft group including members.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: { ...group, members: [...] } }`"
 *       404:
 *         description: "Group not found (`not_found`)"
 */
router.get('/groups/:id', requirePermission('groups:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { id } = req.params;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const groupResult = await db.query(
      `SELECT id, ms_id, display_name, description, mail,
              mail_enabled, security_enabled, group_types, member_count, raw_data, last_sync_at
       FROM ms_synced_groups
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, id]
    );

    if (groupResult.rows.length === 0) {
      notFound(res, 'Group not found');
      return;
    }

    // Get members
    const membersResult = await db.query(
      `SELECT u.id, u.display_name, u.email, u.job_title_name
       FROM ms_group_memberships m
       JOIN ms_synced_users u ON m.user_id = u.id
       WHERE m.group_id = $1
       ORDER BY u.display_name`,
      [id]
    );

    ok(res, {
      ...groupResult.rows[0],
      members: membersResult.rows,
    });
  } catch {
    logger.error('Failed to get Microsoft group', orgOf(req));
    serverError(res, 'Failed to get group');
  }
});

// =====================================================
// GROUP WRITE ENDPOINTS (create / update / delete / membership)
// =====================================================

/**
 * App-only Graph (Group.ReadWrite.All) can fully manage pure security groups and
 * Unified/M365 groups. It CANNOT manage: mail-enabled security / distribution
 * groups (need Exchange Online), dynamic-membership groups (need Entra ID P1 +
 * membershipRule), or role-assignable groups (need RoleManagement.ReadWrite.
 * Directory). Refuse those up front with a clear message rather than letting
 * Graph reject them — or, worse, silently "succeed" — which is the exact
 * silent-failure mode to avoid. Returns an error message, or null when OK.
 */
function unmanageableM365GroupReason(body: any): string | null {
  const groupTypes: string[] = Array.isArray(body?.groupTypes) ? body.groupTypes : [];
  if (groupTypes.includes('DynamicMembership')) {
    return 'Dynamic-membership groups require Entra ID P1 and a membershipRule, and cannot be managed with the app-only Graph permissions Helios holds.';
  }
  if (body?.isAssignableToRole === true) {
    return 'Role-assignable groups require RoleManagement.ReadWrite.Directory, which Helios is not consented for.';
  }
  if (body?.mailEnabled === true && !groupTypes.includes('Unified')) {
    return 'Distribution lists and mail-enabled security groups require Exchange Online and cannot be managed with app-only Graph permissions.';
  }
  return null;
}

/**
 * POST /microsoft/groups — create a security or Unified/M365 group.
 * 200 `{ data: group }` (the group Microsoft created). 400 `validation_failed`,
 * `group_not_manageable` or `not_configured`.
 */
router.post('/groups', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) { noOrganization(res); return; }
    const { displayName, description, mailNickname, securityEnabled, mailEnabled } = req.body || {};
    if (!displayName) { invalid(res, 'displayName', 'displayName is required'); return; }
    const reason = unmanageableM365GroupReason(req.body);
    if (reason) { fail(res, 400, 'group_not_manageable', reason); return; }
    const initialized = await microsoftGraphService.initialize(organizationId);
    if (!initialized) { notConfigured(res); return; }

    const created: any = await microsoftGraphService.createGroup({ displayName, description, mailNickname, securityEnabled, mailEnabled });

    try {
      if (created?.id) {
        await db.query(
          `INSERT INTO ms_synced_groups (organization_id, ms_id, display_name, description, mail, mail_enabled, security_enabled, group_types, raw_data, member_count, last_sync_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,NOW())
           ON CONFLICT (organization_id, ms_id) DO UPDATE SET
             display_name = EXCLUDED.display_name, description = EXCLUDED.description,
             mail = EXCLUDED.mail, mail_enabled = EXCLUDED.mail_enabled,
             security_enabled = EXCLUDED.security_enabled, group_types = EXCLUDED.group_types,
             raw_data = EXCLUDED.raw_data, last_sync_at = NOW()`,
          [organizationId, created.id, created.displayName || displayName, created.description ?? description ?? null,
            created.mail ?? null, created.mailEnabled ?? !!mailEnabled, created.securityEnabled ?? (securityEnabled ?? true),
            JSON.stringify(created.groupTypes || []), JSON.stringify(created)]
        );
      }
    } catch { logger.warn('Group created in M365 but local mirror upsert failed', { organizationId }); }

    ok(res, created);
  } catch {
    logger.error('Failed to create Microsoft group', orgOf(req));
    serverError(res, 'Microsoft 365 did not create the group.');
  }
});

/** PATCH /microsoft/groups/:id — update group metadata (displayName/description/mailNickname). `{ data: { updated: true, id } }`. */
router.patch('/groups/:id', requirePermission('groups:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { id } = req.params;
    if (!organizationId) { noOrganization(res); return; }
    const g = await db.query('SELECT id, ms_id FROM ms_synced_groups WHERE organization_id = $1 AND id = $2', [organizationId, id]);
    if (g.rows.length === 0) { notFound(res, 'Group not found'); return; }
    const initialized = await microsoftGraphService.initialize(organizationId);
    if (!initialized) { notConfigured(res); return; }

    const { displayName, description, mailNickname } = req.body || {};
    const updates: { displayName?: string; description?: string; mailNickname?: string } = {};
    if (displayName !== undefined) updates.displayName = displayName;
    if (description !== undefined) updates.description = description;
    if (mailNickname !== undefined) updates.mailNickname = mailNickname;
    if (Object.keys(updates).length === 0) { invalid(res, 'body', 'No updatable fields provided'); return; }

    await microsoftGraphService.updateGroup(g.rows[0].ms_id, updates);
    try {
      await db.query(
        'UPDATE ms_synced_groups SET display_name = COALESCE($3, display_name), description = COALESCE($4, description), last_sync_at = NOW() WHERE organization_id = $1 AND id = $2',
        [organizationId, id, displayName ?? null, description ?? null]
      );
    } catch { logger.warn('Group updated in M365 but local mirror update failed', { organizationId }); }

    ok(res, { updated: true, id });
  } catch {
    logger.error('Failed to update Microsoft group', orgOf(req));
    serverError(res, 'Microsoft 365 did not update the group.');
  }
});

/** DELETE /microsoft/groups/:id — delete a group (memberships cascade in the mirror). `{ data: { deleted: true, id } }`. */
router.delete('/groups/:id', requirePermission('groups:delete'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { id } = req.params;
    if (!organizationId) { noOrganization(res); return; }
    const g = await db.query('SELECT id, ms_id FROM ms_synced_groups WHERE organization_id = $1 AND id = $2', [organizationId, id]);
    if (g.rows.length === 0) { notFound(res, 'Group not found'); return; }
    const initialized = await microsoftGraphService.initialize(organizationId);
    if (!initialized) { notConfigured(res); return; }

    await microsoftGraphService.deleteGroup(g.rows[0].ms_id);
    try {
      await db.query('DELETE FROM ms_synced_groups WHERE organization_id = $1 AND id = $2', [organizationId, id]);
      const core = await heliosGroupFor(organizationId, g.rows[0].ms_id);
      if (core) await deleteGroup({ groupId: core, actorId: requestActor(req), context: requestContext(req) });
    } catch { logger.warn('Group deleted in M365 but local mirror delete failed', { organizationId }); }

    ok(res, { deleted: true, id });
  } catch {
    logger.error('Failed to delete Microsoft group', orgOf(req));
    serverError(res, 'Microsoft 365 did not delete the group.');
  }
});

/** Helios's group (core groups) for a Microsoft 365 group id, or null. */
async function heliosGroupFor(organizationId: string, msGroupId: string): Promise<string | null> {
  const r = await db.query(
    `SELECT id FROM groups WHERE organization_id = $1 AND external_source = 'microsoft_365' AND external_id = $2`,
    [organizationId, msGroupId]
  );
  return r.rows[0]?.id ?? null;
}

/**
 * Follow a member change Microsoft accepted in Helios's group, as a synced
 * member, through the audited member functions. True when the function
 * changed a row (and wrote the audit row); false when Helios does not have
 * the group or the person yet (the next sync brings them) or nothing
 * changed.
 */
async function mirrorMicrosoftMember(
  req: Request, organizationId: string, msGroupId: string, msUserId: string, change: 'add' | 'remove',
): Promise<boolean> {
  const groupId = await heliosGroupFor(organizationId, msGroupId);
  const personId = (await peopleByMicrosoftId(organizationId, [msUserId])).get(msUserId);
  if (!groupId || !personId) return false;
  if (change === 'add') {
    return addGroupMember({ groupId, personId, actorId: requestActor(req), source: 'synced', context: requestContext(req) });
  }
  return removeGroupMember({ groupId, personId, actorId: requestActor(req), context: requestContext(req) });
}

/**
 * A member change through the Microsoft group routes: the request is
 * recorded first (refused when it cannot be), then Microsoft, then the
 * mirror and Helios's group. Every change Microsoft accepts has an outcome
 * row: the member function's when it changed Helios's group, otherwise one
 * here. Answers `{ data: { added|removed: true, groupId, userId } }`.
 */
async function changeMicrosoftMember(req: Request, res: Response, change: 'add' | 'remove', userId: string): Promise<void> {
  const organizationId = req.user?.organizationId;
  const { id } = req.params;
  if (!organizationId) { noOrganization(res); return; }
  if (!userId) { invalid(res, 'userId', 'userId is required'); return; }
  const g = await db.query('SELECT id, ms_id, display_name FROM ms_synced_groups WHERE organization_id = $1 AND id = $2', [organizationId, id]);
  if (g.rows.length === 0) { notFound(res, 'Group not found'); return; }
  const u = await db.query('SELECT id, ms_id, upn FROM ms_synced_users WHERE organization_id = $1 AND id = $2', [organizationId, userId]);
  if (u.rows.length === 0) { notFound(res, 'User not found'); return; }
  const initialized = await microsoftGraphService.initialize(organizationId);
  if (!initialized) { notConfigured(res); return; }

  const heliosGroup = await heliosGroupFor(organizationId, g.rows[0].ms_id);
  const audit = await beginAudit(req, {
    action: change === 'add' ? AuditActions.GROUP_MEMBER_ADD : AuditActions.GROUP_MEMBER_REMOVE,
    targetType: 'group',
    targetId: heliosGroup ?? undefined,
    targetIdentifier: `${g.rows[0].display_name || g.rows[0].ms_id}, member ${u.rows[0].upn || u.rows[0].ms_id}`,
    changesBefore: { microsoftGroup: g.rows[0].ms_id, microsoftUser: u.rows[0].ms_id },
  });
  if (!audit) { serverError(res, AUDIT_REFUSAL); return; }

  try {
    if (change === 'add') await microsoftGraphService.addGroupMember(g.rows[0].ms_id, u.rows[0].ms_id);
    else await microsoftGraphService.removeGroupMember(g.rows[0].ms_id, u.rows[0].ms_id);
  } catch (error: any) {
    await audit.done('failure', { errorMessage: error?.message || 'Microsoft 365 did not accept the change' });
    throw error;
  }

  const changed = change === 'add' ? { added: true, groupId: id, userId } : { removed: true, groupId: id, userId };
  let wrote = false;
  try {
    if (change === 'add') {
      await db.query(
        'INSERT INTO ms_group_memberships (organization_id, group_id, user_id) VALUES ($1, $2, $3) ON CONFLICT (group_id, user_id) DO NOTHING',
        [organizationId, g.rows[0].id, u.rows[0].id]
      );
    } else {
      await db.query('DELETE FROM ms_group_memberships WHERE group_id = $1 AND user_id = $2', [g.rows[0].id, u.rows[0].id]);
    }
    await db.query('UPDATE ms_synced_groups SET member_count = (SELECT COUNT(*) FROM ms_group_memberships WHERE group_id = $1) WHERE id = $1', [g.rows[0].id]);
    wrote = await mirrorMicrosoftMember(req, organizationId, g.rows[0].ms_id, u.rows[0].ms_id, change);
  } catch {
    logger.warn('Member changed in M365 but not in Helios; the next sync brings it', { organizationId });
    await audit.done('partial', { errorMessage: 'Changed in Microsoft 365; Helios\'s copy follows at the next sync' });
    ok(res, changed);
    return;
  }
  if (!wrote) {
    await audit.done('success', { changesAfter: { heliosCopy: heliosGroup ? 'unchanged' : 'group not in Helios yet' } });
  }
  ok(res, changed);
}

/** POST /microsoft/groups/:id/members { userId } — add a member. */
router.post('/groups/:id/members', requirePermission('groups:write'), guardKnownTarget((r) => r.body?.userId), async (req: Request, res: Response): Promise<void> => {
  try {
    await changeMicrosoftMember(req, res, 'add', req.body?.userId);
  } catch {
    logger.error('Failed to add Microsoft group member', orgOf(req));
    if (!res.headersSent) serverError(res, 'Microsoft 365 did not add the member.');
  }
});

/** DELETE /microsoft/groups/:id/members/:userId — remove a member (groups:delete, as on the Groups page). */
router.delete('/groups/:id/members/:userId', requirePermission('groups:delete'), guardKnownTarget((r) => r.params.userId), async (req: Request, res: Response): Promise<void> => {
  try {
    await changeMicrosoftMember(req, res, 'remove', req.params.userId);
  } catch {
    logger.error('Failed to remove Microsoft group member', orgOf(req));
    if (!res.headersSent) serverError(res, 'Microsoft 365 did not remove the member.');
  }
});

// =====================================================
// LICENSE MANAGEMENT ENDPOINTS
// =====================================================

/**
 * @openapi
 * /microsoft/licenses:
 *   get:
 *     summary: List available Microsoft licenses
 *     description: The licences the Microsoft 365 tenant reports (Helios's copy, written by the sync), by name. Each row has the PlatformLicense fields.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`), or no organization (`no_organization`)"
 */
router.get('/licenses', requirePermission('platform_licenses:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const result = await db.query(
      `SELECT ${PLATFORM_LICENSE_COLUMNS}
       FROM platform_licenses
       WHERE organization_id = $1 AND source = 'microsoft_365'
       ORDER BY name, id
       LIMIT $2 OFFSET $3`,
      [organizationId, q.limit + 1, q.offset]
    );

    listReply(res, result.rows, q);
  } catch {
    logger.error('Failed to list Microsoft licenses', orgOf(req));
    serverError(res, 'Failed to list licenses');
  }
});

/**
 * @openapi
 * /microsoft/users/{id}/licenses:
 *   get:
 *     summary: Get user's licenses
 *     description: The licenses assigned to a specific user.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: [{ id, external_id, sku_code, name }], next_cursor }` (`external_id` is the Microsoft skuId); takes `limit` and `cursor`"
 *       404:
 *         description: "User not found (`not_found`)"
 */
router.get('/users/:id/licenses', requirePermission('platform_licenses:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { id } = req.params;

    if (!organizationId) {
      noOrganization(res);
      return;
    }
    const q = readListQuery(req, res);
    if (!q) return;

    // Get user's assigned licenses from synced data
    const userResult = await db.query(
      `SELECT assigned_licenses FROM ms_synced_users WHERE organization_id = $1 AND id = $2`,
      [organizationId, id]
    );

    if (userResult.rows.length === 0) {
      notFound(res, 'User not found');
      return;
    }

    const assignedLicenses = userResult.rows[0].assigned_licenses || [];

    // Get license details
    const skuIds = assignedLicenses.map((l: any) => l.skuId);
    let licenses: any[] = [];

    if (skuIds.length > 0) {
      const licensesResult = await db.query(
        `SELECT id, external_id, sku_code, name
         FROM platform_licenses
         WHERE organization_id = $1 AND source = 'microsoft_365' AND external_id = ANY($2::text[])
         ORDER BY name, id
         LIMIT $3 OFFSET $4`,
        [organizationId, skuIds, q.limit + 1, q.offset]
      );
      licenses = licensesResult.rows;
    }

    listReply(res, licenses, q);
  } catch {
    logger.error('Failed to get user licenses', orgOf(req));
    serverError(res, 'Failed to get user licenses');
  }
});

/**
 * @openapi
 * /microsoft/users/{id}/licenses:
 *   post:
 *     summary: Assign licenses to a user
 *     description: Assigns one or more licenses to a Microsoft user.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - skuIds
 *             properties:
 *               skuIds:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       200:
 *         description: "`{ data: { assigned: true, userId, skuIds } }`"
 *       400:
 *         description: "No SKU given (`validation_failed`) or Microsoft 365 not connected (`not_configured`)"
 *       404:
 *         description: "User not found (`not_found`)"
 */
router.post('/users/:id/licenses', requirePermission('platform_licenses:write'), guardKnownTarget((r) => r.params.id), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { id } = req.params;
    const { skuIds } = req.body;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    if (!skuIds || !Array.isArray(skuIds) || skuIds.length === 0) {
      invalid(res, 'skuIds', 'At least one SKU ID is required');
      return;
    }

    // Get the user's MS ID
    const userResult = await db.query(
      `SELECT ms_id FROM ms_synced_users WHERE organization_id = $1 AND id = $2`,
      [organizationId, id]
    );

    if (userResult.rows.length === 0) {
      notFound(res, 'User not found');
      return;
    }

    // Initialize the Graph service
    const initialized = await microsoftGraphService.initialize(organizationId);
    if (!initialized) {
      notConfigured(res);
      return;
    }

    // Assign the licenses
    await microsoftGraphService.assignLicense(userResult.rows[0].ms_id, skuIds);

    ok(res, { assigned: true, userId: id, skuIds });
  } catch {
    logger.error('Failed to assign licenses', orgOf(req));
    serverError(res, 'Microsoft 365 did not assign the licenses.');
  }
});

/**
 * @openapi
 * /microsoft/users/{id}/licenses/{skuId}:
 *   delete:
 *     summary: Remove a license from a user
 *     description: Removes a specific license from a Microsoft user.
 *     tags: [Microsoft 365]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: skuId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: { removed: true, userId, skuId } }`"
 *       400:
 *         description: "Microsoft 365 not connected (`not_configured`)"
 *       404:
 *         description: "User not found (`not_found`)"
 */
router.delete('/users/:id/licenses/:skuId', requirePermission('platform_licenses:write'), guardKnownTarget((r) => r.params.id), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const { id, skuId } = req.params;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    // Get the user's MS ID
    const userResult = await db.query(
      `SELECT ms_id FROM ms_synced_users WHERE organization_id = $1 AND id = $2`,
      [organizationId, id]
    );

    if (userResult.rows.length === 0) {
      notFound(res, 'User not found');
      return;
    }

    // Initialize the Graph service
    const initialized = await microsoftGraphService.initialize(organizationId);
    if (!initialized) {
      notConfigured(res);
      return;
    }

    // Remove the license
    await microsoftGraphService.removeLicense(userResult.rows[0].ms_id, [skuId]);

    ok(res, { removed: true, userId: id, skuId });
  } catch {
    logger.error('Failed to remove license', orgOf(req));
    serverError(res, 'Microsoft 365 did not remove the license.');
  }
});

/**
 * GET /microsoft/migration/plan
 * The saved M365->Google migration plan (or a freshly generated default),
 * mapping each M365 user to a chosen Google destination. Read-only; execution
 * stays out-of-band until the migration scopes + destination are in place.
 * `{ data: { plan, validation } }`.
 */
router.get('/migration/plan', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }
    const plan =
      (await migrationPlanService.loadPlan(organizationId)) ??
      (await migrationPlanService.generateDefaultPlan(organizationId));
    ok(res, { plan, validation: migrationPlanService.validatePlan(plan) });
  } catch {
    logger.error('Failed to load migration plan', orgOf(req));
    serverError(res, 'Failed to load migration plan');
  }
});

/**
 * PUT /microsoft/migration/plan
 * Persist an edited plan — destination overrides, including migrating source X
 * into a DIFFERENT Google account Y. Returns validation (unmapped targets and
 * destinations that do not yet exist and must be created + licensed first).
 * `{ data: { plan, validation } }`; 400 `validation_failed` for a bad plan.
 */
router.put('/migration/plan', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }
    const plan = req.body?.plan;
    if (!plan || plan.organizationId !== organizationId || !Array.isArray(plan.targets)) {
      invalid(res, 'plan', 'A plan with a matching organizationId and targets[] is required');
      return;
    }
    // Existence of each chosen destination is re-derived server-side (client
    // flags are not trusted), then persisted.
    const reconciled = await migrationPlanService.reconcileExistence(plan);
    await migrationPlanService.savePlan(reconciled);
    ok(res, {
      plan: reconciled,
      validation: migrationPlanService.validatePlan(reconciled),
    });
  } catch {
    logger.error('Failed to save migration plan', orgOf(req));
    serverError(res, 'Failed to save migration plan');
  }
});

/**
 * GET /microsoft/migration/plan/csv
 * The source->destination mapping as CSV for Google's native Data Migration
 * import (READY targets only — both accounts must already exist).
 */
router.get('/migration/plan/csv', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }
    const plan =
      (await migrationPlanService.loadPlan(organizationId)) ??
      (await migrationPlanService.generateDefaultPlan(organizationId));
    const csv = migrationPlanService.toGoogleMigrationCsv(plan);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="m365-google-migration-mapping.csv"');
    res.status(200).send(csv);
  } catch {
    logger.error('Failed to export migration plan CSV', orgOf(req));
    serverError(res, 'Failed to export migration plan CSV');
  }
});

/**
 * GET /microsoft/migration/plan/scope-csv[?header=...]
 * SOURCE-ONLY CSV for import steps that take a scope list (e.g. Google's OneDrive
 * import "Step 2: Set data import scope"). READY targets only. The mapping step
 * (OneDrive Step 3) uses /plan/csv, whose columns already match Google's sample.
 */
router.get('/migration/plan/scope-csv', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }
    const header = typeof req.query.header === 'string' && req.query.header.trim()
      ? req.query.header.trim()
      : 'Source OneDrive User';
    const plan =
      (await migrationPlanService.loadPlan(organizationId)) ??
      (await migrationPlanService.generateDefaultPlan(organizationId));
    const csv = migrationPlanService.toGoogleScopeCsv(plan, header);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="m365-google-migration-scope.csv"');
    res.status(200).send(csv);
  } catch {
    logger.error('Failed to export migration scope CSV', orgOf(req));
    serverError(res, 'Failed to export migration scope CSV');
  }
});

/**
 * POST /microsoft/migration/provision[?execute=true]
 * Provision the Google DESTINATIONS the migration plan needs — Google's native
 * importer never creates accounts. Dry-run unless ?execute=true. Honors each
 * target's destinationType (mailbox / delegated licensed mailbox / Google Group).
 * Requires the destination domain to already be added to the Google workspace.
 * `{ data: result }`.
 */
router.post('/migration/provision', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }
    const execute = req.query.execute === 'true';
    const result = await migrationPlanService.provisionMigrationDestinations(organizationId, execute);
    ok(res, result);
  } catch {
    logger.error('Failed to provision migration destinations', orgOf(req));
    serverError(res, 'Failed to provision migration destinations');
  }
});

/**
 * GET /microsoft/migration/status[?days=N][&maxPages=N]
 * Read-only migration progress from Google's `data_migration` audit stream
 * (Reports API). Google's cross-cloud transfer is console-triggered — there is no
 * start API — so this surfaces the transfer's progress (setup + per-object events
 * + failures) inside Helios. Uses the admin.reports.audit.readonly scope Helios
 * already holds. Window defaults to 7 days (1–60).
 *
 * The service pages through the whole window so counts reflect the TRUE totals
 * (not a single 1000-event page), bounded by `maxPages` (default 30, 1–100) to
 * cap quota/latency; when the cap is hit `summary.truncated` is set. The response
 * also carries per-item `failures` detail and a per-user/per-execution `byTarget`
 * breakdown. `{ data: { ...activity, windowDays } }`.
 */
router.get('/migration/status', requirePermission('admin:full'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      noOrganization(res);
      return;
    }
    // Default to the widest window the route allows. It was 7 days, which hid a real
    // migration: on the obilabs.dev trial the 7-day view said "no activity" while 30 days
    // held 8,540 events and one unresolved failure. A migration is not a daily event, so a
    // short default mostly produces a confident empty state that is wrong. maxPages still
    // bounds the cost, and a truncated result says so.
    const days = Math.min(Math.max(parseInt(String(req.query.days ?? '60'), 10) || 60, 1), 60);
    const endTime = new Date();
    const startTime = new Date(endTime.getTime() - days * 24 * 60 * 60 * 1000);
    // Optional ops override for very large migrations; service clamps to 1–100.
    const maxPages = req.query.maxPages !== undefined
      ? parseInt(String(req.query.maxPages), 10) || undefined
      : undefined;
    const result = await googleWorkspaceService.fetchDataMigrationActivity(organizationId, { startTime, endTime, maxPages });
    // Echo the window so the page can say what it actually searched instead of hard-coding it.
    ok(res, { ...result, windowDays: days });
  } catch {
    logger.error('Failed to fetch migration status', orgOf(req));
    serverError(res, 'Failed to fetch migration status');
  }
});

export default router;
