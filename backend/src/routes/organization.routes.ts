import { requirePermission } from '../middleware/require-permission.js';
import { guardTarget } from '../lib/account-guard.js';
import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { db } from '../database/connection.js';
import { addGroupMember, requestActor, requestContext } from '../lib/group-members.js';
import { logger } from '../utils/logger.js';
import { startSessionAfterSetup } from '../lib/setup-sign-in.js';
import { googleAsCaller } from '../lib/in-process-request.js';
import { directoryView } from '../lib/directory-view.js';
import { authenticateToken, optionalAuth } from '../middleware/auth.js';
import { ADMIN_ROLES, sessionHolds } from '../utils/roles.js';
import { setupTokenStore, presentedSetupToken } from '../services/setup-token.service.js';
import { PasswordSetupService } from '../services/password-setup.service.js';
import { queuedReasonText, type EmailOutcome } from '../services/email-queue.service.js';
import { syncScheduler } from '../services/sync-scheduler.service.js';
import { orgPolicyService } from '../services/org-policy.service.js';
import { userSnapshotService } from '../services/user-snapshot.service.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { microsoftGraphService, chooseUpnDomain } from '../services/microsoft-graph.service.js';
import { activityTracker } from '../services/activity-tracker.service.js';
import { securityAudit, AuditActions } from '../services/security-audit.service.js';
import { auditRequestId, beginAudit, closeAuditOnFinish, AUDIT_REFUSAL } from '../lib/audited-change.js';
import { changeMailDelegation } from '../lib/mail-delegation.js';
import {
  successResponse,
  errorResponse,
  notFoundResponse,
  validationErrorResponse
} from '../utils/response.js';
import { ErrorCode } from '../types/error-codes.js';

import { cacheService } from '../services/cache.service.js';
import { loadSyncSettings, saveSyncSettings, validateSyncSettingsPatch, resolveDeletionAction, SyncSettingsError } from '../lib/sync-settings.js';
import { fieldDriftService } from '../services/field-drift.service.js';
import { ACCOUNT_PURPOSE_LABELS, isAccountPurpose } from '../lib/account-purpose.js';
import { isEmailFormat } from '../utils/email-format.js';
import { explainLicenceRefusal } from '../lib/google-licence-errors.js';
import { storeInitialPassword } from '../lib/initial-password-store.js';
import { googleSetupRemainingMs, isGoogleSetupRefusal, waitForGoogleSetup } from '../lib/google-setup.js';
import { endSessions, forgetRequestAccess } from '../lib/session-gate.js';
import {
  createPerson, updatePerson, deletePerson, restorePerson, PersonWriteError,
  upsertPlatformAccount, unlinkPlatformAccount, setPlatformState,
} from '../lib/person-store.js';
import {
  createAccount, setPassword, bootstrapOwner, grantRole, revokeRole,
  suspendAccount, reinstateAccount, isBlocked, settleNewAccount,
} from '../lib/accounts.js';
import { cancelUnusedSetupLinks } from '../lib/setup-link.js';
import { syncBuiltInRoles, setBuiltInRole } from '../lib/role-store.js';
import { GRANTABLE_BUILT_IN_ROLES, type BuiltInRoleName } from '../lib/roles.js';
import { checkTarget, checkPlatformRelink } from '../lib/account-guard.js';
import { restoreOrgUnit } from '../lib/restore-org-unit.js';
import { safeErrorFields } from '../lib/safe-error-fields.js';

const router = Router();

/** "Set active" on a blocked account: the block is lifted only on purpose. */
const BLOCKED_MESSAGE = 'This account is blocked. Unblock it to make it active (send unblock: true).';

/**
 * Any successful write to the user directory invalidates the views derived from it.
 * One hook instead of a call in every create/delete/status/restore handler, so a
 * handler added later cannot forget it. Registered before the routes; it reads the
 * organization only when the response finishes, after authentication has run.
 */
router.use('/users', (req, res, next) => {
  if (req.method !== 'GET') {
    res.on('finish', () => {
      const organizationId = req.user?.organizationId;
      if (res.statusCode < 400 && organizationId) {
        cacheService.invalidateDirectory(organizationId).catch((): void => undefined);
      }
    });
  }
  next();
});

/**
 * Roles that carry admin privileges — the canonical list in utils/roles.ts.
 *
 * PRINCIPLE ("Admin is bootstrapped once, then only granted — never self-served"):
 * - Account creation NEVER sets one of these roles from client input.
 * - The ONLY paths to a privileged role are the one-time bootstrap
 *   (POST /organization/setup) and the admin-gated, audited elevation route
 *   (POST /organization/admins/promote/:userId).
 */
const PRIVILEGED_ROLES = ADMIN_ROLES;

/**
 * Takes administrator access away: the admin role, and the owner role when the
 * account holds it (core refuses removing the last owner).
 */
async function removeAdministrator(accountId: string): Promise<void> {
  await revokeRole(accountId, 'admin');
  const owner = await db.query(
    `SELECT 1 FROM account_roles ar JOIN roles r ON r.id = ar.role_id
      WHERE ar.account_id = $1 AND r.is_built_in AND r.name = 'owner'`,
    [accountId]
  );
  if (owner.rows.length > 0) await revokeRole(accountId, 'owner');
}

/**
 * @openapi
 * /organization/setup/status:
 *   get:
 *     summary: Check setup status
 *     description: Check if the organization has been set up with at least one admin user.
 *     tags: [Organization]
 *     responses:
 *       200:
 *         description: Setup status information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     isSetupComplete:
 *                       type: boolean
 *                       description: True if organization and admin exist
 *                     hasOrganization:
 *                       type: boolean
 *                     hasAdmin:
 *                       type: boolean
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/setup/status', async (req: Request, res: Response) => {
  try {
    // Check if any organization exists
    const orgResult = await db.query('SELECT COUNT(*) as count FROM organizations');
    const orgCount = parseInt(orgResult.rows[0].count);

    // Check if any admin exists
    const adminResult = await db.query("SELECT COUNT(*) as count FROM person_directory WHERE role = 'admin'");
    const adminCount = parseInt(adminResult.rows[0].count);

    successResponse(res, {
      isSetupComplete: orgCount > 0 && adminCount > 0,
      hasOrganization: orgCount > 0,
      hasAdmin: adminCount > 0
    });
  } catch (error) {
    logger.error('Failed to check setup status', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to check setup status');
  }
});

/**
 * @openapi
 * /organization/setup:
 *   post:
 *     summary: Initial organization setup
 *     description: |
 *       Create the organization and initial admin account.
 *       Can only be called once - returns 409 if organization already exists.
 *     tags: [Organization]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [organizationName, organizationDomain, adminEmail, adminPassword, adminFirstName, adminLastName]
 *             properties:
 *               organizationName:
 *                 type: string
 *                 example: Acme Corp
 *               organizationDomain:
 *                 type: string
 *                 example: acme.com
 *               adminEmail:
 *                 type: string
 *                 format: email
 *                 example: admin@acme.com
 *               adminPassword:
 *                 type: string
 *                 format: password
 *                 minLength: 8
 *               adminFirstName:
 *                 type: string
 *               adminLastName:
 *                 type: string
 *     responses:
 *       200:
 *         description: Organization created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                 data:
 *                   type: object
 *                   properties:
 *                     organization:
 *                       type: object
 *                     admin:
 *                       type: object
 *                     signedIn:
 *                       type: boolean
 *                       description: True when the response also set the new administrator's session cookie
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       409:
 *         description: Organization already exists
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.post('/setup', async (req: Request, res: Response) => {
  try {
    const {
      organizationName,
      organizationDomain,
      adminEmail,
      adminPassword,
      adminFirstName,
      adminLastName
    } = req.body;

    // Closed for good once an organization exists (checked before the token so
    // an installed system always answers 409, token or not).
    const alreadySetUp = await db.query('SELECT id FROM organizations LIMIT 1');
    if (alreadySetUp.rows.length > 0) {
      return errorResponse(res, ErrorCode.CONFLICT, 'Organization already exists');
    }

    // One-time setup token (services/setup-token.service.ts): printed to the
    // backend log at boot. Header X-Helios-Setup-Token or body `setupToken`.
    if (!setupTokenStore.verify(presentedSetupToken(req.headers, req.body))) {
      return errorResponse(
        res,
        ErrorCode.FORBIDDEN,
        'A valid setup token is required. Find it in the backend logs: ' +
          "docker compose logs backend | grep 'setup token'"
      );
    }

    // Validate input
    if (!organizationName || !organizationDomain || !adminEmail || !adminPassword || !adminFirstName || !adminLastName) {
      return validationErrorResponse(res, [{ message: 'All fields are required' }]);
    }

    // PRINCIPLE: "Admin is bootstrapped once, then only granted — never self-served."
    // This is the ONLY code path that creates an admin account directly. Once
    // an organization (and its bootstrap admin) exists, this endpoint is
    // permanently closed (409 below — idempotent-closed). Break-glass
    // recovery happens server-side ONLY (the admin password reset command,
    // lib/admin-password-reset.ts, or direct operator database access),
    // never by re-opening a public page.
    const existingOrg = await db.query('SELECT id FROM organizations LIMIT 1');
    if (existingOrg.rows.length > 0) {
      return errorResponse(res, ErrorCode.CONFLICT, 'Organization already exists');
    }

    // Check if admin already exists
    const existingAdmin = await db.query('SELECT id FROM accounts WHERE lower(email) = lower($1)', [adminEmail]);
    if (existingAdmin.rows.length > 0) {
      return errorResponse(res, ErrorCode.CONFLICT, 'Admin user already exists');
    }

    // One transaction: the organization, its first person, their account,
    // password and the one bootstrap owner grant are made together or not at all.
    const setup: { organization: any; admin: any } | null = await db.inTransaction(async () => {
      // Two setups at once: the second waits here, then sees the first.
      await db.query(`SELECT pg_advisory_xact_lock(hashtext('helios.organization_setup'))`);
      const already = await db.query('SELECT id FROM organizations LIMIT 1');
      if (already.rows.length > 0) return null;

      const orgResult = await db.query(
        `INSERT INTO organizations (name, domain)
         VALUES ($1, $2)
         RETURNING id, name, domain`,
        [organizationName, organizationDomain]
      );
      const organization = orgResult.rows[0];
      await db.query(
        `INSERT INTO helios_organization_details (organization_id) VALUES ($1)
         ON CONFLICT (organization_id) DO NOTHING`,
        [organization.id]
      );
      // Default custom labels (the organization insert no longer seeds them).
      await db.query('SELECT seed_default_labels($1)', [organization.id]);

      const personId = await createPerson({
        organization_id: organization.id,
        person_type: 'staff',
        first_name: adminFirstName,
        last_name: adminLastName,
        email: adminEmail,
      });
      await createAccount({
        personId,
        organizationId: organization.id,
        email: adminEmail,
        status: 'active',
        emailVerified: true,
      });
      await setPassword(personId, adminPassword);
      // The built-in roles get their permissions before the owner is made.
      await syncBuiltInRoles(db, organization.id);
      await bootstrapOwner(personId, organization.id);

      await db.query(
        'UPDATE organizations SET setup_completed_at = now() WHERE id = $1',
        [organization.id]
      );

      // Create default organization settings
      await db.query(
        `INSERT INTO organization_settings (organization_id, key, value)
         VALUES ($1, 'google_workspace_enabled', 'false')`,
        [organization.id]
      );
      await db.query(
        `INSERT INTO organization_settings (organization_id, key, value)
         VALUES ($1, 'microsoft_365_enabled', 'false')`,
        [organization.id]
      );

      // Insert default modules (use underscores to match existing seeded modules)
      // Skip if modules already exist from migrations/seeds
      const modules = [
        { name: 'Google Workspace', slug: 'google_workspace', description: 'Sync users and groups from Google Workspace' },
        { name: 'Microsoft 365', slug: 'microsoft_365', description: 'Sync users and groups from Microsoft 365' },
        { name: 'User Management', slug: 'user_management', description: 'Manage organization users' },
        { name: 'Audit Logs', slug: 'audit_logs', description: 'Track all system activities' }
      ];

      for (const module of modules) {
        await db.query(
          `INSERT INTO modules (name, slug, description, version, config_schema)
           VALUES ($1, $2, $3, '1.0.0', '{}')
           ON CONFLICT (name) DO NOTHING`,
          [module.name, module.slug, module.description]
        );
      }

      const admin = {
        id: personId,
        email: adminEmail,
        first_name: adminFirstName,
        last_name: adminLastName,
        role: 'admin',
      };
      return { organization, admin };
    });
    if (!setup) {
      return errorResponse(res, ErrorCode.CONFLICT, 'Organization already exists');
    }
    const { organization, admin } = setup;

    // Sign in with Google on: Google as a sign-in provider for the new
    // organization's domain (new accounts of that domain sign in with Google;
    // the setup owner keeps the password just chosen).
    // Loaded here, not at the top: the sign-in library is only needed by setup.
    const { googleSignInActive } = await import('../lib/auth.js');
    if (googleSignInActive()) {
      try {
        const { ensureGoogleProvider } = await import('../lib/sign-in.js');
        await ensureGoogleProvider(organization.id);
      } catch (error: any) {
        logger.warn('Setup completed but Google sign-in could not be prepared', { error: error?.message });
      }
    }

    // Setup is done: the one-time token must never work again.
    setupTokenStore.destroy();

    // Setup ends signed in, by the session cookie (the one sign-in path). If
    // the session cannot be started the organization still exists: the
    // admin signs in on the sign-in page with the password just chosen.
    let signedIn = false;
    try {
      signedIn = await startSessionAfterSetup(req, res, adminEmail, adminPassword);
    } catch (error: any) {
      logger.warn('Setup completed but the first session could not be started', { error: error?.message });
    }

    logger.info('Organization setup completed', {
      organizationId: organization.id,
      adminId: admin.id
    });

    // Log organization setup to security audit
    // Note: The database triggers will also log user.create and organizations.create,
    // but this provides the "setup complete" context with IP/user-agent
    await securityAudit.log({
      action: 'setup.complete',
      actionCategory: 'admin',
      // The first owner, whose account setup has just made (setup token holder).
      actorType: 'account',
      actorId: admin.id,
      actorEmail: adminEmail,
      context: { caller: 'setup' },
      actorIp: req.ip || undefined,
      actorUserAgent: req.get('User-Agent'),
      targetType: 'organization',
      targetId: organization.id,
      targetIdentifier: organization.name,
      organizationId: organization.id,
      requestId: req.requestId,
      outcome: 'success',
      changesAfter: {
        organizationName: organization.name,
        domain: organization.domain,
        adminEmail: admin.email,
        adminName: `${admin.first_name} ${admin.last_name}`
      }
    });

    successResponse(res, {
      message: 'Organization setup completed successfully',
      organization: {
        id: organization.id,
        name: organization.name,
        domain: organization.domain
      },
      admin: {
        id: admin.id,
        email: admin.email,
        firstName: admin.first_name,
        lastName: admin.last_name,
        role: admin.role
      },
      signedIn
    });
  } catch (error) {
    logger.error('Failed to setup organization', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to setup organization');
  }
});

/**
 * @openapi
 * /organization/current:
 *   get:
 *     summary: Get current organization
 *     description: Get details of the current organization.
 *     tags: [Organization]
 *     responses:
 *       200:
 *         description: Organization details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   $ref: '#/components/schemas/Organization'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/current', optionalAuth, async (req: Request, res: Response) => {
  try {
    // Signed in: the session's own organization record.
    // Anonymous: the login page shows the organization name before anyone has
    // a session, so return ONLY the display name — no id, domain or dates.
    const organizationId = req.user?.organizationId;
    if (organizationId) {
      const result = await db.query(
        `SELECT id, name, domain, (setup_completed_at IS NOT NULL) AS is_setup_complete, created_at
         FROM organizations
         WHERE id = $1`,
        [organizationId]
      );
      if (result.rows.length === 0) {
        return notFoundResponse(res, 'Organization');
      }
      return successResponse(res, result.rows[0]);
    }

    const result = await db.query('SELECT name FROM organizations ORDER BY created_at ASC LIMIT 1');

    if (result.rows.length === 0) {
      return notFoundResponse(res, 'Organization');
    }

    successResponse(res, { name: result.rows[0].name });
  } catch (error) {
    logger.error('Failed to get organization', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get organization');
  }
});

// Update organization settings
router.put('/settings', requirePermission('organization:write'), async (req: Request, res: Response) => {
  try {
    const { name, domain } = req.body;

    // Validate input
    if (!name && !domain) {
      return validationErrorResponse(res, [{ field: 'name', message: 'At least one field (name or domain) is required' }]);
    }

    // Build update query dynamically
    const updates: string[] = [];
    const values: any[] = [];
    let paramIndex = 1;

    if (name) {
      updates.push(`name = $${paramIndex++}`);
      values.push(name);
    }
    if (domain) {
      updates.push(`domain = $${paramIndex++}`);
      values.push(domain);
    }

    const result = await db.query(
      `UPDATE organizations
       SET ${updates.join(', ')}, updated_at = NOW()
       WHERE id = $${paramIndex}
       RETURNING id, name, domain, updated_at`,
      [...values, req.user!.organizationId]
    );

    if (result.rows.length === 0) {
      return notFoundResponse(res, 'Organization');
    }

    logger.info('Organization settings updated', { name, domain });
    successResponse(res, result.rows[0]);
  } catch (error) {
    logger.error('Failed to update organization settings', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to update organization settings');
  }
});

/**
 * GET /api/v1/organization/field-drift
 * Open differences between Helios and Google for owned profile fields.
 */
router.get('/field-drift', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return res.status(401).json({ success: false, error: 'Organization ID not found' });
    return res.json({ success: true, data: await fieldDriftService.listOpen(organizationId) });
  } catch (error: any) {
    logger.error('Failed to list field differences', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to list field differences' });
  }
});

/**
 * POST /api/v1/organization/field-drift/:id/resolve  { keep: 'helios' | 'google' }
 * Keep one side. Keeping Helios writes Helios's value to Google (merged, nothing else
 * touched); keeping Google copies Google's value into Helios. A refusal is an error,
 * not a silent success.
 */
router.post('/field-drift/:id/resolve', requirePermission('people:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const adminId = req.user?.userId;
    if (!organizationId || !adminId) return res.status(401).json({ success: false, error: 'Not authenticated' });
    const keep = req.body?.keep;
    if (keep !== 'helios' && keep !== 'google') {
      return res.status(400).json({ success: false, error: "keep must be 'helios' or 'google'" });
    }
    // The target rule for the person the difference is about.
    const drift = await db.query(
      'SELECT user_id FROM user_field_drift WHERE id = $1 AND organization_id = $2',
      [req.params.id, organizationId],
    );
    if (drift.rows[0]?.user_id) {
      const d = await checkTarget(adminId, String(drift.rows[0].user_id));
      if (!d.ok && d.status !== 404) return res.status(d.status ?? 403).json({ success: false, code: d.code, error: d.error });
    }
    await fieldDriftService.resolve(organizationId, req.params.id, keep, adminId);
    return res.json({ success: true, message: keep === 'google' ? 'Kept the Google value' : 'Sent the Helios value to Google' });
  } catch (error: any) {
    logger.warn('Could not resolve a field difference', { error: error.message });
    return res.status(409).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/v1/organization/sync-settings
 * The saved directory sync settings, merged over defaults. There was no GET at all:
 * the Advanced page could only ever show its built-in defaults.
 */
router.get('/sync-settings', requirePermission('sync:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return res.status(401).json({ success: false, error: 'Organization ID not found' });
    const settings = await loadSyncSettings(organizationId);
    return res.json({ success: true, data: settings });
  } catch (error: any) {
    logger.error('Failed to load sync settings', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to load sync settings' });
  }
});

/**
 * PUT /api/v1/organization/sync-settings
 * Admin only (it was open to any signed-in user). Validates, stores under the
 * key/value table's `sync_settings` key, and reschedules immediately so the change
 * takes effect now rather than at the next server restart.
 */
router.put('/sync-settings', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return res.status(401).json({ success: false, error: 'Organization ID not found' });
    let patch;
    try {
      patch = validateSyncSettingsPatch(req.body);
    } catch (e: any) {
      return res.status(400).json({ success: false, error: e.message });
    }
    const saved = await saveSyncSettings(organizationId, patch);
    await syncScheduler.scheduleFromSettings(organizationId);
    logger.info('Sync settings updated', { organizationId, ...saved });
    return res.json({ success: true, data: saved, message: 'Sync settings saved' });
  } catch (error: any) {
    logger.error('Failed to save sync settings', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to save sync settings' });
  }
});

// Get all users for the organization
router.get('/users', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    // Get organizationId from authenticated user or query parameter (fallback to database)
    let organizationId = req.user?.organizationId || req.query.organizationId;

    // Get status filter from query params (active, staged, deleted, suspended, all)
    const statusFilter = (req.query.status as string)?.toLowerCase() || 'all';

    // Get user type filter from query params (staff, guest, contact)
    const userType = req.query.userType as string;

    // Get includeDeleted flag for counting purposes
    const includeDeleted = req.query.includeDeleted === 'true';

    // Get guest filter from query params (deprecated - use userType instead)
    const guestOnly = req.query.guestOnly === 'true';

    // Get platform filter from query params (local, google_workspace, microsoft_365, all)
    const platformFilter = (req.query.platform as string)?.toLowerCase() || 'all';

    // If no organizationId, get the only organization (single-organization)
    if (!organizationId) {
      const orgResult = await db.query('SELECT id FROM organizations LIMIT 1');
      if (orgResult.rows.length > 0) {
        organizationId = orgResult.rows[0].id;
      } else {
        return notFoundResponse(res, 'Organization');
      }
    }

    logger.info('Fetching users for organization', { organizationId, statusFilter, platformFilter, guestOnly, includeDeleted });

    // Check if Google Workspace is enabled
    const moduleCheckResult = await db.query(`
      SELECT om.is_enabled
      FROM organization_modules om
      JOIN modules m ON m.id = om.module_id
      WHERE om.organization_id = $1 AND m.slug = 'google_workspace'
    `, [organizationId]);

    const googleWorkspaceEnabled = moduleCheckResult.rows.length > 0 && moduleCheckResult.rows[0].is_enabled;

    let users = [];
    const userEmailMap = new Map(); // Track users by email to avoid duplicates

    // Build status filter condition (using 'status' column, not 'user_status')
    let statusCondition = '';
    if (includeDeleted) {
      // When includeDeleted is true, don't filter by deletion status at all
      statusCondition = '';
    } else if (statusFilter === 'active') {
      statusCondition = "AND ou.status = 'active'";
    } else if (statusFilter === 'pending' || statusFilter === 'staged') {
      // Must match normalizeUserStatus() in frontend/src/hooks/queries/useUsers.ts.
      // It matched only the literal 'staged', but people invited by email link are
      // stored as 'invited', so the Staged tab counted 2 and listed none.
      statusCondition = "AND ou.status IN ('staged', 'invited', 'pending')";
    } else if (statusFilter === 'suspended') {
      statusCondition = "AND ou.status = 'suspended'";
    } else if (statusFilter === 'deleted') {
      statusCondition = "AND ou.status = 'deleted'";
    } else {
      // 'all' means all non-deleted users by default (excludes soft-deleted)
      statusCondition = "AND (ou.status IS NULL OR ou.status != 'deleted')";
    }

    // Values bound below; conditions reference them by position.
    const listParams: any[] = [organizationId];

    // Add user type filter condition
    if (userType) {
      // Map 'guests' to 'guest' for frontend compatibility
      const dbUserType = userType === 'guests' ? 'guest' : userType === 'contacts' ? 'contact' : userType;
      if (dbUserType === 'staff') {
        // The Staff tab represents internal humans, which includes locally-created
        // (Helios-native) accounts stored as user_type='local'. Without this they
        // are unreachable anywhere in the admin Users page.
        statusCondition += " AND ou.user_type IN ('staff','local')";
      } else {
        // Bound, not interpolated: this value comes straight from the query string.
        listParams.push(dbUserType);
        statusCondition += ` AND ou.user_type = $${listParams.length}`;
      }
    } else if (guestOnly) {
      // Fallback to old guest filter for backwards compatibility
      statusCondition += " AND ou.is_guest = true";
    }

    // Add platform filter condition
    if (platformFilter === 'local') {
      // Local-only users have no platform IDs
      statusCondition += " AND ou.google_workspace_id IS NULL AND ou.microsoft_365_id IS NULL";
    } else if (platformFilter === 'google_workspace') {
      statusCondition += " AND ou.google_workspace_id IS NOT NULL";
    } else if (platformFilter === 'microsoft_365') {
      statusCondition += " AND ou.microsoft_365_id IS NOT NULL";
    }
    // 'all' means no platform filter

    // Account purpose: ?purpose=person keeps shared mailboxes, service and resource
    // accounts out (the manager picker uses it); any other valid value lists only those.
    const purposeFilter = req.query.purpose;
    if (purposeFilter !== undefined) {
      if (!isAccountPurpose(purposeFilter)) {
        return res.status(400).json({ success: false, error: `purpose must be one of: ${Object.keys(ACCOUNT_PURPOSE_LABELS).join(', ')}` });
      }
      listParams.push(purposeFilter);
      statusCondition += ` AND ou.account_purpose = $${listParams.length}`;
    }

    // Free-text search (email / first / last name). The group member picker and
    // other callers sent ?search= all along; the server ignored it (2026-09-08).
    const search = String(req.query.search || '').trim();
    let searchCondition = '';
    if (search) {
      listParams.push(`%${search}%`);
      searchCondition = `AND (ou.email ILIKE $${listParams.length} OR ou.first_name ILIKE $${listParams.length} OR ou.last_name ILIKE $${listParams.length} OR (ou.first_name || ' ' || ou.last_name) ILIKE $${listParams.length})`;
    }

    // Always fetch local organization users first
    logger.info('Fetching users from local database');
    const localUsersResult = await db.query(`
      SELECT
        ou.id,
        ou.email,
        ou.first_name as "firstName",
        ou.last_name as "lastName",
        ou.role,
        ou.role_names AS "roleNames",
        ou.is_active as "isActive",
        ou.status as "userStatus",
        ou.is_guest as "isGuest",
        ou.user_type as "userType",
        ou.account_purpose as "accountPurpose",
        ou.guest_expires_at as "guestExpiresAt",
        ou.guest_invited_by as "guestInvitedBy",
        ou.guest_invited_at as "guestInvitedAt",
        ou.created_at as "createdAt",
        ou.updated_at as "updatedAt",
        ou.job_title as "jobTitle",
        ou.department,
        ou.department_id as "departmentId",
        d.name as "departmentName",
        dd.org_unit_path as "orgUnitPath",
        ou.organizational_unit as "organizationalUnit",
        ou.location,
        ou.reports_to_id as "reportingManagerId",
        ou.employee_id as "employeeId",
        ou.employee_type as "employeeType",
        ou.cost_center as "costCenter",
        ou.start_date as "startDate",
        ou.end_date as "endDate",
        ou.bio,
        ou.mobile_phone as "mobilePhone",
        ou.work_phone as "workPhone",
        ou.work_phone_extension as "workPhoneExtension",
        ou.timezone,
        ou.preferred_language as "preferredLanguage",
        ou.google_workspace_id as "googleWorkspaceId",
        ou.microsoft_365_id as "microsoft365Id",
        ou.github_username as "githubUsername",
        ou.slack_user_id as "slackUserId",
        ou.jumpcloud_user_id as "jumpcloudUserId",
        ou.associate_id as "associateId",
        ou.photo_url as "avatarUrl",
        ou.google_workspace_sync_status as "googleWorkspaceSyncStatus",
        ou.google_workspace_last_sync as "googleWorkspaceLastSync",
        ou.microsoft_365_sync_status as "microsoft365SyncStatus",
        ou.microsoft_365_last_sync as "microsoft365LastSync",
        ou.last_sign_in_at as "lastLogin"
      FROM person_directory ou
      LEFT JOIN departments d ON ou.department_id = d.id
      LEFT JOIN helios_department_details dd ON dd.department_id = d.id
      WHERE ou.organization_id = $1 ${statusCondition} ${searchCondition}
      ORDER BY ou.first_name, ou.last_name, ou.email
    `, listParams);

    // Secondary index by Google link id, so a synced cache row whose email
    // differs from the canonical directory email still resolves to the
    // SAME identity instead of spawning a duplicate directory row.
    const googleIdMap = new Map<string, any>();

    // Add local users to the map
    localUsersResult.rows.forEach((user: any) => {
      // Determine platforms based on platform IDs
      const platforms = [];
      if (user.googleWorkspaceId) platforms.push('google_workspace');
      if (user.microsoft365Id) platforms.push('microsoft_365');
      if (platforms.length === 0) platforms.push('local'); // Only local if no platform IDs

      const userData = {
        ...user,
        displayName: `${user.firstName || ''} ${user.lastName || ''}`.trim(),
        platforms: platforms,
        source: user.googleWorkspaceId ? 'google_workspace' : (user.microsoft365Id ? 'microsoft_365' : 'local')
      };
      // A person without an email (a contact) is still listed, keyed by id.
      userEmailMap.set(user.email ? user.email.toLowerCase() : `id:${user.id}`, userData);
      if (user.googleWorkspaceId) googleIdMap.set(user.googleWorkspaceId, userData);
    });

    // If Google Workspace is enabled, also fetch synced users — but only when the
    // platform filter actually includes Google. Otherwise (e.g. platform=microsoft_365
    // or =local) this merge would pull Google-cache users past the filter.
    if (googleWorkspaceEnabled && (platformFilter === 'all' || platformFilter === 'google_workspace')) {
      logger.info('Fetching users from Google Workspace cache');
      const gwUsersResult = await db.query(`
        SELECT
          id,
          google_id as external_id,
          email,
          given_name as "firstName",
          family_name as "lastName",
          full_name as "displayName",
          is_admin,
          is_suspended,
          org_unit_path,
          department,
          job_title,
          last_login_time,
          creation_time,
          last_sync_at
        FROM gw_synced_users
        WHERE organization_id = $1
        ORDER BY full_name, email
      `, [organizationId]);

      // Helper function to extract department name from OU path
      // e.g., "/Staff/Sales" -> "Sales", "/Admins" -> "Admins"
      const extractDepartmentFromOUPath = (ouPath: string | null): string | null => {
        if (!ouPath) return null;
        // Split by "/" and get the last non-empty segment
        const segments = ouPath.split('/').filter(s => s.trim());
        return segments.length > 0 ? segments[segments.length - 1] : null;
      };

      // Every person_directory row (not just the filtered page), so a cache
      // row is never emitted with the gw_synced_users id when a real identity
      // exists. Until 2026-09-08 a Google user whose org row fell outside the
      // current filter (e.g. user_type=contact on the Staff tab) came back with
      // the CACHE id, and every per-user action on that row 404'd.
      const allOrgRows = await db.query(
        `SELECT id, LOWER(email) AS email, google_workspace_id FROM person_directory WHERE organization_id = $1`,
        [organizationId]
      );
      const orgIdByEmail = new Map<string, string>();
      const orgIdByGoogleId = new Map<string, string>();
      for (const r of allOrgRows.rows) {
        orgIdByEmail.set(r.email, r.id);
        if (r.google_workspace_id) orgIdByGoogleId.set(String(r.google_workspace_id), r.id);
      }

      gwUsersResult.rows.forEach((user: any) => {
        const email = user.email.toLowerCase();
        const platforms = ['google_workspace'];
        // Use explicit department field, or extract from OU path as fallback
        const gwDepartment = user.department || extractDepartmentFromOUPath(user.org_unit_path);

        // Resolve to an existing identity by email OR by the Google link id, so
        // a linked person is never split into a second row when their cache
        // email differs from their directory email.
        const existingUser = userEmailMap.get(email) || googleIdMap.get(user.external_id);
        if (existingUser) {
          if (!existingUser.platforms.includes('google_workspace')) {
            existingUser.platforms.push('google_workspace');
            // Remove 'local' if we now have a real platform
            const localIndex = existingUser.platforms.indexOf('local');
            if (localIndex > -1) {
              existingUser.platforms.splice(localIndex, 1);
            }
          }
          existingUser.googleWorkspaceData = {
            googleId: user.external_id,
            department: gwDepartment,
            orgUnitPath: user.org_unit_path,
            jobTitle: user.job_title,
            lastLogin: user.last_login_time,
            isSuspended: user.is_suspended
          };
          // If GW shows suspended, update status (GW is authoritative for access).
          // Not for someone deleted in Helios: that turned them back into
          // "suspended" in the tab counts while the Suspended list (which leaves
          // deleted people out) showed none.
          if (user.is_suspended && existingUser.userStatus !== 'deleted') {
            existingUser.status = 'suspended';
            existingUser.isActive = false;
          }
        } else if (orgIdByEmail.has(email) || orgIdByGoogleId.has(String(user.external_id))) {
          // A real identity exists but the current filter excluded it: respect
          // the filter rather than re-adding the person under the cache id.
          return;
        } else if (statusFilter === 'all' || includeDeleted) {
          // Only add GW-only users when not filtering by a specific status
          // When filtering by active/deleted/suspended/etc, only show users
          // that match the filter from the directory
          userEmailMap.set(email, {
            id: user.id,
            email: user.email,
            firstName: user.firstName || user.email.split('@')[0],
            lastName: user.lastName || '',
            displayName: user.displayName || `${user.firstName || ''} ${user.lastName || ''}`.trim(),
            role: user.is_admin ? 'admin' : 'user',
            status: user.is_suspended ? 'suspended' : 'active',
            isActive: !user.is_suspended,
            platforms: platforms,
            department: gwDepartment,
            organizationalUnit: user.org_unit_path,
            jobTitle: user.job_title,
            lastLogin: user.last_login_time,
            createdAt: user.creation_time,
            source: 'google_workspace'
          });
        }
      });
    }

    // Convert map to array
    users = Array.from(userEmailMap.values());

    // A Google account Helios created seconds ago refuses changes for a short
    // while. Say how long is left so the page can pause them and say why.
    users = users.map((u: any) => {
      const left = googleSetupRemainingMs(u.email);
      return left > 0 ? { ...u, googleSetupRemainingMs: left } : u;
    });

    logger.info('Users fetched', {
      organizationId,
      count: users.length,
      sources: {
        local: localUsersResult.rows.length,
        googleWorkspace: googleWorkspaceEnabled ? users.filter(u => u.platforms.includes('google_workspace')).length : 0
      }
    });

    // people:read sees everything; anyone else gets directory fields only.
    const visible = sessionHolds(req.user, 'people:read') ? users : users.map((u: Record<string, unknown>) => directoryView(u));
    successResponse(res, visible, {
      total: users.length,
      source: googleWorkspaceEnabled ? 'google_workspace' : 'local'
    });
  } catch (error: any) {
    logger.error('Failed to fetch users', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to fetch users');
  }
});

/**
 * GET /api/v1/organization/users/count
 * Get count of users by user type
 */
router.get('/users/count', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    // Get organizationId from authenticated user or query parameter (fallback to database)
    let organizationId = req.user?.organizationId || req.query.organizationId;

    // Get user type filter from query params
    const userType = req.query.userType as string;

    // If no organizationId, get the only organization (single-organization)
    if (!organizationId) {
      const orgResult = await db.query('SELECT id FROM organizations LIMIT 1');
      if (orgResult.rows.length > 0) {
        organizationId = orgResult.rows[0].id;
      } else {
        return notFoundResponse(res, 'Organization');
      }
    }

    // Map frontend values to database values
    const dbUserType = userType === 'guests' ? 'guest' : userType === 'contacts' ? 'contact' : userType;

    logger.info('Fetching user count', { organizationId, userType, dbUserType });

    // Count users by type (exclude soft-deleted). Staff includes 'local'
    // (Helios-native) accounts so the count matches the Staff tab listing.
    const typeCondition = dbUserType === 'staff'
      ? "user_type IN ('staff','local')"
      : 'user_type = $2';
    const countParams = dbUserType === 'staff' ? [organizationId] : [organizationId, dbUserType];
    const result = await db.query(
      `SELECT COUNT(*) as count FROM person_directory
       WHERE organization_id = $1 AND ${typeCondition} AND status != 'deleted'`,
      countParams
    );

    const count = parseInt(result.rows[0].count) || 0;

    successResponse(res, { count });
  } catch (error: any) {
    logger.error('Failed to count users', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to count users');
  }
});

/**
 * @openapi
 * /api/v1/organization/users/export:
 *   get:
 *     summary: Export users as CSV or JSON
 *     description: Export organization users in CSV or JSON format
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: userType
 *         schema:
 *           type: string
 *           enum: [staff, guest, contact]
 *         description: Filter by user type
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [active, pending, suspended, deleted]
 *         description: Filter by status
 *       - in: query
 *         name: format
 *         schema:
 *           type: string
 *           enum: [csv, json]
 *           default: csv
 *         description: Export format
 *     responses:
 *       200:
 *         description: File download
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 *           application/json:
 *             schema:
 *               type: array
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/users/export', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    let organizationId = req.user?.organizationId;
    const userType = req.query.userType as string || 'staff';
    const status = req.query.status as string;
    const format = req.query.format as string || 'csv';

    if (!organizationId) {
      const orgResult = await db.query('SELECT id FROM organizations LIMIT 1');
      if (orgResult.rows.length > 0) {
        organizationId = orgResult.rows[0].id;
      } else {
        return notFoundResponse(res, 'Organization');
      }
    }

    // Build query. Map frontend tab values and make Staff inclusive of 'local'
    // (Helios-native) accounts, matching the Users list + count endpoints.
    const dbUserType = userType === 'guests' ? 'guest' : userType === 'contacts' ? 'contact' : userType;
    const params: any[] = [organizationId];
    let whereClause: string;
    if (dbUserType === 'staff') {
      whereClause = "WHERE organization_id = $1 AND user_type IN ('staff','local')";
    } else {
      whereClause = 'WHERE organization_id = $1 AND user_type = $2';
      params.push(dbUserType);
    }

    // The same people the Users list shows for this tab. With no status (the
    // All tab) that is everyone who is not deleted: the file used to include
    // deleted people the list does not show. Deleted people are exported only
    // from the Deleted tab.
    if (status === 'pending' || status === 'staged') {
      whereClause += " AND status IN ('staged', 'invited', 'pending')";
    } else if (status && status !== 'all') {
      const idx = params.length + 1;
      whereClause += ` AND status = $${idx}`;
      params.push(status);
    } else {
      whereClause += " AND (status IS NULL OR status != 'deleted')";
    }

    const result = await db.query(`
      SELECT
        email,
        first_name,
        last_name,
        role,
        job_title,
        department,
        location,
        employee_id,
        employee_type,
        mobile_phone,
        work_phone,
        status,
        is_active,
        google_workspace_id,
        microsoft_365_id,
        created_at,
        last_sign_in_at AS last_login
      FROM person_directory
      ${whereClause}
      ORDER BY last_name, first_name
    `, params);

    const users = result.rows;

    if (format === 'json') {
      // Return JSON
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="users-${userType}-export.json"`);
      return res.send(JSON.stringify(users, null, 2));
    } else {
      // Return CSV
      const headers = [
        'Email',
        'First Name',
        'Last Name',
        'Role',
        'Job Title',
        'Department',
        'Location',
        'Employee ID',
        'Employee Type',
        'Mobile Phone',
        'Work Phone',
        'Status',
        'Active',
        'Google Workspace ID',
        'Microsoft 365 ID',
        'Created At',
        'Last Login'
      ];

      const csvRows = [headers.join(',')];

      for (const user of users) {
        const row = [
          escapeCsvValue(user.email),
          escapeCsvValue(user.first_name),
          escapeCsvValue(user.last_name),
          escapeCsvValue(user.role),
          escapeCsvValue(user.job_title),
          escapeCsvValue(user.department),
          escapeCsvValue(user.location),
          escapeCsvValue(user.employee_id),
          escapeCsvValue(user.employee_type),
          escapeCsvValue(user.mobile_phone),
          escapeCsvValue(user.work_phone),
          escapeCsvValue(user.status),
          user.is_active ? 'Yes' : 'No',
          escapeCsvValue(user.google_workspace_id),
          escapeCsvValue(user.microsoft_365_id),
          user.created_at ? new Date(user.created_at).toISOString() : '',
          user.last_login ? new Date(user.last_login).toISOString() : ''
        ];
        csvRows.push(row.join(','));
      }

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="users-${userType}-export.csv"`);
      return res.send(csvRows.join('\n'));
    }
  } catch (error: any) {
    logger.error('Failed to export users', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to export users');
  }
});

// Helper function for CSV escaping
function escapeCsvValue(value: any): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * GET /api/v1/organization/users/stats
 * Get user statistics by role, status, and type
 */
router.get('/users/stats', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    let organizationId = req.user?.organizationId;

    if (!organizationId) {
      const orgResult = await db.query('SELECT id FROM organizations LIMIT 1');
      if (orgResult.rows.length > 0) {
        organizationId = orgResult.rows[0].id;
      } else {
        return notFoundResponse(res, 'Organization');
      }
    }

    // Counts by built-in role (an account can hold several; each counts once
    // per role it holds).
    const roleCountsResult = await db.query(`
      SELECT r AS role, COUNT(*) AS count
      FROM person_directory pd, unnest(COALESCE(pd.role_names, ARRAY[]::text[])) AS r
      WHERE pd.organization_id = $1 AND pd.is_active = true AND pd.status != 'deleted'
      GROUP BY r
    `, [organizationId]);

    // Get counts by employee type
    const employeeTypeResult = await db.query(`
      SELECT
        COALESCE(employee_type, 'Unknown') as employee_type,
        COUNT(*) as count
      FROM person_directory
      WHERE organization_id = $1 AND is_active = true AND status != 'deleted'
      GROUP BY employee_type
    `, [organizationId]);

    // Get managers count (users who have direct reports)
    const managersResult = await db.query(`
      SELECT COUNT(DISTINCT reports_to_id) as count
      FROM person_directory
      WHERE organization_id = $1
        AND reports_to_id IS NOT NULL
        AND is_active = true
        AND status != 'deleted'
    `, [organizationId]);

    // Get orphaned users count (no manager, not CEO)
    const orphansResult = await db.query(`
      SELECT COUNT(*) as count
      FROM person_directory
      WHERE organization_id = $1
        AND is_active = true
        AND status != 'deleted'
        AND reports_to_id IS NULL
        AND job_title NOT LIKE '%Chief Executive%'
        AND COALESCE(job_title, '') != 'CEO'
    `, [organizationId]);

    // Get total active users
    const totalResult = await db.query(`
      SELECT COUNT(*) as count
      FROM person_directory
      WHERE organization_id = $1 AND is_active = true AND status != 'deleted'
    `, [organizationId]);

    // Build role counts object
    const roleCounts: Record<string, number> = {};
    roleCountsResult.rows.forEach((row: any) => {
      roleCounts[row.role] = parseInt(row.count);
    });

    // Build employee type counts object
    const employeeTypeCounts: Record<string, number> = {};
    employeeTypeResult.rows.forEach((row: any) => {
      employeeTypeCounts[row.employee_type] = parseInt(row.count);
    });

    successResponse(res, {
      total: parseInt(totalResult.rows[0].count),
      byRole: Object.fromEntries(
        GRANTABLE_BUILT_IN_ROLES.map((name) => [name, roleCounts[name] || 0]),
      ),
      byEmployeeType: employeeTypeCounts,
      managers: parseInt(managersResult.rows[0].count),
      orphans: parseInt(orphansResult.rows[0].count)
    });

  } catch (error: any) {
    logger.error('Failed to get user stats', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get user stats');
  }
});

// Registered before GET /users/:userId, which would otherwise take this path.
/**
 * @openapi
 * /api/v1/organization/users/validate-delegate:
 *   get:
 *     summary: Validate a potential delegate user
 *     description: Checks if a user is valid for delegation (not suspended, archived, or pending deletion)
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *         description: Email of the potential delegate
 *     responses:
 *       200:
 *         description: Validation result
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
 *                     valid:
 *                       type: boolean
 *                     status:
 *                       type: string
 *                       enum: [valid, invalid, warning]
 *                     errors:
 *                       type: array
 *                       items:
 *                         type: string
 *                     warnings:
 *                       type: array
 *                       items:
 *                         type: string
 *                     user:
 *                       type: object
 *                       properties:
 *                         email:
 *                           type: string
 *                         name:
 *                           type: string
 *                         suspended:
 *                           type: boolean
 *                         archived:
 *                           type: boolean
 *                         existsInHelios:
 *                           type: boolean
 *       400:
 *         description: Email parameter required
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/users/validate-delegate', requirePermission('mail_delegates:write'), async (req: Request, res: Response) => {
  try {
    const { email } = req.query;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return res.status(401).json({ success: false, error: 'Organization ID not found' });
    }

    if (!email || typeof email !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'Email parameter is required'
      });
    }

    const result: {
      valid: boolean;
      status: 'valid' | 'invalid' | 'warning';
      errors: string[];
      warnings: string[];
      user?: {
        email: string;
        name: string;
        suspended: boolean;
        archived: boolean;
        existsInHelios: boolean;
      };
    } = {
      valid: true,
      status: 'valid',
      errors: [],
      warnings: []
    };

    // Try to get user from Google Workspace
    try {
      const gwResponse = await googleAsCaller(req)('GET', `admin/directory/v1/users/${encodeURIComponent(email)}`);

      if (gwResponse.status === 404) {
        result.valid = false;
        result.status = 'invalid';
        result.errors.push('User not found in Google Workspace');
        return res.json({ success: true, data: result });
      }
      if (gwResponse.status >= 400) {
        // Not an answer about the person: Google (or the proxy) refused the lookup.
        return res.status(502).json({ success: false, error: 'Could not check the user in Google Workspace' });
      }

      const gwUser: any = gwResponse.body;

      // Check if suspended
      if (gwUser.suspended) {
        result.valid = false;
        result.status = 'invalid';
        result.errors.push('Cannot delegate to a suspended user');
        return res.json({ success: true, data: result });
      }

      // Check if archived
      if (gwUser.archived) {
        result.valid = false;
        result.status = 'invalid';
        result.errors.push('Cannot delegate to an archived user');
        return res.json({ success: true, data: result });
      }

      // Check if pending deletion
      if (gwUser.deletionTime) {
        result.valid = false;
        result.status = 'invalid';
        result.errors.push('Cannot delegate to a user pending deletion');
        return res.json({ success: true, data: result });
      }

      // Check if exists in Helios
      const heliosUser = await db.query(
        'SELECT id FROM person_directory WHERE LOWER(email) = LOWER($1) AND organization_id = $2',
        [email, organizationId]
      );

      const existsInHelios = heliosUser.rows.length > 0;
      if (!existsInHelios) {
        result.status = 'warning';
        result.warnings.push('User exists in Google Workspace but is not synced to Helios');
      }

      result.user = {
        email: gwUser.primaryEmail,
        name: `${gwUser.name?.givenName || ''} ${gwUser.name?.familyName || ''}`.trim(),
        suspended: gwUser.suspended || false,
        archived: gwUser.archived || false,
        existsInHelios
      };

    } catch (error: any) {
      logger.error('Error validating delegate via Google API', { error: error.message });
      result.valid = false;
      result.status = 'invalid';
      result.errors.push('Failed to validate user in Google Workspace');
    }

    res.json({ success: true, data: result });
  } catch (error: any) {
    logger.error('Error validating delegate', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to validate delegate' });
  }
});

/**
 * GET /api/v1/organization/users/:userId
 * Get a single organization user by ID
 */
router.get('/users/:userId', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return validationErrorResponse(res, [{ field: 'organizationId', message: 'Organization ID not found' }]);
    }

    logger.info('Fetching user by ID', { userId, organizationId });

    // Fetch user from database
    const result = await db.query(`
      SELECT
        ou.id,
        ou.email,
        ou.first_name as "firstName",
        ou.last_name as "lastName",
        ou.role,
        ou.role_names AS "roleNames",
        ou.is_active as "isActive",
        ou.created_at as "createdAt",
        ou.updated_at as "updatedAt",
        ou.status as "userStatus",
        ou.job_title as "jobTitle",
        ou.professional_designations as "professionalDesignations",
        ou.pronouns,
        ou.department,
        ou.department_id as "departmentId",
        d.name as "departmentName",
        dd.org_unit_path as "orgUnitPath",
        ou.organizational_unit as "organizationalUnit",
        ou.location,
        ou.reports_to_id as "reportingManagerId",
        ou.employee_id as "employeeId",
        ou.employee_type as "employeeType",
        ou.cost_center as "costCenter",
        ou.start_date as "startDate",
        ou.end_date as "endDate",
        ou.bio,
        ou.mobile_phone as "mobilePhone",
        ou.work_phone as "workPhone",
        ou.work_phone_extension as "workPhoneExtension",
        ou.timezone,
        ou.preferred_language as "preferredLanguage",
        ou.google_workspace_id as "googleWorkspaceId",
        ou.microsoft_365_id as "microsoft365Id",
        ou.github_username as "githubUsername",
        ou.slack_user_id as "slackUserId",
        ou.jumpcloud_user_id as "jumpcloudUserId",
        ou.associate_id as "associateId",
        ou.photo_url as "avatarUrl",
        ou.google_workspace_sync_status as "googleWorkspaceSyncStatus",
        ou.google_workspace_last_sync as "googleWorkspaceLastSync",
        ou.microsoft_365_sync_status as "microsoft365SyncStatus",
        ou.microsoft_365_last_sync as "microsoft365LastSync",
        ou.last_sign_in_at as "lastLogin",
        ou.alternate_email as "alternateEmail"
      FROM person_directory ou
      LEFT JOIN departments d ON ou.department_id = d.id
      LEFT JOIN helios_department_details dd ON dd.department_id = d.id
      WHERE ou.id = $1 AND ou.organization_id = $2
    `, [userId, organizationId]);

    if (result.rows.length === 0) {
      return notFoundResponse(res, 'User');
    }

    const user = result.rows[0];
    user.displayName = `${user.firstName || ''} ${user.lastName || ''}`.trim();

    successResponse(res, user);
  } catch (error: any) {
    logger.error('Failed to fetch user', { error: error.message });
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to fetch user');
  }
});

/**
 * POST /api/v1/organization/users
 * Create a new organization user (manual account creation)
 *
 * SECURITY: admin-gated, and account creation NEVER sets a privileged role
 * from client input. To make someone an admin: create them as a regular user
 * here, then elevate via POST /organization/admins/promote/:userId
 * (separate, admin-gated, audited).
 */
router.post('/users', requirePermission(['people:write', 'passwords:write']), async (req: Request, res: Response) => {
  try {
    const {
      email,
      password,
      firstName,
      lastName,
      role,
      alternateEmail,
      passwordSetupMethod, // 'admin_set' or 'email_link'
      expiryHours,
      // Extended profile fields
      jobTitle,
      department,
      departmentId,
      organizationalUnit,
      location,
      reportingManagerId,
      employeeId,
      employeeType,
      costCenter,
      startDate,
      endDate,
      bio,
      // Contact information
      mobilePhone,
      workPhone,
      workPhoneExtension,
      timezone,
      preferredLanguage,
      // Platform integration
      googleWorkspaceId,
      microsoft365Id,
      githubUsername,
      slackUserId,
      jumpcloudUserId,
      associateId,
      // Avatar
      avatarUrl,
      // Admin type - for creating external admins (MSPs, consultants)
      isExternalAdmin,
      // Provider creation options
      createInGoogle,
      createInMicrosoft,
      // Google only: false lets the person keep the first password (default true)
      changePasswordAtNextLogin,
      // License assignment
      licenseId
    } = req.body;

    // Validate required fields
    const method = passwordSetupMethod || 'admin_set';

    if (!email || !firstName || !lastName) {
      return res.status(400).json({
        success: false,
        error: 'Email, first name, and last name are required'
      });
    }

    // If admin sets password, password is required
    // If email link method, alternate email is required
    if (method === 'admin_set' && !password) {
      return res.status(400).json({
        success: false,
        error: 'Password is required when admin sets password'
      });
    }

    if (method === 'email_link' && !alternateEmail) {
      return res.status(400).json({
        success: false,
        error: 'Alternate email is required for password setup link'
      });
    }

    // Validate email format
    if (!isEmailFormat(email)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid email format'
      });
    }

    // Validate password strength if admin is setting it
    if (method === 'admin_set' && password && password.length < 8) {
      return res.status(400).json({
        success: false,
        error: 'Password must be at least 8 characters long'
      });
    }

    // Validate alternate email format if provided
    if (alternateEmail && !isEmailFormat(alternateEmail)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid alternate email format'
      });
    }

    // Validate role.
    // SECURITY: privileged roles can never be assigned at creation — not even
    // by an admin. Admin is conferred only by the separate, audited elevation
    // route (POST /organization/admins/promote/:userId).
    const userRole = role || 'user';
    if (PRIVILEGED_ROLES.includes(userRole)) {
      return res.status(400).json({
        success: false,
        error: 'An administrator cannot be created directly. Create the account as a user, then grant administrator access in Settings > Roles & Admins.'
      });
    }

    // Linking an outside account that another person holds moves it: the
    // target rule applies to that person too.
    for (const [source, externalId] of [['google_workspace', googleWorkspaceId], ['microsoft_365', microsoft365Id]] as const) {
      if (!externalId) continue;
      const d = await checkPlatformRelink(req.user!.userId, req.user!.organizationId, source, String(externalId), null);
      if (!d.ok) return res.status(d.status ?? 403).json({ success: false, code: d.code, error: d.error });
    }
    // A new account is a member; another role is granted afterwards
    // (PUT /users/:userId/role), so a grant always has its own audit row.
    const validRoles = ['user', 'member'];
    if (!validRoles.includes(userRole)) {
      return res.status(400).json({
        success: false,
        error: 'A new account starts as a member. Grant another role after it is created.'
      });
    }

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return res.status(401).json({
        success: false,
        error: 'Organization ID not found'
      });
    }

    // Check if user already exists
    const existingUser = await db.query(
      'SELECT id FROM person_directory WHERE lower(email) = $1 AND organization_id = $2',
      [email.toLowerCase(), organizationId]
    );

    if (existingUser.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'User with this email already exists'
      });
    }

    // Google first. When the admin asks for a Google account, Helios adds the
    // person only once Google has accepted it. Until 2026-12-05 the Helios row
    // was written first and kept when Google refused (a domain Google does not
    // know, an address already taken there), which left a person in Helios only
    // although the admin had asked for both.
    //
    // How the new person will first sign in to Google: with "I will set the
    // password" Google gets that same password; otherwise a random one that is
    // kept (encrypted) so an admin can reveal it once.
    let googleWorkspaceUserId: string | null = null;
    const adminChosePassword = method === 'admin_set' && typeof password === 'string' && password.length >= 8;
    const googleFirstPassword = adminChosePassword
      ? password
      : crypto.randomBytes(16).toString('base64').slice(0, 16) + 'Aa1!';
    if (createInGoogle) {
      // The manager picked in the form is a Helios id; Google wants the
      // manager's email.
      let createManagerEmail: string | undefined;
      if (reportingManagerId) {
        const mgrRow = await db.query(
          'SELECT email FROM person_directory WHERE id = $1 AND organization_id = $2',
          [reportingManagerId, organizationId]
        );
        createManagerEmail = mgrRow.rows[0]?.email || undefined;
      }

      const phones = [
        ...(mobilePhone ? [{ type: 'mobile', value: mobilePhone }] : []),
        ...(workPhone ? [{ type: 'work', value: workPhoneExtension ? `${workPhone} ext. ${workPhoneExtension}` : workPhone }] : []),
      ];
      const gwResult = await googleWorkspaceService.createUser(organizationId, {
        email: email.toLowerCase(),
        firstName,
        lastName,
        password: googleFirstPassword,
        orgUnitPath: organizationalUnit || '/',
        jobTitle: jobTitle || undefined,
        department: department || undefined,
        managerEmail: createManagerEmail,
        changePasswordAtNextLogin: changePasswordAtNextLogin !== false,
        phones: phones.length ? phones : undefined,
        location: location || undefined,
        secondaryEmails: Array.isArray(req.body.secondaryEmails) ? req.body.secondaryEmails : undefined,
        externalIds: [
          { customType: 'github', value: githubUsername || '' },
          { customType: 'slack', value: slackUserId || '' },
          { customType: 'jumpcloud', value: jumpcloudUserId || '' },
          { customType: 'associate_id', value: associateId || '' },
        ].filter(x => x.value)
      });

      if (!gwResult.success) {
        const reason = (gwResult.error || 'unknown error').replace(/\.+$/, '');
        logger.warn('Google Workspace refused the new account; nothing created', { email: email.toLowerCase(), error: reason });
        return res.status(502).json({
          success: false,
          error: `Google Workspace refused the new account: ${reason}. Nothing was created in Helios or Google Workspace.`
        });
      }
      googleWorkspaceUserId = gwResult.userId || null;
    }

    // Determine user status: an emailed setup link leaves the account invited
    // until the person sets their password.
    const userStatus: 'active' | 'invited' = method === 'email_link' ? 'invited' : 'active';

    // The person, their Google link and their Helios account in one
    // transaction: a person is never visible without their Google link, or a
    // suspend made in that gap changes Helios only (seen 1.4 s after a Quick Add).
    let newUser: any;
    let signsInWithGoogle = false;
    try {
      newUser = await db.inTransaction(async () => {
        const personId = await createPerson({
          organization_id: organizationId,
          person_type: 'staff',
          created_by: req.user?.userId || null,
          email: email.toLowerCase(),
          first_name: firstName,
          last_name: lastName,
          ...(departmentId ? { department_id: departmentId } : { department: department || null }),
          job_title: jobTitle || null,
          location: location || null,
          cost_center: costCenter || null,
          employee_type: employeeType || 'Full Time',
          reports_to_id: reportingManagerId || null,
          employee_id: employeeId || null,
          start_date: startDate || null,
          end_date: endDate || null,
          mobile_phone: mobilePhone || null,
          work_phone: workPhone || null,
          photo_url: avatarUrl || null,
          alternate_email: alternateEmail || null,
          password_setup_method: method,
          organizational_unit: organizationalUnit || null,
          bio: bio || null,
          work_phone_extension: workPhoneExtension || null,
          timezone: timezone || 'UTC',
          preferred_language: preferredLanguage || 'en',
          github_username: githubUsername || null,
          slack_user_id: slackUserId || null,
          jumpcloud_user_id: jumpcloudUserId || null,
          associate_id: associateId || null,
        });

        const linkedGoogleId = googleWorkspaceUserId || googleWorkspaceId || null;
        if (linkedGoogleId) {
          await upsertPlatformAccount({
            organization_id: organizationId,
            source: 'google_workspace',
            external_id: String(linkedGoogleId),
            person_id: personId,
            email: email.toLowerCase(),
            sync_status: googleWorkspaceUserId ? 'synced' : null,
          });
        }
        if (microsoft365Id) {
          await upsertPlatformAccount({
            organization_id: organizationId,
            source: 'microsoft_365',
            external_id: String(microsoft365Id),
            person_id: personId,
          });
        }

        // The Helios account. D-084 (1): an admin-set password must be
        // replaced at the person's first Helios sign-in.
        await createAccount({
          personId,
          organizationId,
          email: email.toLowerCase(),
          status: userStatus,
          emailVerified: false,
          mustChangePassword: method === 'admin_set',
          createdBy: req.user?.userId || null,
        });
        // An account pinned to Google signs in with Google: active, no Helios
        // password, nothing to change, no setup link.
        const settled = await settleNewAccount(personId);
        signsInWithGoogle = settled.signsInWithGoogle;
        if (method === 'admin_set' && password && !signsInWithGoogle) {
          await setPassword(personId, password);
        }

        const created = await db.query(
          `SELECT id, email, first_name, last_name, role, is_active, alternate_email, status AS "userStatus",
                  job_title, department, department_id, location, is_external_admin, created_at
             FROM person_directory WHERE id = $1`,
          [personId]
        );
        return created.rows[0];
      });
    } catch (insertError: any) {
      if (insertError instanceof PersonWriteError && insertError.code === 'reports_to_loop') {
        return res.status(400).json({ success: false, error: insertError.message });
      }
      if (!createInGoogle) throw insertError;
      // Google already has the account: say so rather than a bare 500.
      logger.error('Created in Google Workspace but not saved in Helios', { email: email.toLowerCase(), error: insertError?.message });
      return res.status(500).json({
        success: false,
        error: `Created in Google Workspace, but Helios could not save the person (${insertError?.message || 'database error'}). The next directory sync adds them to Helios.`
      });
    }
    if (method === 'admin_set') forgetRequestAccess(newUser.id);

    // Log the user creation to security_events using activity tracker
    await activityTracker.trackUserChange(
      organizationId,
      newUser.id,
      req.user?.userId || '',
      req.user?.email || '',
      'created',
      {
        userEmail: email.toLowerCase(),
        role: userRole,
        passwordSetupMethod: method,
        createInGoogle: createInGoogle || false,
        createInMicrosoft: createInMicrosoft || false
      }
    );

    // AUDIT TRAIL: surface user creation in the compliance audit trail
    // (core's `audit_logs`). activityTracker above writes to security_events,
    // which the Audit log page does not show; this hash-chained row is.
    await securityAudit.log({
      action: AuditActions.PERSON_CREATE,
      actionCategory: 'admin',
      actorId: req.user?.userId,
      actorEmail: req.user?.email,
      actorIp: req.ip || undefined,
      actorUserAgent: req.get('User-Agent') || undefined,
      targetType: 'user',
      targetId: newUser.id,
      targetIdentifier: newUser.email,
      organizationId,
      outcome: 'success',
      // The address is the row's target name (hidden once the person is
      // erased); the details keep ids and choices only.
      changesAfter: {
        role: userRole,
        passwordSetupMethod: method,
        createInGoogle: createInGoogle || false,
        createInMicrosoft: createInMicrosoft || false,
      },
    });

    // Send password setup email if method is email_link. It goes through the
    // outgoing queue: "sent" only when the provider accepted it; "queued"
    // when it has not gone yet and the queue keeps trying.
    let emailSent = false;
    let setupEmail: EmailOutcome | null = null;
    if (method === 'email_link' && alternateEmail && !signsInWithGoogle) {
      const hours = expiryHours || 48;
      setupEmail = await PasswordSetupService.sendPasswordSetupEmail(
        newUser.id,
        organizationId,
        alternateEmail,
        hours,
        req.user?.userId
      );
      emailSent = setupEmail.state === 'sent';
    }

    logger.info('User created successfully', {
      userId: newUser.id,
      email: newUser.email,
      role: newUser.role,
      isExternalAdmin: newUser.is_external_admin,
      createdBy: req.user?.userId,
      passwordSetupMethod: method,
      emailSent: method === 'email_link' ? emailSent : null,
      providerOptions: {
        createInGoogle: createInGoogle || false,
        createInMicrosoft: createInMicrosoft || false,
        licenseId: licenseId || null
      }
    });

    // Finish what Google needs now that the Helios row exists.
    let googleLicenseAssigned = false;
    let googleLicenseError: string | null = null;
    let googlePasswordStored = false;
    if (createInGoogle) {
      if (!adminChosePassword) {
        try {
          await storeInitialPassword(organizationId, email, googleFirstPassword, req.user?.userId || null);
          googlePasswordStored = true;
        } catch (e: any) {
          logger.warn('Google first password not stored', { userId: newUser.id, error: e?.message });
        }
      }


      // Google licence chosen in the form (licence ids from /organization/licenses
      // look like gw-<productId>-<skuId>).
      if (licenseId && String(licenseId).startsWith('gw-')) {
        const parts = String(licenseId).split('-');
        const skuId = parts[parts.length - 1];
        const productId = parts.length >= 4 ? parts.slice(1, -1).join('-') : 'Google-Apps';
        // The account was created moments ago; Google may still be setting it
        // up. Wait on that one answer only (bounded), and log the wait.
        const { result: lic, waits: setupWaits, waitedMs: setupWaitedMs } = await waitForGoogleSetup(
          () => googleWorkspaceService.assignGoogleLicense(organizationId, email.toLowerCase(), skuId, productId),
          (r) => !r.success && isGoogleSetupRefusal(r.error),
        );
        if (setupWaits) logger.info('Waited for Google to finish setting up a new account before the licence', { userId: newUser.id, waitedMs: setupWaitedMs, assigned: lic.success });
        if (lic.success) {
          googleLicenseAssigned = true;
        } else {
          googleLicenseError = lic.error || 'unknown error';
          logger.warn('Google licence not assigned at create', { userId: newUser.id, skuId, error: googleLicenseError });
        }
      }

      logger.info('User created in Google Workspace and linked to Helios', {
        userId: newUser.id,
        googleWorkspaceId: googleWorkspaceUserId,
        email: email.toLowerCase()
      });
    }

    // Microsoft 365 user creation (+ optional license). Best-effort like Google:
    // the Helios user already exists, so a Graph failure only records an error.
    let microsoft365UserId: string | null = null;
    let microsoftCreationError: string | null = null;
    let microsoftLicenseAssigned = false;
    let microsoftLicenseError: string | null = null;
    let microsoftUpnNote: string | null = null;
    let upnForResponse: string | null = null;

    if (createInMicrosoft) {
      try {
        const initialized = await microsoftGraphService.initialize(organizationId);
        if (!initialized) {
          microsoftCreationError = 'Microsoft 365 not configured';
        } else {
          const localPart = email.split('@')[0];
          const emailDomain = (email.split('@')[1] || '').toLowerCase();
          // UPN must be on a VERIFIED, MANAGED tenant domain. A verified-but-
          // FEDERATED domain cannot take a cloud-created user (Graph: "SourceAnchor
          // is a required property for creation of a federated user"), so prefer
          // a managed domain and tell the admin when the email domain was not used.
          let upn = email.toLowerCase();
          try {
            const domains = await microsoftGraphService.getVerifiedDomains();
            const choice = chooseUpnDomain(emailDomain, domains);
            if (choice.domain !== emailDomain) upn = `${localPart}@${choice.domain}`;
            if (choice.reason) {
              microsoftUpnNote = choice.reason;
              logger.warn('M365 UPN domain substituted', { email, upn, reason: choice.reason });
            }
          } catch (dErr) {
            logger.warn('Could not resolve verified domains for M365 UPN; using email as UPN', { error: (dErr as Error).message });
          }

          upnForResponse = upn;
          const tempPassword = crypto.randomBytes(16).toString('base64').slice(0, 16) + 'Aa1!';
          const created: any = await microsoftGraphService.createUser({
            displayName: `${firstName} ${lastName}`.trim(),
            mailNickname: localPart,
            userPrincipalName: upn,
            password: tempPassword,
            accountEnabled: true,
            jobTitle: jobTitle || undefined,
            department: department || undefined,
          });
          microsoft365UserId = created?.id || null;

          if (microsoft365UserId) {
            // Created in our tenant, so a member (staff) from now on.
            await upsertPlatformAccount({
              organization_id: organizationId,
              source: 'microsoft_365',
              external_id: microsoft365UserId,
              person_id: newUser.id,
              email: upn,
              sync_status: 'synced',
            });
            // Mirror into ms_synced_users so group/license routes (which resolve
            // ms_synced_users.id -> ms_id) can act on the new user before the next sync.
            try {
              await db.query(
                `INSERT INTO ms_synced_users (organization_id, ms_id, upn, display_name, email, is_account_enabled, last_sync_at)
                 VALUES ($1,$2,$3,$4,$5,true,NOW())
                 ON CONFLICT (organization_id, ms_id) DO UPDATE SET
                   upn = EXCLUDED.upn, display_name = EXCLUDED.display_name, email = EXCLUDED.email, last_sync_at = NOW()`,
                [organizationId, microsoft365UserId, upn, `${firstName} ${lastName}`.trim(), email.toLowerCase()]
              );
            } catch (mirrErr) {
              logger.warn('M365 user created but ms_synced_users mirror failed', { error: (mirrErr as Error).message });
            }

            // Optional license assignment (licenseId may be an ms_licenses.id or a raw sku_id).
            if (licenseId) {
              try {
                const lic = await db.query(
                  'SELECT sku_id, available_units FROM ms_licenses WHERE organization_id = $1 AND (id::text = $2 OR sku_id = $2)',
                  [organizationId, String(licenseId)]
                );
                const skuId = lic.rows[0]?.sku_id;
                if (skuId) {
                  // Graph rejects assignLicense for a user with no usageLocation —
                  // set it from the tenant country first (best-effort).
                  try {
                    const country = await microsoftGraphService.getTenantCountry();
                    if (country) {
                      await microsoftGraphService.updateUser(microsoft365UserId, { usageLocation: country } as any);
                    }
                  } catch (locErr) {
                    logger.warn('Could not set usageLocation before license assignment', { error: (locErr as Error).message });
                  }
                  await microsoftGraphService.assignLicense(microsoft365UserId, [skuId]);
                  microsoftLicenseAssigned = true;
                } else {
                  microsoftLicenseError = 'Selected license not found for this tenant';
                }
              } catch (licErr) {
                microsoftLicenseError = (licErr as Error).message;
                logger.warn('M365 user created but license assignment failed', { error: microsoftLicenseError });
              }
            }
            logger.info('User created in Microsoft 365 and linked to Helios', { userId: newUser.id, microsoft365Id: microsoft365UserId, upn });
          } else {
            microsoftCreationError = 'Microsoft 365 create returned no id';
          }
        }
      } catch (msErr: any) {
        microsoftCreationError = msErr?.message || 'Unknown error creating Microsoft 365 user';
        logger.warn('Failed to create user in Microsoft 365', { userId: newUser.id, error: microsoftCreationError });
      }
    }

    // Group memberships chosen in the form. A Google group is changed in
    // Google first and the member recorded as synced; a Helios group locally.
    // Until 2026-09-08 the array was ignored.
    const requestedGroups: string[] = Array.isArray(req.body.groups) ? req.body.groups.filter((g: unknown) => typeof g === 'string' && g) : [];
    const groupFailures: string[] = [];
    let groupsAdded = 0;
    // Adding to groups is a groups:write change, as on the Groups page.
    const mayChangeGroups = sessionHolds(req.user, 'groups:write');
    for (const groupRef of requestedGroups) {
      if (!mayChangeGroups) { groupFailures.push(`${groupRef}: adding to groups needs the groups:write permission`); continue; }
      try {
        const gRes = await db.query(
          `SELECT id, name, email, external_source, external_id, is_system FROM groups
            WHERE organization_id = $1 AND (id::text = $2 OR LOWER(email) = LOWER($2) OR LOWER(name) = LOWER($2))
            LIMIT 1`,
          [organizationId, groupRef]
        );
        const grp = gRes.rows[0];
        if (!grp) { groupFailures.push(`${groupRef}: group not found`); continue; }
        if (grp.external_source === 'microsoft_365') { groupFailures.push(`${grp.name}: add Microsoft 365 group members from the group's page`); continue; }
        if (grp.is_system) { groupFailures.push(`${grp.name}: a system group's members are managed by Helios`); continue; }
        const googleGroup = grp.external_source === 'google_workspace' && !!grp.external_id;
        if (googleGroup) {
          if (!googleWorkspaceUserId) { groupFailures.push(`${grp.name}: the person has no Google account to add`); continue; }
          // A user created moments ago can still be unknown to the groups
          // service for a few seconds; retry a "not found" briefly before
          // calling it a failure.
          let gw = await googleWorkspaceService.addUserToGroup(organizationId, email.toLowerCase(), grp.external_id);
          for (let attempt = 1; !gw.success && attempt <= 3 && /not found|memberKey|Resource Not Found/i.test(gw.error || ''); attempt++) {
            await new Promise(r => setTimeout(r, 2000 * attempt));
            gw = await googleWorkspaceService.addUserToGroup(organizationId, email.toLowerCase(), grp.external_id);
          }
          if (!gw.success) { groupFailures.push(`${grp.name}: Google rejected the membership (${gw.error})`); continue; }
        }
        await addGroupMember({
          groupId: grp.id,
          personId: newUser.id,
          actorId: requestActor(req),
          source: googleGroup ? 'synced' : 'assigned',
          role: googleGroup ? 'member' : null,
          context: requestContext(req),
        });
        groupsAdded++;
      } catch (e: any) {
        groupFailures.push(`${groupRef}: ${e?.message || 'failed'}`);
      }
    }

    // Build response message based on what was created
    let message = 'User created successfully';
    if (createInGoogle) {
      // Reaching here means Google accepted the account (a refusal returned above).
      message = 'User created in Helios and Google Workspace';
      message += googlePasswordStored
        ? '. Their first Google password is under Show initial password in their panel (they must change it at first sign-in)'
        : method === 'admin_set'
          ? '. Google has the password you set; they must change it at first sign-in'
          : '';
      if (licenseId && String(licenseId).startsWith('gw-') && !googleLicenseAssigned) {
        message += `. Google licence NOT assigned: ${googleLicenseError || 'unknown error'}`;
      }
    }
    if (requestedGroups.length > 0) {
      message += `. Groups: ${groupsAdded}/${requestedGroups.length} added`;
      if (groupFailures.length > 0) message += ` (${groupFailures.join('; ')})`;
    }
    if (createInMicrosoft && microsoft365UserId) {
      message += (message.includes('Google Workspace') ? ' and Microsoft 365' : ' in Helios and Microsoft 365');
      if (microsoftUpnNote) message += ` (${microsoftUpnNote})`;
      if (licenseId && !microsoftLicenseAssigned) {
        message += `. Microsoft 365 license NOT assigned: ${microsoftLicenseError || 'unknown error'}`;
      }
    } else if (createInMicrosoft && microsoftCreationError) {
      message += '. Microsoft 365 creation failed: ' + microsoftCreationError;
    }

    // An invite that could not be emailed is not a successful invite: nobody will
    // ever receive the setup link. The server logged the failure; the admin saw
    // nothing. Say it in the result, and return the flag so the UI can style it.
    const setupEmailQueued = setupEmail?.state === 'queued' || setupEmail?.state === 'duplicate';
    if (signsInWithGoogle) {
      message += '. They sign in to Helios with Google';
    } else if (method === 'email_link' && setupEmailQueued) {
      const why = setupEmail?.state === 'queued' ? queuedReasonText(setupEmail) : 'an earlier one is already waiting';
      message += `. The password setup email has NOT been sent yet: ${why}. Settings > Email shows its progress`;
    } else if (method === 'email_link' && !emailSent) {
      message += '. The password setup email was NOT sent, so nobody has the setup link yet. Email delivery may not be configured (Settings), or send the link another way';
    }

    res.status(201).json({
      success: true,
      message,
      data: {
        emailSent: method === 'email_link' && !signsInWithGoogle ? emailSent : null,
        emailQueued: method === 'email_link' && !signsInWithGoogle ? setupEmailQueued : null,
        // The account signs in with Google: no Helios password or setup link.
        signsInWithGoogle,
        user: {
          id: newUser.id,
          email: newUser.email,
          firstName: newUser.first_name,
          lastName: newUser.last_name,
          role: newUser.role,
          isActive: newUser.is_active,
          isExternalAdmin: newUser.is_external_admin || false,
          createdAt: newUser.created_at,
          googleWorkspaceId: googleWorkspaceUserId
        },
        providerStatus: {
          google: createInGoogle ? {
            requested: true,
            success: true,
            userId: googleWorkspaceUserId,
            error: null
          } : null,
          microsoft: createInMicrosoft ? {
            requested: true,
            success: !!microsoft365UserId,
            userId: microsoft365UserId,
            error: microsoftCreationError,
            licenseRequested: !!licenseId,
            licenseAssigned: microsoftLicenseAssigned,
            licenseError: microsoftLicenseError,
            upn: microsoft365UserId ? upnForResponse : null,
            upnNote: microsoftUpnNote
          } : null
        }
      }
    });
  } catch (error: any) {
    logger.error('Failed to create user', { error: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      error: 'Failed to create user'
    });
  }
});

/**
 * PUT /api/v1/organization/users/:userId
 * Update an existing organization user
 *
 * SECURITY: admin-gated. This generic update route can never GRANT a
 * privileged role (use POST /organization/admins/promote/:userId), and it
 * refuses to demote or deactivate the last remaining admin.
 */
router.put('/users/:userId', requirePermission('people:write'), guardTarget('userId'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const {
      email,
      firstName,
      lastName,
      role,
      isActive,
      // Extended profile fields
      jobTitle,
      department,
      organizationalUnit,
      location,
      reportingManagerId,
      employeeId,
      employeeType,
      costCenter,
      startDate,
      endDate,
      bio,
      // Contact information
      mobilePhone,
      workPhone,
      workPhoneExtension,
      timezone,
      preferredLanguage,
      // Platform integration
      googleWorkspaceId,
      microsoft365Id,
      githubUsername,
      slackUserId,
      jumpcloudUserId,
      associateId,
      // Avatar
      avatarUrl,
      // Admin type
      isExternalAdmin
    } = req.body;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return res.status(401).json({
        success: false,
        error: 'Organization ID not found'
      });
    }

    // Check if user exists
    const existingUser = await db.query(
      'SELECT id, role, google_workspace_id, microsoft_365_id FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (existingUser.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }

    const currentRole = existingUser.rows[0].role;

    // Some fields here are more than a profile edit, and ask more than
    // people:write: whether the account is active is accounts:write; lifting
    // a block, and which Google Workspace / Microsoft 365 account is this
    // person's (it decides whose Helios account a sign-in lands in) or what
    // the account is for, are admin:full.
    const moreAsked: Array<[boolean, string]> = [
      [isActive !== undefined && isActive !== null, 'accounts:write'],
      [req.body?.unblock !== undefined, 'admin:full'],
      [googleWorkspaceId !== undefined, 'admin:full'],
      [microsoft365Id !== undefined, 'admin:full'],
      [req.body?.accountPurpose !== undefined, 'admin:full'],
    ];
    const missing = moreAsked.find(([sent, perm]) => sent && !sessionHolds(req.user, perm));
    if (missing) {
      return res.status(403).json({
        success: false, code: 'permission_denied', requiredPermission: missing[1],
        error: 'You do not have permission to change this field.',
      });
    }

    // Account purpose (person, shared mailbox, service, resource).
    const accountPurpose = req.body.accountPurpose;
    if (accountPurpose !== undefined && !isAccountPurpose(accountPurpose)) {
      return res.status(400).json({ success: false, error: `accountPurpose must be one of: ${Object.keys(ACCOUNT_PURPOSE_LABELS).join(', ')}` });
    }
    if (accountPurpose !== undefined && accountPurpose !== 'person') {
      // The purpose is kept on the person's Google Workspace / Microsoft 365 account.
      if (!existingUser.rows[0].google_workspace_id && !existingUser.rows[0].microsoft_365_id) {
        return res.status(400).json({ success: false, error: 'Only a Google Workspace or Microsoft 365 account can be marked as a shared mailbox, service or resource account.' });
      }
      // Only people belong on the org chart. Anyone reporting to this account would
      // drop off the chart with it, so they need another manager first.
      const reports = await db.query(
        `SELECT COUNT(*)::int AS n FROM person_directory
          WHERE reports_to_id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
        [userId, organizationId],
      );
      if (reports.rows[0].n > 0) {
        const n = reports.rows[0].n;
        return res.status(409).json({
          success: false,
          error: `${n} ${n === 1 ? 'person reports' : 'people report'} to this account. Give them another manager before marking it as a ${ACCOUNT_PURPOSE_LABELS[accountPurpose as keyof typeof ACCOUNT_PURPOSE_LABELS].toLowerCase()}.`,
        });
      }
    }

    // SECURITY: elevation to a privileged role is NOT allowed through this
    // generic update route. It happens only via the separate, admin-gated,
    // audited route POST /organization/admins/promote/:userId.
    // (Echoing back the target's current role is allowed so profile edits of
    // existing admins don't break.)
    if (role && PRIVILEGED_ROLES.includes(role) && role !== currentRole) {
      return res.status(400).json({
        success: false,
        error: 'Administrator access cannot be granted by editing a user. Grant it in Settings > Roles & Admins.'
      });
    }

    // The last owner and the last administrator keep their access
    // (lib/account-guard.ts; owners count as administrators).
    const isDemotion = !!role && PRIVILEGED_ROLES.includes(currentRole) && !PRIVILEGED_ROLES.includes(role);
    const isDeactivation = isActive === false && PRIVILEGED_ROLES.includes(currentRole);
    if (isDemotion || isDeactivation) {
      const d = await checkTarget(req.user!.userId, userId, { removesAccess: true });
      if (!d.ok) return res.status(d.status ?? 403).json({ success: false, code: d.code, error: d.error });
    }

    // Determine external admin status
    // Can only be set to true if the user is an admin
    const newRole = role || currentRole;
    // If changing to non-admin role, force isExternalAdmin to false
    // If staying admin or becoming admin, allow isExternalAdmin to be set
    let externalAdminValue = undefined;
    if (isExternalAdmin !== undefined) {
      externalAdminValue = newRole === 'admin' ? isExternalAdmin : false;
    }

    // Manager: the field is `reportingManagerId`, as every read returns it;
    // `managerId` is still accepted from older callers. Everything below (the
    // column, Google, Microsoft 365) acts on the one resolved value, so both
    // names behave the same. Only write the column when one was actually provided —
    // a partial update that omits it must NOT wipe the existing manager. (The
    // historical bug bound the always-undefined `reportingManagerId` to a
    // non-COALESCE assignment, so every save from the UI nulled the manager.)
    const managerProvided = req.body.managerId !== undefined || reportingManagerId !== undefined;
    const managerIdValue = (req.body.managerId !== undefined ? req.body.managerId : reportingManagerId) || null;
    if (managerIdValue) {
      const mgr = await db.query(
        'SELECT account_purpose FROM person_directory WHERE id = $1 AND organization_id = $2',
        [managerIdValue, organizationId],
      );
      if (mgr.rows[0] && mgr.rows[0].account_purpose !== 'person') {
        return res.status(400).json({ success: false, error: 'A manager must be a person, not a shared mailbox, service or resource account.' });
      }
    }

    // Update the person. A field left out (or null) is not touched, except the
    // manager, start date, end date and bio, which are written whenever sent.
    const given = (v: unknown) => v !== undefined && v !== null;
    const personFields: Record<string, unknown> = {};
    if (given(email)) personFields.email = email;
    if (given(firstName)) personFields.first_name = firstName;
    if (given(lastName)) personFields.last_name = lastName;
    if (given(jobTitle)) personFields.job_title = jobTitle;
    if (given(department)) personFields.department = department;
    if (given(organizationalUnit)) personFields.organizational_unit = organizationalUnit;
    if (given(location)) personFields.location = location;
    if (managerProvided) personFields.reports_to_id = managerIdValue;
    if (given(employeeId)) personFields.employee_id = employeeId;
    if (given(employeeType)) personFields.employee_type = employeeType;
    if (given(costCenter)) personFields.cost_center = costCenter;
    // Written only when the caller sent them. They were assigned unconditionally,
    // so every save from the edit form (which never sends them) blanked a user's
    // start date, end date and bio.
    if (req.body.startDate !== undefined) personFields.start_date = startDate || null;
    if (req.body.endDate !== undefined) personFields.end_date = endDate || null;
    if (req.body.bio !== undefined) personFields.bio = bio;
    if (given(mobilePhone)) personFields.mobile_phone = mobilePhone;
    if (given(workPhone)) personFields.work_phone = workPhone;
    if (given(workPhoneExtension)) personFields.work_phone_extension = workPhoneExtension;
    if (given(timezone)) personFields.timezone = timezone;
    if (given(preferredLanguage)) personFields.preferred_language = preferredLanguage;
    if (given(githubUsername)) personFields.github_username = githubUsername;
    if (given(slackUserId)) personFields.slack_user_id = slackUserId;
    if (given(jumpcloudUserId)) personFields.jumpcloud_user_id = jumpcloudUserId;
    if (given(associateId)) personFields.associate_id = associateId;
    if (given(avatarUrl)) personFields.photo_url = avatarUrl;

    // A blocked account is activated only by an explicit unblock.
    const unblock = req.body?.unblock === true;
    if (isActive === true && !unblock && (await isBlocked(userId))) {
      return res.status(409).json({ success: false, code: 'account_blocked', error: BLOCKED_MESSAGE });
    }

    // Linking an outside account that another person holds moves it: the
    // target rule applies to that person too.
    for (const [source, externalId] of [['google_workspace', googleWorkspaceId], ['microsoft_365', microsoft365Id]] as const) {
      if (!given(externalId) || !externalId) continue;
      const d = await checkPlatformRelink(req.user!.userId, organizationId, source, String(externalId), userId);
      if (!d.ok) return res.status(d.status ?? 403).json({ success: false, code: d.code, error: d.error });
    }

    let purposeChanged = false;
    await db.inTransaction(async () => {
      await updatePerson(userId, personFields);

      if (given(googleWorkspaceId)) {
        await upsertPlatformAccount({
          organization_id: organizationId, source: 'google_workspace',
          external_id: String(googleWorkspaceId), person_id: userId,
        });
      }
      if (given(microsoft365Id)) {
        await upsertPlatformAccount({
          organization_id: organizationId, source: 'microsoft_365',
          external_id: String(microsoft365Id), person_id: userId,
        });
      }

      // Account purpose lives on the person's platform accounts.
      if (accountPurpose !== undefined) {
        const p = await db.query(
          `UPDATE platform_accounts SET account_purpose = $1
            WHERE person_id = $2 AND organization_id = $3 AND platform_state <> 'deleted'
              AND account_purpose IS DISTINCT FROM $1 RETURNING id`,
          [accountPurpose, userId, organizationId],
        );
        purposeChanged = p.rows.length > 0;
      }
    });

    // Role: only a demotion reaches here (a grant was refused above).
    if (isDemotion) {
      await removeAdministrator(userId);
      forgetRequestAccess(userId);
    }
    // Active: a deactivation is a suspension of the Helios account.
    if (isActive === false) {
      await suspendAccount(userId, req.user?.userId || null, 'Deactivated by an administrator');
      await endSessions(userId);
    } else if (isActive === true) {
      await reinstateAccount(userId, { unblock });
      forgetRequestAccess(userId);
    }

    const result = await db.query(
      `SELECT id, email, first_name, last_name, role, is_active, is_external_admin, updated_at
         FROM person_directory WHERE id = $1 AND organization_id = $2`,
      [userId, organizationId]
    );

    // Platform write-through outcomes, reported back instead of swallowed. A refused
    // update used to return 'User updated successfully' while Helios and the platform
    // quietly disagreed from then on.
    const platformWarnings: string[] = [];

    const updatedUser = result.rows[0];

    // Sync to Google Workspace if the user is linked
    const userDetailsResult = await db.query(
      'SELECT google_workspace_id, microsoft_365_id, email FROM person_directory WHERE id = $1',
      [userId]
    );

    if (userDetailsResult.rows[0]?.google_workspace_id) {
      const googleWorkspaceId = userDetailsResult.rows[0].google_workspace_id;

      // Get manager email if a manager was provided
      let managerEmail = undefined;
      if (managerProvided) {
        if (managerIdValue) {
          const managerResult = await db.query(
            'SELECT email FROM person_directory WHERE id = $1',
            [managerIdValue]
          );
          managerEmail = managerResult.rows[0]?.email;
        } else {
          managerEmail = null; // Clear manager
        }
      }

      // Build phones array if provided
      const phones = [];
      if (mobilePhone) phones.push({ type: 'mobile', value: mobilePhone });
      if (workPhone) phones.push({ type: 'work', value: workPhone });

      // Push updates to Google Workspace
      const syncResult = await googleWorkspaceService.updateUser(
        organizationId,
        googleWorkspaceId,
        {
          firstName,
          lastName,
          jobTitle,
          department,
          managerEmail,
          location: location !== undefined ? location : undefined,
          organizationalUnit,
          phones: phones.length > 0 ? phones : undefined,
          externalIds: (githubUsername !== undefined || slackUserId !== undefined || jumpcloudUserId !== undefined || associateId !== undefined)
            ? [
                { customType: 'github', value: githubUsername || '' },
                { customType: 'slack', value: slackUserId || '' },
                { customType: 'jumpcloud', value: jumpcloudUserId || '' },
                { customType: 'associate_id', value: associateId || '' },
              ]
            : undefined
        }
      );

      if (!syncResult.success) {
        logger.warn('Failed to sync user update to Google Workspace', {
          userId,
          error: syncResult.error
        });
        // Continue - don't fail the whole request if Google sync fails
        platformWarnings.push(`Google Workspace refused the change: ${syncResult.error || 'unknown error'}`);
      } else {
        logger.info('User synced to Google Workspace', { userId, googleWorkspaceId });
      }

      // Mirror the purpose to Google's Helios.AccountPurpose attribute, so the Google
      // console and Helios agree and a later change in Google comes back on sync.
      if (purposeChanged) {
        const mirrored = await googleWorkspaceService.setAccountPurpose(organizationId, googleWorkspaceId, accountPurpose);
        if (!mirrored.success) platformWarnings.push(mirrored.error || 'Google did not record the account purpose');
      }
    }

    // Sync to Microsoft 365 / Entra ID if the user is linked (parity with the
    // Google branch above — editing an M365-linked user must reach Entra, not
    // just the local row). Best-effort: a Graph failure logs a warning and does
    // not fail the request. Manager is written via the dedicated $ref endpoints.
    const linkedMs365Id = userDetailsResult.rows[0]?.microsoft_365_id;
    if (linkedMs365Id) {
      try {
        await microsoftGraphService.initialize(organizationId);

        const graphUpdate: Record<string, unknown> = {};
        if (jobTitle !== undefined) graphUpdate['jobTitle'] = jobTitle;
        if (department !== undefined) graphUpdate['department'] = department;
        if (location !== undefined) graphUpdate['officeLocation'] = location;
        if (mobilePhone !== undefined) graphUpdate['mobilePhone'] = mobilePhone;
        if (firstName !== undefined) graphUpdate['givenName'] = firstName;
        if (lastName !== undefined) graphUpdate['surname'] = lastName;
        if (Object.keys(graphUpdate).length > 0) {
          await microsoftGraphService.updateUser(linkedMs365Id, graphUpdate as any);
        }

        // Custom fields (pronouns / certifications / professional designations)
        // have no native Graph field — push them into a stable open extension.
        // Read the stored values (pronouns column + custom_fields JSONB; both
        // exist live). professional_designations may be absent on some installs,
        // so read it defensively from JSONB, not the bare column.
        try {
          const cf = await db.query(
            'SELECT pronouns, custom_fields FROM person_directory WHERE id = $1 AND organization_id = $2',
            [userId, organizationId]
          );
          const row = cf.rows[0] || {};
          const custom = (row.custom_fields && typeof row.custom_fields === 'object') ? row.custom_fields : {};
          const extProps: Record<string, unknown> = {};
          if (row.pronouns) extProps['pronouns'] = row.pronouns;
          if (custom.certifications) extProps['certifications'] = custom.certifications;
          const designation = custom.professional_designation ?? custom.professionalDesignations ?? custom.professional_designations;
          if (designation) extProps['professionalDesignations'] = designation;
          // Spread any remaining custom_fields keys (excluding the ones already mapped).
          for (const [k, v] of Object.entries(custom)) {
            if (v == null || v === '') continue;
            if (['certifications', 'professional_designation', 'professionalDesignations', 'professional_designations'].includes(k)) continue;
            extProps[k] = v;
          }
          if (Object.keys(extProps).length > 0) {
            await microsoftGraphService.upsertUserOpenExtension(linkedMs365Id, extProps);
          }
        } catch (extErr) {
          logger.warn('Failed to push custom fields to M365 open extension', { userId, error: (extErr as Error).message });
        }

        // Manager: set to the target user's M365 id, or clear it.
        if (managerProvided) {
          if (managerIdValue) {
            const mgr = await db.query(
              'SELECT microsoft_365_id FROM person_directory WHERE id = $1 AND organization_id = $2',
              [managerIdValue, organizationId]
            );
            const managerMsId = mgr.rows[0]?.microsoft_365_id;
            if (managerMsId) {
              await microsoftGraphService.setUserManager(linkedMs365Id, managerMsId);
            } else {
              logger.warn('M365 manager not set: manager has no microsoft_365_id', { userId, managerId: managerIdValue });
            }
          } else {
            await microsoftGraphService.removeUserManager(linkedMs365Id);
          }
        }
        logger.info('User synced to Microsoft 365', { userId, microsoft365Id: linkedMs365Id });
      } catch (err) {
        logger.warn('Failed to sync user update to Microsoft 365', { userId, error: (err as Error).message });
        // Continue - don't fail the whole request if the Graph sync fails
        platformWarnings.push(`Microsoft 365 refused the change: ${(err as Error).message}`);
      }
    }

    // AUDIT TRAIL: surface the profile/role/status edit in core's `audit_logs`.
    await securityAudit.log({
      action: AuditActions.PERSON_UPDATE,
      actionCategory: 'admin',
      actorId: req.user?.userId,
      actorEmail: req.user?.email,
      actorIp: req.ip || undefined,
      actorUserAgent: req.get('User-Agent') || undefined,
      targetType: 'user',
      targetId: updatedUser.id,
      targetIdentifier: updatedUser.email,
      organizationId,
      outcome: 'success',
      changesAfter: {
        role: updatedUser.role,
        isActive: updatedUser.is_active,
        isExternalAdmin: updatedUser.is_external_admin || false,
      },
    });

    logger.info('User updated successfully', {
      userId: updatedUser.id,
      email: updatedUser.email,
      updatedBy: req.user?.userId
    });

    res.json({
      success: true,
      message: platformWarnings.length
        ? `Saved in Helios, but ${platformWarnings.join('; ')}. Helios and the platform now differ until this is fixed.`
        : 'User updated successfully',
      data: {
        warnings: platformWarnings,
        user: {
          id: updatedUser.id,
          email: updatedUser.email,
          firstName: updatedUser.first_name,
          lastName: updatedUser.last_name,
          role: updatedUser.role,
          isActive: updatedUser.is_active,
          isExternalAdmin: updatedUser.is_external_admin || false,
          updatedAt: updatedUser.updated_at
        }
      }
    });
  } catch (error: any) {
    logger.error('Failed to update user', { error: error.message });
    // A reporting line that would loop is the caller's mistake, not a 500.
    if (error instanceof PersonWriteError && error.code === 'reports_to_loop') {
      return res.status(400).json({ success: false, error: error.message });
    }
    if (/circular manager|own manager/i.test(error?.message || '')) {
      return res.status(400).json({ success: false, error: error.message });
    }
    res.status(500).json({
      success: false,
      error: 'Failed to update user'
    });
  }
});

/**
 * DELETE /api/v1/organization/users/:userId
 * Soft delete an organization user (can be restored within 30 days)
 */
/**
 * Snapshots taken of this user's Google account before a suspend, offboard or
 * delete. Summary only (counts, OU, what was partial); the full record stays server-side.
 */
router.get('/users/:userId/snapshots', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return res.status(401).json({ success: false, error: 'Organization ID not found' });
    const rows = await userSnapshotService.list(organizationId, req.params.userId);
    return res.json({ success: true, data: rows });
  } catch (error: any) {
    logger.error('Failed to list user snapshots', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to list snapshots' });
  }
});

/**
 * When each connected platform was last synced, for the "Synced N ago" marker
 * in the header. A dashboard that looks live while the data is hours old is
 * the same silent-staleness problem as a UI that says OK while the platform
 * was never touched, so the age is always on screen.
 */
router.get('/sync-status', requirePermission('sync:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return res.status(401).json({ success: false, error: 'Organization ID not found' });
    }

    // The outcome now comes from gw_credentials (migration 099), the way Microsoft's
    // always has. The module row only knows when a sync last RAN, not whether it worked.
    const google = await db.query(
      `SELECT COALESCE(c.last_sync_at, om.last_sync_at) AS last_sync_at,
              c.sync_status,
              c.sync_error,
              (SELECT COUNT(*) FROM gw_synced_users g WHERE g.organization_id = $1) AS user_count
         FROM organization_modules om
         JOIN modules m ON m.id = om.module_id
         LEFT JOIN gw_credentials c ON c.organization_id = om.organization_id
        WHERE om.organization_id = $1 AND m.slug = 'google_workspace' AND om.is_enabled = true`,
      [organizationId]
    );

    let microsoft: { rows: any[] } = { rows: [] };
    try {
      microsoft = await db.query(
        `SELECT last_sync_at, sync_status, sync_error,
                (SELECT COUNT(*) FROM ms_synced_users u WHERE u.organization_id = $1) AS user_count
           FROM ms_credentials WHERE organization_id = $1 AND is_active = true`,
        [organizationId]
      );
    } catch {
      // Microsoft tables are optional on an install that never connected it.
    }

    // Both platforms now carry state and error. Without them a failing sync looked
    // exactly like an old one — proven on 2026-09-13, when a deleted workspace kept
    // reporting "synced 21m ago" while every attempt failed.
    const shape = (row: any) =>
      row
        ? {
            lastSync: row.last_sync_at || null,
            userCount: Number(row.user_count) || 0,
            state: row.sync_status || null,
            error: row.sync_error || null,
          }
        : null;

    return res.json({
      success: true,
      data: {
        google: shape(google.rows[0]),
        microsoft: shape(microsoft.rows[0]),
        // The schedule as it actually runs, so the stamp can say "every 15 minutes,
        // next in 7" truthfully, or that automatic sync is off.
        schedule: { ...(await loadSyncSettings(organizationId)), ...syncScheduler.getSchedule(organizationId) },
        serverTime: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    logger.error('Failed to read sync status', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to read sync status' });
  }
});

router.delete('/users/:userId', requirePermission('people:delete'), guardTarget('userId', { removesAccess: true }), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return res.status(401).json({
        success: false,
        error: 'Organization ID not found'
      });
    }


    // Prevent self-deletion
    if (userId === req.user?.userId) {
      return res.status(400).json({
        success: false,
        error: 'You cannot delete yourself'
      });
    }

    // Check if user exists and get their info for the audit log
    const userResult = await db.query(
      'SELECT id, email, role, status FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }

    const userToDelete = userResult.rows[0];

    // Recorded before anything changes (here or in Google); refused when it cannot be.
    const audit = await beginAudit(req, {
      action: AuditActions.PERSON_DELETE,
      targetType: 'person',
      targetId: userId,
      targetIdentifier: userToDelete.email,
      changesBefore: { status: userToDelete.status },
    });
    if (!audit) return res.status(500).json({ success: false, error: AUDIT_REFUSAL });
    closeAuditOnFinish(res, audit);

    // The last owner and the last administrator are kept by guardTarget
    // (lib/account-guard.ts) on this route.


    // No-orphans policy: nobody is deleted while people still report to
    // them, unless the reports are reassigned in this same request
    // (body.reassignReports = { mode: 'all_to_one', targetManagerId } or
    // { mode: 'individual', assignments }). Enforced here, not only in the wizard.
    let reassigned: { totalReports: number; reassignedCount: number; results: any[] } | null = null;
    {
      let reassignInput;
      try {
        reassignInput = orgPolicyService.parseReassignInput(req.body?.reassignReports);
      } catch (e: any) {
        return res.status(400).json({ success: false, error: e.message });
      }
      let orphans = await orgPolicyService.checkNoOrphans(organizationId, userId);
      if (!orphans.ok && reassignInput) {
        try {
          reassigned = await orgPolicyService.reassignDirectReports(organizationId, userId, reassignInput);
        } catch (e: any) {
          return res.status(400).json({ success: false, error: e.message });
        }
        orphans = await orgPolicyService.checkNoOrphans(organizationId, userId);
      }
      if (!orphans.ok) {
        return res.status(409).json({
          success: false,
          error: orgPolicyService.describeOrphans('delete', orphans.reports),
          data: {
            orphans: orphans.reports.map((r) => ({ id: r.id, email: r.email, name: [r.first_name, r.last_name].filter(Boolean).join(' ') })),
            reassigned,
            hint: 'Reassign their manager (Edit user, or the offboarding wizard) or send reassignReports with this request.'
          }
        });
      }
    }

    // Get user's Google Workspace ID before deletion
    const userInfo = await db.query(
      'SELECT google_workspace_id FROM person_directory WHERE id = $1',
      [userId]
    );
    const googleWorkspaceId = userInfo.rows[0]?.google_workspace_id;

    // What happens in Google: the admin's choice, else the organisation's default.
    let googleAction: 'keep' | 'suspend' | 'delete' = 'keep';
    if (googleWorkspaceId) {
      try {
        googleAction = resolveDeletionAction(
          req.body?.googleAction,
          (await loadSyncSettings(organizationId)).deletionDefault
        );
      } catch (e: any) {
        if (e instanceof SyncSettingsError) return res.status(400).json({ success: false, error: e.message });
        throw e;
      }
    }

    // Snapshot the Google account first (profile, groups, licence, mail
    // settings) so a Restore after Google's 20-day window can re-create it.
    let snapshotNote = '';
    if (googleWorkspaceId) {
      const snap = await userSnapshotService.capture(organizationId, {
        userId,
        googleWorkspaceId,
        primaryEmail: userToDelete.email,
        reason: 'delete',
        takenBy: req.user?.userId || null,
      });
      if (!snap.success) {
        snapshotNote = ` (snapshot not taken: ${snap.error})`;
        logger.warn('Delete proceeded without a Google snapshot', { userId, error: snap.error });
      }
    }

    // Act in Google BEFORE marking the person deleted here. If Google refuses,
    // nothing changes in Helios: a person shown as deleted while their Google
    // account still signs in is the failure this order prevents.
    let googleSyncMessage = '';
    if (googleWorkspaceId) {
      if (googleAction === 'delete' || googleAction === 'suspend') {
        const { googleWorkspaceService } = await import('../services/google-workspace.service.js');
        const result = googleAction === 'delete'
          ? await googleWorkspaceService.deleteUser(organizationId, googleWorkspaceId)
          : await googleWorkspaceService.suspendUser(organizationId, googleWorkspaceId);
        // Already gone from Google counts as deleted, or a stale row could never be removed.
        const alreadyGone = googleAction === 'delete' && /not found/i.test(result.error || '');
        if (!result.success && !alreadyGone) {
          logger.warn('Google refused the delete action; user not deleted in Helios', { googleWorkspaceId, googleAction, error: result.error });
          return res.status(502).json({
            success: false,
            error: `Google did not ${googleAction} ${userToDelete.email}: ${result.error}. Nothing was changed in Helios.`,
            data: { google: { action: googleAction, ok: false } }
          });
        }
        googleSyncMessage = googleAction === 'delete'
          ? ' and permanently deleted from Google Workspace'
          : ' and suspended in Google Workspace (note: you are still billed for this license)';
        logger.info(`User ${googleAction === 'delete' ? 'deleted from' : 'suspended in'} Google Workspace`, { googleWorkspaceId });
      } else {
        googleSyncMessage = ' (Google Workspace account remains active)';
      }
    }

    // Soft delete: the person is marked deleted, their Helios account suspended
    // and their Google sign-in link removed, in one statement (deleted_at feeds
    // the 20-day Google undelete window shown on restore).
    const deleteReason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : null;
    await deletePerson(userId, req.user?.userId || null, deleteReason);
    await endSessions(userId);
    await cancelUnusedSetupLinks(userId);

    await audit.done('success', {
      changesAfter: { soft_deleted: true, google: googleWorkspaceId ? googleAction : null, reason: deleteReason },
    });
    await activityTracker.trackUserChange(organizationId, userId, req.user?.userId || '', req.user?.email || '', 'deleted', { userEmail: userToDelete.email, googleAction: googleWorkspaceId ? googleAction : null });

    logger.info('User soft deleted successfully', {
      userId: userToDelete.id,
      email: userToDelete.email,
      deletedBy: req.user?.userId,
      googleSynced: !!googleSyncMessage
    });

    res.json({
      success: true,
      message: `User deleted successfully (can be restored within 30 days)${googleSyncMessage}${snapshotNote}`,
      data: { reassigned, google: googleWorkspaceId ? { action: googleAction, ok: true } : null }
    });
  } catch (error: any) {
    logger.error('Failed to delete user', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to delete user'
    });
  }
});

/**
 * Apply a suspend/restore to every platform the user is bound to.
 * Returns per-platform outcomes; ok=false if any bound platform failed.
 */
export async function applyStatusToPlatforms(
  organizationId: string,
  user: { email: string; google_workspace_id?: string | null; microsoft_365_id?: string | null },
  status: 'suspended' | 'active',
): Promise<{ ok: boolean; error?: string; platforms: Array<{ platform: 'google' | 'microsoft'; action: string; success: boolean; error?: string }> }> {
  const platforms: Array<{ platform: 'google' | 'microsoft'; action: string; success: boolean; error?: string }> = [];
  const action = status === 'suspended' ? 'suspend' : 'restore';

  if (user.google_workspace_id) {
    const r = status === 'suspended'
      ? await googleWorkspaceService.suspendUser(organizationId, user.google_workspace_id)
      : await googleWorkspaceService.restoreUser(organizationId, user.google_workspace_id);
    platforms.push({ platform: 'google', action, success: r.success, error: r.error });
  }

  if (user.microsoft_365_id) {
    try {
      const initialized = await microsoftGraphService.initialize(organizationId);
      if (!initialized) throw new Error('Microsoft 365 is not configured');
      if (status === 'suspended') await microsoftGraphService.disableUser(user.microsoft_365_id);
      else await microsoftGraphService.enableUser(user.microsoft_365_id);
      platforms.push({ platform: 'microsoft', action, success: true });
    } catch (e: any) {
      platforms.push({ platform: 'microsoft', action, success: false, error: e?.message || String(e) });
    }
  }

  const failed = platforms.filter(p => !p.success);
  if (failed.length > 0) {
    const names = failed.map(f => f.platform === 'google' ? 'Google Workspace' : 'Microsoft 365').join(' and ');
    // Google answers 412 "User creation is not complete." for an account made
    // seconds ago. Nothing was changed; say when it is worth trying again.
    const notReady = failed.some(f => isGoogleSetupRefusal(f.error))
      ? ' Google is still setting up this new account. Nothing was changed; try again in a minute.'
      : '';
    return {
      ok: false,
      error: 'Could not ' + action + ' ' + user.email + ' on ' + names + ': ' + failed.map(f => f.error).join('; ') + notReady,
      platforms,
    };
  }
  return { ok: true, platforms };
}

/**
 * PATCH /api/v1/organization/users/:userId/status
 * Change user status (active, staged, suspended)
 */
router.patch('/users/:userId/status', requirePermission('accounts:write'), guardTarget('userId'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const { status } = req.body;

    // Validate status
    const validStatuses = ['active', 'staged', 'suspended'];
    if (!status || !validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid status. Must be active, staged, or suspended'
      });
    }

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return res.status(401).json({
        success: false,
        error: 'Organization ID not found'
      });
    }

    // accounts:write and the target rule are checked by the route's guards.
    // Blocking and unblocking are an administrator's (admin:full).
    const callerIsAdmin = sessionHolds(req.user, 'admin:full');

    // Get current user info
    const userResult = await db.query(
      `SELECT id, email, status, role, google_workspace_id, microsoft_365_id
         FROM person_directory WHERE id = $1 AND organization_id = $2 AND status != 'deleted'`,
      [userId, organizationId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }

    const oldStatus = userResult.rows[0].status;

    // A blocked account is activated only by an explicit unblock, and only by
    // an administrator. Checked before any platform is touched.
    const unblock = req.body?.unblock === true;
    if (status === 'active' && (await isBlocked(userId))) {
      if (!unblock) {
        return res.status(409).json({ success: false, code: 'account_blocked', error: BLOCKED_MESSAGE });
      }
      if (!callerIsAdmin) {
        return res.status(403).json({ success: false, error: 'Only an administrator can unblock an account' });
      }
    }

    // LAST-OWNER / LAST-ADMIN GUARD first: a refusal must happen before any
    // platform is touched (lib/account-guard.ts; owners count as administrators).
    if (status !== 'active') {
      const d = await checkTarget(req.user!.userId, userId, { removesAccess: true });
      if (!d.ok) {
        return res.status(d.status ?? 403).json({ success: false, code: d.code, error: d.error });
      }
    }

    // No-orphans policy: nobody is suspended while people still report to
    // them, unless the reports are reassigned in this same request
    // (body.reassignReports = { mode: 'all_to_one', targetManagerId } or
    // { mode: 'individual', assignments }). Enforced here, not only in the wizard.
    let reassigned: { totalReports: number; reassignedCount: number; results: any[] } | null = null;
    if (status === 'suspended') {
      let reassignInput;
      try {
        reassignInput = orgPolicyService.parseReassignInput(req.body?.reassignReports);
      } catch (e: any) {
        return res.status(400).json({ success: false, error: e.message });
      }
      let orphans = await orgPolicyService.checkNoOrphans(organizationId, userId);
      if (!orphans.ok && reassignInput) {
        try {
          reassigned = await orgPolicyService.reassignDirectReports(organizationId, userId, reassignInput);
        } catch (e: any) {
          return res.status(400).json({ success: false, error: e.message });
        }
        orphans = await orgPolicyService.checkNoOrphans(organizationId, userId);
      }
      if (!orphans.ok) {
        return res.status(409).json({
          success: false,
          error: orgPolicyService.describeOrphans('suspend', orphans.reports),
          data: {
            orphans: orphans.reports.map((r) => ({ id: r.id, email: r.email, name: [r.first_name, r.last_name].filter(Boolean).join(' ') })),
            reassigned,
            hint: 'Reassign their manager (Edit user, or the offboarding wizard) or send reassignReports with this request.'
          }
        });
      }
    }

    // Reach the bound platform(s) BEFORE touching the local row. Until
    // 2026-09-07 this route only flipped the local status: "Suspend" in the
    // Users list left the Google/Microsoft account fully active while Helios
    // showed Suspended. A platform failure must surface, never be swallowed.
    if (status === 'suspended' || status === 'active') {
      const platformResult = await applyStatusToPlatforms(organizationId, userResult.rows[0], status);
      if (!platformResult.ok) {
        return res.status(502).json({
          success: false,
          error: platformResult.error,
          data: { platforms: platformResult.platforms }
        });
      }
      res.locals.platforms = platformResult.platforms;
    }

    // LAST-ADMIN GUARD: suspending/staging the final remaining admin would
    // lock out administration — refuse.

    // Update the Helios account: active lifts a suspension; suspended and
    // staged both take sign-in away (a staged person is not live yet).
    const isActive = status === 'active';
    // The platform accounts just changed: record their state too, so the
    // directory shows it before the next sync.
    if (status === 'suspended' || status === 'active') {
      if (userResult.rows[0].google_workspace_id) await setPlatformState(userId, 'google_workspace', status);
      if (userResult.rows[0].microsoft_365_id) await setPlatformState(userId, 'microsoft_365', status);
    }
    if (isActive) {
      await reinstateAccount(userId, { unblock });
      forgetRequestAccess(userId);
    } else {
      await suspendAccount(
        userId,
        req.user?.userId || null,
        status === 'staged' ? 'Staged by an administrator' : 'Suspended by an administrator'
      );
      await endSessions(userId);
    }

    // Log the status change to security_events using activity tracker
    const actionType = status === 'suspended' ? 'suspended' : status === 'active' ? 'activated' : 'updated';
    await activityTracker.trackUserChange(
      organizationId,
      userId,
      req.user?.userId || '',
      req.user?.email || '',
      actionType,
      {
        oldStatus,
        newStatus: status,
        userEmail: userResult.rows[0].email
      }
    );

    // AUDIT TRAIL: activityTracker above writes to security_events (not in the
    // unified view). Also record the access-affecting status change in
    // core's hash-chained `audit_logs`.
    await securityAudit.log({
      action: status === 'suspended' ? AuditActions.ACCOUNT_SUSPEND : AuditActions.ACCOUNT_UNSUSPEND,
      actionCategory: 'admin',
      actorId: req.user?.userId,
      actorEmail: req.user?.email,
      actorIp: req.ip || undefined,
      actorUserAgent: req.get('User-Agent') || undefined,
      targetType: 'user',
      targetId: userId,
      targetIdentifier: userResult.rows[0].email,
      organizationId,
      outcome: 'success',
      changesBefore: { status: oldStatus },
      changesAfter: { status },
    });

    logger.info('User status changed', {
      userId,
      oldStatus,
      newStatus: status,
      changedBy: req.user?.userId
    });

    res.json({
      success: true,
      message: 'User status updated successfully',
      data: {
        userId,
        status,
        isActive,
        reassigned,
        platforms: res.locals.platforms ?? []
      }
    });
  } catch (error: any) {
    logger.error('Failed to update user status', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to update user status'
    });
  }
});

/**
 * PATCH /api/v1/organization/users/:userId/restore
 * Restore a soft-deleted user
 */
router.patch('/users/:userId/restore', requirePermission('people:delete'), guardTarget('userId'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return res.status(401).json({
        success: false,
        error: 'Organization ID not found'
      });
    }


    // Check if user exists and is deleted
    const userResult = await db.query(
      // The Google link, even when a sync has since marked that account deleted.
      `SELECT pd.id, pd.email, pd.status, pd.organizational_unit, pd.deleted_at,
              COALESCE(pd.google_workspace_id,
                       (SELECT pa.external_id FROM platform_accounts pa
                         WHERE pa.person_id = pd.id AND pa.source = 'google_workspace'
                         ORDER BY pa.state_changed_at DESC NULLS LAST, pa.updated_at DESC LIMIT 1)) AS google_workspace_id
         FROM person_directory pd WHERE pd.id = $1 AND pd.organization_id = $2`,
      [userId, organizationId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }

    const user = userResult.rows[0];

    // Recorded before anything changes (here or in Google); refused when it cannot be.
    const audit = await beginAudit(req, {
      action: 'person.restore',
      targetType: 'person',
      targetId: userId,
      targetIdentifier: user.email,
      changesBefore: { status: user.status },
    });
    if (!audit) return res.status(500).json({ success: false, error: AUDIT_REFUSAL });
    closeAuditOnFinish(res, audit);
    const daysSinceDeleted = user.deleted_at
      ? Math.floor((Date.now() - new Date(user.deleted_at).getTime()) / 86400000)
      : 0;

    // deleted_at is the record of a deletion. status alone is not enough: a row
    // whose status was overwritten while deleted_at stayed set must still be
    // restorable.
    if (user.status !== 'deleted' && !user.deleted_at) {
      return res.status(400).json({
        success: false,
        error: 'User is not deleted'
      });
    }

    // A Google-bound user is restored in Google FIRST (users.undelete, valid
    // for 20 days after deletion). Until 2026-09-08 this route only flipped
    // the local row and the Google account stayed deleted.
    let googleRestored = false;
    let recreated: { snapshotId: string; takenAt: string; googleWorkspaceId: string; restored?: { groups: number; licenses: number }; failures: string[] } | null = null;
    // Set when the Google account turned out not to be deleted at all, so only
    // the Helios record is restored.
    let heliosOnly: { suspended: boolean; relinked: boolean } | null = null;
    if (user.google_workspace_id) {
      // Back into the org unit the account was in: the snapshot taken before
      // the deletion records it. The Helios field is empty for some people,
      // and the top unit is only the last resort.
      let lastSnapshot: Awaited<ReturnType<typeof userSnapshotService.latest>> = null;
      try {
        lastSnapshot = await userSnapshotService.latest(organizationId, userId, user.email);
      } catch (snapshotError: any) {
        logger.warn('Could not read the snapshot before a restore', { userId, error: snapshotError?.message });
      }
      const gw = await googleWorkspaceService.undeleteUser(
        organizationId,
        user.google_workspace_id,
        restoreOrgUnit(lastSnapshot, user)
      );
      // Google did not undelete. Before reading that as "too late", ask whether
      // the account is simply still there: a person can be deleted in Helios
      // while Google keeps the account (deleted with "keep" or "suspend", or
      // marked deleted by an earlier build's sync), and then Google has nothing
      // to undelete. Treating that as past the 20-day window refused the
      // restore with a wrong reason and left the person deleted for good.
      const live = gw.success
        ? null
        : await googleWorkspaceService.findLiveAccount(organizationId, user.google_workspace_id, user.email);
      if (live?.answer === 'present') {
        const relinked = live.googleId !== user.google_workspace_id;
        if (relinked) {
          // The address belongs to a newer Google account. Point this person
          // at it, unless another person in Helios already is.
          const holder = await db.query(
            'SELECT id FROM person_directory WHERE organization_id = $1 AND google_workspace_id = $2 AND id <> $3',
            [organizationId, live.googleId, userId]
          );
          if (holder.rows.length > 0) {
            return res.status(409).json({
              success: false,
              error: 'The Google account that now uses this address is linked to another person in Helios. Nothing was changed.',
              data: { daysSinceDeleted, pastWindow: false }
            });
          }
          await unlinkPlatformAccount(userId, 'google_workspace');
          await upsertPlatformAccount({
            organization_id: organizationId, source: 'google_workspace',
            external_id: String(live.googleId), person_id: userId, email: user.email,
          });
          user.google_workspace_id = live.googleId;
        }
        heliosOnly = { suspended: live.suspended, relinked };
      } else if (!gw.success && gw.pastWindow && live?.answer !== 'gone') {
        // Nothing to undelete, and Google would not say whether the account
        // exists. Do not guess: re-creating an account that is still there, or
        // reviving a person whose account is gone, are both wrong.
        return res.status(409).json({
          success: false,
          error: 'Google has no deleted account to restore for this person, and Helios could not check whether the account still exists in Google. Nothing was changed. Try again in a few minutes.',
          data: { daysSinceDeleted, pastWindow: false }
        });
      } else if (!gw.success && gw.pastWindow) {
        // Google has neither a deleted nor a live account: re-create from the
        // snapshot taken before the account was suspended, offboarded or deleted.
        const snapshot = lastSnapshot;
        if (!snapshot) {
          return res.status(409).json({
            success: false,
            error: `Google no longer has this account, deleted or active (Helios marked this person deleted ${daysSinceDeleted} day(s) ago; Google keeps deleted users for 20 days), and Helios has no snapshot to re-create it from.`,
            data: { daysSinceDeleted, pastWindow: true, snapshot: false }
          });
        }
        const rc = await userSnapshotService.recreate(organizationId, snapshot.id, { actorId: req.user?.userId });
        if (!rc.success) {
          return res.status(409).json({
            success: false,
            error: `Google can no longer restore this account and re-creating it from the ${new Date(snapshot.taken_at).toISOString().slice(0, 10)} snapshot failed: ${rc.error}`,
            data: { daysSinceDeleted, pastWindow: true, snapshot: true }
          });
        }
        recreated = {
          snapshotId: snapshot.id,
          takenAt: snapshot.taken_at,
          googleWorkspaceId: rc.googleWorkspaceId!,
          restored: rc.restored,
          failures: rc.failures || []
        };
        await unlinkPlatformAccount(userId, 'google_workspace');
        await upsertPlatformAccount({
          organization_id: organizationId, source: 'google_workspace',
          external_id: String(rc.googleWorkspaceId), person_id: userId, email: user.email,
        });
        user.google_workspace_id = rc.googleWorkspaceId;
      } else if (!gw.success) {
        return res.status(409).json({
          success: false,
          error: `Google Workspace rejected the restore: ${gw.error}`,
          data: { daysSinceDeleted, pastWindow: false }
        });
      }
      googleRestored = !heliosOnly;
    }

    // Google restores the account in the state it was deleted in (usually
    // suspended after an offboarding). Mirror that instead of asserting active.
    let restoredStatus: 'active' | 'suspended' = 'active';
    if (heliosOnly) {
      if (heliosOnly.suspended) restoredStatus = 'suspended';
    } else if (googleRestored && !recreated) {
      try {
        const g = await googleWorkspaceService.getUserByGoogleId(organizationId, user.google_workspace_id);
        if (g?.suspended) restoredStatus = 'suspended';
      } catch { /* leave active; the next sync corrects it */ }
    }

    // Restore the person (lifts only the suspension their deletion made), then
    // record the Google account's state: a suspended one keeps the person
    // suspended in Helios too.
    await restorePerson(userId, req.user?.userId || null);
    if (user.google_workspace_id) {
      await upsertPlatformAccount({
        organization_id: organizationId, source: 'google_workspace',
        external_id: String(user.google_workspace_id), person_id: userId,
        platform_state: restoredStatus,
      });
    }
    forgetRequestAccess(userId);

    await audit.done('success', {
      changesAfter: { days_since_deleted: daysSinceDeleted, status: restoredStatus },
    });

    logger.info('User restored successfully', {
      userId: user.id,
      email: user.email,
      restoredBy: req.user?.userId,
      daysSinceDeleted
    });

    // Restored in Helios only: say what was found in Google and that it was left alone.
    const heliosOnlyMessage = heliosOnly
      ? `${user.email} is restored in Helios${restoredStatus === 'suspended' ? ' as suspended, as in Google' : ''}. ${
          heliosOnly.relinked
            ? 'The Google account Helios had on record is gone, and a newer one uses this address: Helios now points at it. Nothing was changed in Google.'
            : 'Their Google account was not deleted, so nothing was changed in Google.'
        }`
      : null;

    res.json({
      success: true,
      message: heliosOnlyMessage ?? 'User restored successfully',
      data: {
        googleRestored,
        heliosOnly: heliosOnly !== null,
        status: restoredStatus,
        userId: user.id,
        email: user.email,
        daysSinceDeleted
      },
      recreated
    });
  } catch (error: any) {
    logger.error('Failed to restore user', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to restore user'
    });
  }
});

/**
 * POST /api/v1/organization/users/:userId/reset-password
 * Send password reset email to user
 */
router.post('/users/:userId/reset-password', requirePermission('passwords:write'), guardTarget('userId'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return res.status(401).json({
        success: false,
        error: 'Organization ID not found'
      });
    }


    // Get user details
    const userResult = await db.query(
      `SELECT id, email, first_name, last_name, status, alternate_email, google_workspace_id
         FROM person_directory WHERE id = $1 AND organization_id = $2`,
      [userId, organizationId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }

    const user = userResult.rows[0];

    if (user.status === 'deleted') {
      return res.status(400).json({
        success: false,
        error: 'Cannot reset password for a deleted user'
      });
    }

    // D-084: a reset sends the person a setup link, so they choose the new
    // password and the admin never knows it. It goes to their personal address:
    // someone who cannot sign in cannot read their work mailbox. Someone with a
    // Google account gets the chosen password on Google too (setup link).
    if (!user.alternate_email) {
      return res.status(400).json({
        success: false,
        error: 'Add a personal email address to this person first. The reset link goes there, because someone who cannot sign in cannot read their work mailbox.',
      });
    }
    const hours = 24;
    const email = await PasswordSetupService.sendPasswordSetupEmail(user.id, organizationId, user.alternate_email, hours, req.user?.userId);
    const sent = email.state === 'sent';
    const accepted = sent || email.state === 'queued' || email.state === 'duplicate';
    await securityAudit.log({
      actorId: req.user?.userId,
      actorEmail: req.user?.email,
      actorIp: req.ip,
      action: 'account.password_reset_link.send',
      targetType: 'user',
      targetId: user.id,
      targetIdentifier: user.email,
      organizationId,
      outcome: accepted ? 'success' : 'failure',
      changesAfter: {
        sentTo: user.alternate_email,
        expiresInHours: hours,
        googleAccount: Boolean(user.google_workspace_id),
        email: email.state,
      },
    });
    if (!accepted) {
      return res.status(502).json({
        success: false,
        error: 'The reset link could not be sent. Check Settings > Email; nothing was changed.',
      });
    }
    if (!sent) {
      // Not sent yet. The link is made when the email goes out, so nothing has
      // changed for the person until then.
      const why = email.state === 'queued' ? queuedReasonText(email) : 'an earlier reset link to them is already waiting';
      return res.status(202).json({
        success: true,
        data: { emailState: 'queued' },
        message: `The reset link to ${user.alternate_email} has not been sent yet: ${why}. Settings > Email shows its progress.`,
      });
    }
    return res.json({
      success: true,
      message: `A reset link was sent to ${user.alternate_email}. It works for ${hours} hours.${user.google_workspace_id ? ' The password they choose becomes their Google password too.' : ''}`,
    });

  } catch (error: any) {
    logger.error('Failed to initiate password reset', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to send password reset email'
    });
  }
});

/**
 * GET /api/v1/organization/users/:userId/activity
 * Get activity log for a specific user
 */
router.get('/users/:userId/activity', requirePermission('audit:read'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const limit = parseInt(req.query.limit as string) || 50;
    const offset = parseInt(req.query.offset as string) || 0;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return res.status(401).json({
        success: false,
        error: 'Organization ID not found'
      });
    }

    // Fetch activity logs from security_events table
    // Query where user_id matches (user was target) OR actor_id matches (user was actor)
    const result = await db.query(`
      SELECT
        se.id,
        se.event_type as action,
        se.title,
        se.description,
        se.severity,
        se.metadata,
        se.ip_address as "ipAddress",
        se.created_at as timestamp,
        se.actor_email as "actorEmail",
        se.actor_name as "actorName",
        actor.first_name as "actorFirstName",
        actor.last_name as "actorLastName"
      FROM security_events se
      LEFT JOIN person_directory actor ON se.actor_id = actor.id
      WHERE se.organization_id = $1 AND (se.user_id = $2 OR se.actor_id = $2)
      ORDER BY se.created_at DESC
      LIMIT $3 OFFSET $4
    `, [organizationId, userId, limit, offset]);

    // Get total count
    const countResult = await db.query(`
      SELECT COUNT(*) as total
      FROM security_events
      WHERE organization_id = $1 AND (user_id = $2 OR actor_id = $2)
    `, [organizationId, userId]);

    const total = parseInt(countResult.rows[0].total);

    logger.info('Activity logs fetched', {
      userId,
      count: result.rows.length,
      total
    });

    res.json({
      success: true,
      data: result.rows,
      meta: {
        total,
        limit,
        offset,
        hasMore: offset + result.rows.length < total
      }
    });
  } catch (error: any) {
    logger.error('Failed to fetch activity logs', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to fetch activity logs'
    });
  }
});

/**
 * GET /api/v1/organization/users/:userId/groups
 * Get groups for a specific user (both access groups and GW groups)
 */
router.get('/users/:userId/groups', requirePermission('groups:read'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return res.status(401).json({
        success: false,
        error: 'Organization ID not found'
      });
    }

    // The person's groups, with each group's member count.
    const accessGroupsResult = await db.query(`
      SELECT
        g.id,
        g.external_id as "externalId",
        g.name,
        g.email,
        g.description,
        (SELECT count(*)::int FROM group_members c WHERE c.group_id = g.id) as "memberCount",
        COALESCE(g.external_source, 'helios') as source,
        gm.membership_source as "membershipSource",
        COALESCE(mr.role, 'member') as "role",
        COALESCE(d.group_type, 'helios') as "groupType"
      FROM groups g
      JOIN group_members gm ON gm.group_id = g.id
      LEFT JOIN helios_group_member_roles mr ON mr.group_id = gm.group_id AND mr.person_id = gm.person_id
      LEFT JOIN helios_group_details d ON d.group_id = g.id
      WHERE g.organization_id = $1
        AND gm.person_id = $2
      ORDER BY g.name
    `, [organizationId, userId]);

    logger.info('User groups fetched', {
      userId,
      accessGroupsCount: accessGroupsResult.rows.length
    });

    const allGroups = accessGroupsResult.rows;

    res.json({
      success: true,
      data: allGroups,
      meta: {
        total: allGroups.length
      }
    });
  } catch (error: any) {
    logger.error('Failed to fetch user groups', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to fetch user groups'
    });
  }
});

// Get organization statistics (Platform-specific)
router.get('/stats', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    // Get organizationId from authenticated user or query parameter (fallback to database)
    let organizationId = req.user?.organizationId || req.query.organizationId;

    // If no organizationId, get the only organization (single-organization)
    if (!organizationId) {
      const orgResult = await db.query('SELECT id FROM organizations LIMIT 1');
      if (orgResult.rows.length > 0) {
        organizationId = orgResult.rows[0].id;
      } else {
        return res.status(404).json({
          success: false,
          error: 'No organization found'
        });
      }
    }

    logger.info('Fetching platform-specific organization stats', { organizationId });

    // Use the sync-scheduler service to get platform-specific stats
    const stats = await syncScheduler.getOrganizationStats(organizationId as string);

    res.json({
      success: true,
      data: stats
    });
  } catch (error: any) {
    logger.error('Failed to fetch organization stats', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to fetch organization statistics'
    });
  }
});

// Get all administrators for the organization
router.get('/admins', requirePermission('roles:read'), async (req: Request, res: Response) => {
  try {
    // Get organizationId from authenticated user
    let organizationId = req.user?.organizationId;

    // If no organizationId, get the only organization (single-organization)
    if (!organizationId) {
      const orgResult = await db.query('SELECT id FROM organizations LIMIT 1');
      if (orgResult.rows.length > 0) {
        organizationId = orgResult.rows[0].id;
      } else {
        return res.status(404).json({
          success: false,
          error: 'No organization found'
        });
      }
    }

    // Every person whose account holds the owner or admin role
    const adminsResult = await db.query(`
      SELECT
        id, email, first_name, last_name, role,
        is_active, created_at, last_sign_in_at AS last_login
      FROM person_directory
      WHERE organization_id = $1 AND role = 'admin'
      ORDER BY first_name, last_name, email
    `, [organizationId]);

    res.json({
      success: true,
      data: adminsResult.rows
    });
  } catch (error: any) {
    logger.error('Failed to fetch admins', { error: error.message });
    res.status(500).json({
      success: false,
      error: 'Failed to fetch administrators'
    });
  }
});

// Promote a user to admin
//
// SECURITY: this is the ONLY way to become admin after the one-time bootstrap
// (POST /organization/setup). It is a separate, existing-admin-performed,
// AUDITED elevation — account creation routes never set a privileged role.
router.post('/admins/promote/:userId', requirePermission('roles:write'), guardTarget('userId'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    // Get organizationId from authenticated user
    let organizationId = req.user?.organizationId;

    if (!organizationId) {
      const orgResult = await db.query('SELECT id FROM organizations LIMIT 1');
      if (orgResult.rows.length > 0) {
        organizationId = orgResult.rows[0].id;
      }
    }

    // Only an owner or admin grants a role (core refuses anyone else too).
    if (!sessionHolds(req.user, 'admin:full')) {
      return res.status(403).json({
        success: false,
        error: 'Only administrators can promote users'
      });
    }
    // Nobody grants themselves a role (core refuses it too).
    if (userId === req.user?.userId) {
      return res.status(400).json({ success: false, error: 'You cannot change your own role' });
    }

    // Update user role to admin (deleted accounts can never be elevated).
    // AUDIT: the role change and its audit row are one transaction. If the
    // row cannot be written, the change is rolled back and the request fails.
    // Only a person with a Helios account can hold a role.
    const target = await db.query(
      `SELECT account_id FROM person_directory
        WHERE id = $1 AND organization_id = $2 AND status IS DISTINCT FROM 'deleted'`,
      [userId, organizationId]
    );
    if (target.rows.length > 0 && !target.rows[0].account_id) {
      return res.status(400).json({
        success: false,
        error: 'This person has no Helios account, so cannot be an administrator.'
      });
    }

    const result = await db.inTransaction(async () => {
      if (target.rows.length === 0) return { rows: [] as any[] };
      await grantRole(userId, 'admin', req.user!.userId);
      const updated = await db.query(
        `SELECT id, email, first_name, last_name, role FROM person_directory WHERE id = $1`,
        [userId]
      );
      if (updated.rows.length === 0) return updated;

      await securityAudit.logRequired({
        action: AuditActions.ACCOUNT_ROLE_CHANGE,
        actionCategory: 'admin',
        actorId: req.user?.userId,
        actorEmail: req.user?.email,
        actorIp: req.ip || undefined,
        actorUserAgent: req.get('User-Agent') || undefined,
        targetType: 'user',
        targetId: userId,
        targetIdentifier: updated.rows[0].email,
        organizationId: organizationId as string,
        outcome: 'success',
        changesAfter: { role: 'admin', change: 'promoted_to_admin' },
      });
      return updated;
    });

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }

    // The person's open sessions carry the old role; the next request reads the new one.
    forgetRequestAccess(userId);

    await activityTracker.trackUserChange(
      organizationId as string,
      userId,
      req.user?.userId || '',
      req.user?.email || '',
      'updated',
      {
        change: 'promoted_to_admin',
        userEmail: result.rows[0].email
      }
    );

    logger.info('User promoted to admin', {
      promotedUserId: userId,
      promotedBy: req.user?.userId
    });

    res.json({
      success: true,
      data: result.rows[0],
      message: 'User promoted to administrator successfully'
    });
  } catch (error: any) {
    logger.error('Failed to promote user', safeErrorFields(error));
    res.status(500).json({
      success: false,
      error: 'Failed to promote user'
    });
  }
});

/**
 * PUT /organization/users/:userId/role  { role: member | reader | technician | admin | owner }
 *
 * Gives the person's account one built-in role (every account also keeps
 * member). Only an owner or admin grants (core); only an owner grants or
 * removes owner; nobody changes their own role; the last owner and the last
 * administrator keep their access.
 */
router.put('/users/:userId/role', requirePermission('roles:write'), guardTarget('userId'), async (req: Request, res: Response) => {
  const { userId } = req.params;
  const role = String(req.body?.role ?? '');
  if (!GRANTABLE_BUILT_IN_ROLES.includes(role as BuiltInRoleName)) {
    return res.status(400).json({ success: false, error: `role must be one of: ${GRANTABLE_BUILT_IN_ROLES.join(', ')}` });
  }
  if (userId === req.user?.userId) {
    return res.status(400).json({ success: false, error: 'You cannot change your own role' });
  }
  // Only an owner or admin grants a role (core refuses anyone else too).
  if (!sessionHolds(req.user, 'admin:full')) {
    return res.status(403).json({ success: false, error: 'Only an owner or administrator can grant roles' });
  }
  try {
    const target = await db.query(
      `SELECT account_id, email, role, role_names FROM person_directory
        WHERE id = $1 AND organization_id = $2 AND status IS DISTINCT FROM 'deleted'`,
      [userId, req.user!.organizationId]
    );
    const row = target.rows[0];
    if (!row) return res.status(404).json({ success: false, error: 'User not found' });
    if (!row.account_id) {
      return res.status(400).json({ success: false, error: 'This person has no Helios account, so cannot hold a role.' });
    }
    const before: string[] = Array.isArray(row.role_names) ? row.role_names : [];
    // Taking owner or administrator away is refused for the last of either.
    const losesAdmin = row.role === 'admin' && role !== 'admin' && role !== 'owner';
    const losesOwner = before.includes('owner') && role !== 'owner';
    if (losesAdmin || losesOwner) {
      const d = await checkTarget(req.user!.userId, userId, { removesAccess: true });
      if (!d.ok) return res.status(d.status ?? 403).json({ success: false, code: d.code, error: d.error });
    }
    await db.inTransaction(async () => {
      await setBuiltInRole(userId, role as BuiltInRoleName, req.user!.userId);
      await securityAudit.logRequired({
        action: AuditActions.ACCOUNT_ROLE_CHANGE,
        actionCategory: 'admin',
        actorId: req.user?.userId,
        actorEmail: req.user?.email,
        actorIp: req.ip || undefined,
        actorUserAgent: req.get('User-Agent') || undefined,
        targetType: 'user',
        targetId: userId,
        targetIdentifier: row.email,
        organizationId: req.user!.organizationId,
        outcome: 'success',
        changesBefore: { roles: before },
        changesAfter: { role },
      });
    });
    forgetRequestAccess(userId);
    const after = await db.query('SELECT id, email, first_name, last_name, role, role_names FROM person_directory WHERE id = $1', [userId]);
    return res.json({ success: true, data: after.rows[0] });
  } catch (error: any) {
    // Core's grant rules (only an owner grants owner, the last owner stays).
    if (error?.code === '42501') {
      return res.status(403).json({ success: false, error: 'This role change is not allowed for you.' });
    }
    logger.error('Failed to change a role', safeErrorFields(error));
    return res.status(500).json({ success: false, error: 'Failed to change the role' });
  }
});

// Demote an admin to regular user
router.post('/admins/demote/:userId', requirePermission('roles:write'), guardTarget('userId', { removesAccess: true }), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;

    // Get organizationId from authenticated user
    let organizationId = req.user?.organizationId;

    if (!organizationId) {
      const orgResult = await db.query('SELECT id FROM organizations LIMIT 1');
      if (orgResult.rows.length > 0) {
        organizationId = orgResult.rows[0].id;
      }
    }

    // Only an owner or admin removes a role (core refuses anyone else too).
    if (!sessionHolds(req.user, 'admin:full')) {
      return res.status(403).json({
        success: false,
        error: 'Only administrators can demote users'
      });
    }

    // Prevent self-demotion
    if (userId === req.user?.userId) {
      return res.status(400).json({
        success: false,
        error: 'You cannot demote yourself'
      });
    }

    // The last owner and the last administrator are kept by guardTarget
    // (lib/account-guard.ts) on this route.

    // Update user role to user.
    // AUDIT: the role change and its audit row are one transaction. If the
    // row cannot be written, the change is rolled back and the request fails.
    const result = await db.inTransaction(async () => {
      const found = await db.query(
        'SELECT id FROM person_directory WHERE id = $1 AND organization_id = $2',
        [userId, organizationId]
      );
      if (found.rows.length === 0) return found;
      await removeAdministrator(userId);
      const updated = await db.query(
        `SELECT id, email, first_name, last_name, role FROM person_directory WHERE id = $1`,
        [userId]
      );

      await securityAudit.logRequired({
        action: AuditActions.ACCOUNT_ROLE_CHANGE,
        actionCategory: 'admin',
        actorId: req.user?.userId,
        actorEmail: req.user?.email,
        actorIp: req.ip || undefined,
        actorUserAgent: req.get('User-Agent') || undefined,
        targetType: 'user',
        targetId: userId,
        targetIdentifier: updated.rows[0].email,
        organizationId: organizationId as string,
        outcome: 'success',
        changesAfter: { role: 'user', change: 'demoted_from_admin' },
      });
      return updated;
    });

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'User not found'
      });
    }

    // The person's open sessions carry the old role; the next request reads
    // the new one instead of waiting for the kept answer to age out.
    forgetRequestAccess(userId);

    logger.info('Admin demoted to user', {
      demotedUserId: userId,
      demotedBy: req.user?.userId
    });

    res.json({
      success: true,
      data: result.rows[0],
      message: 'Administrator demoted to regular user successfully'
    });
  } catch (error: any) {
    logger.error('Failed to demote admin', safeErrorFields(error));
    res.status(500).json({
      success: false,
      error: 'Failed to demote administrator'
    });
  }
});

/**
 * POST /api/v1/organization/users/:userId/block
 * Block user account (security lockout while maintaining delegation capability)
 */
router.post('/users/:userId/block', requirePermission('accounts:write'), guardTarget('userId', { removesAccess: true }), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const { reason, delegateTo, emailForwarding, dataTransfer } = req.body;

    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return res.status(401).json({ success: false, error: 'Organization ID not found' });
    }


    // Get user details
    const userResult = await db.query(
      'SELECT * FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const user = userResult.rows[0];

    // The last owner and the last administrator are kept by guardTarget
    // (lib/account-guard.ts) on this route.

    if (!user.google_workspace_id) {
      return res.status(400).json({
        success: false,
        error: 'Cannot block local-only user. Use suspend instead.'
      });
    }

    // Google steps run in this process through the Google proxy, as the
    // administrator making this request (same guards, scopes and audit).
    const google = googleAsCaller(req);
    const userPath = `admin/directory/v1/users/${encodeURIComponent(user.email)}`;
    const failedSteps: string[] = [];

    // Execute block operations
    const blockResult = {
      passwordReset: false,
      sessionsSignedOut: false,
      aspsRevoked: 0,
      tokensRevoked: 0,
      delegationEnabled: false,
      emailForwardingEnabled: false,
      dataTransferInitiated: false,
      groupsRemoved: 0,
      groupsNotRemoved: [] as string[]
    };

    const step = async (name: string, run: () => Promise<boolean>): Promise<boolean> => {
      try {
        const ok = await run();
        if (!ok) failedSteps.push(name);
        return ok;
      } catch (error: any) {
        logger.warn('Block step failed', { step: name, userEmail: user.email, error: error?.message });
        failedSteps.push(name);
        return false;
      }
    };
    const succeeded = (r: { status: number }) => r.status < 400;

    // 1. Generate random password
    const randomPassword = crypto.randomBytes(32).toString('base64').substring(0, 64);
    blockResult.passwordReset = await step('passwordReset', async () =>
      succeeded(await google('PATCH', userPath, { password: randomPassword, changePasswordAtNextLogin: false })));

    // 2. Sign out all sessions
    blockResult.sessionsSignedOut = await step('sessionsSignedOut', async () =>
      succeeded(await google('POST', `${userPath}/signOut`)));

    // 3. Revoke all ASPs
    await step('aspsRevoked', async () => {
      const list = await google('GET', `${userPath}/asps`);
      if (!succeeded(list)) return false;
      let allRevoked = true;
      for (const asp of ((list.body as any)?.items || [])) {
        if (succeeded(await google('DELETE', `${userPath}/asps/${encodeURIComponent(asp.codeId)}`))) {
          blockResult.aspsRevoked++;
        } else {
          allRevoked = false;
        }
      }
      return allRevoked;
    });

    // 4. Revoke all OAuth tokens
    await step('tokensRevoked', async () => {
      const list = await google('GET', `${userPath}/tokens`);
      if (!succeeded(list)) return false;
      let allRevoked = true;
      for (const token of ((list.body as any)?.items || [])) {
        if (succeeded(await google('DELETE', `${userPath}/tokens/${encodeURIComponent(token.clientId)}`))) {
          blockResult.tokensRevoked++;
        } else {
          allRevoked = false;
        }
      }
      return allRevoked;
    });

    // 5. Set up delegation if requested
    if (delegateTo) {
      blockResult.delegationEnabled = await step('delegationEnabled', async () =>
        succeeded(await google('POST', `gmail/v1/users/${encodeURIComponent(user.email)}/settings/delegates`, { delegateEmail: delegateTo })));
    }

    // 6. Set up email forwarding if requested
    if (emailForwarding?.enabled && emailForwarding?.forwardTo) {
      const { createHiddenForwardingGroup } = await import('../services/email-forwarding.service.js');
      blockResult.emailForwardingEnabled = await step('emailForwardingEnabled', async () =>
        (await createHiddenForwardingGroup(user, emailForwarding, google, organizationId)).success);
    }

    // 7. Transfer data if requested
    if (dataTransfer?.enabled && dataTransfer?.transferTo && dataTransfer?.items) {
      const { initiateDataTransfer } = await import('../services/data-transfer.service.js');
      blockResult.dataTransferInitiated = await step('dataTransferInitiated', async () =>
        (await initiateDataTransfer(user, dataTransfer, google)).success);
    }

    // 7.5. Remove the user from every Google group. A list that could not be
    // read, or a group the user could not be removed from, fails the step and
    // is named: neither may pass as "no groups".
    await step('groupsRemoved', async () => {
      const { googleWorkspaceService } = await import('../services/google-workspace.service.js');
      const userGroupsResult = await googleWorkspaceService.getUserGroups(organizationId, user.google_workspace_id);
      if (!userGroupsResult.success) {
        logger.warn('Could not list the user\'s groups during block', { userEmail: user.email, error: userGroupsResult.error });
        return false;
      }
      for (const group of userGroupsResult.data as Array<{ id: string; email?: string }>) {
        const removeResult = await googleWorkspaceService.removeUserFromGroup(organizationId, user.email, group.id);
        if (removeResult.success) {
          blockResult.groupsRemoved++;
        } else {
          blockResult.groupsNotRemoved.push(group.email || group.id);
        }
      }
      logger.info('Completed group removal during block', {
        userEmail: user.email,
        groupsRemoved: blockResult.groupsRemoved,
        groupsNotRemoved: blockResult.groupsNotRemoved,
      });
      return blockResult.groupsNotRemoved.length === 0;
    });

    // 8. Block in Helios: a block is a suspension of the Helios account, with
    // the reason kept on it.
    await suspendAccount(userId, req.user?.userId || null, reason || 'Security lockout', 'blocked');
    await endSessions(userId);

    // 9. Create security event
    await db.query(`
      INSERT INTO security_events (
        organization_id,
        event_type,
        severity,
        user_id,
        user_email,
        title,
        description,
        details,
        source
      ) VALUES ($1, 'user_blocked', 'warning', $2, $3, $4, $5, $6, 'helios')
    `, [
      organizationId,
      userId,
      user.email,
      `User account blocked: ${user.first_name} ${user.last_name}`,
      `Account blocked by ${req.user?.email}. Reason: ${reason || 'Security lockout'}`,
      JSON.stringify({
        blockedBy: req.user?.email,
        reason,
        delegateTo,
        emailForwardingEnabled: blockResult.emailForwardingEnabled,
        dataTransferInitiated: blockResult.dataTransferInitiated,
        groupsRemoved: blockResult.groupsRemoved,
        groupsNotRemoved: blockResult.groupsNotRemoved,
        failedSteps
      })
    ]);

    logger.info('User account blocked', {
      userId,
      userEmail: user.email,
      blockedBy: req.user?.email,
      delegationEnabled: blockResult.delegationEnabled,
      groupsRemoved: blockResult.groupsRemoved
    });

    // Helios has blocked the account and ended its sessions either way; say
    // plainly when Google did not do its part, so the account is not left
    // usable in Google behind a success message.
    if (failedSteps.length > 0) {
      logger.warn('User blocked in Helios; Google Workspace steps failed', { userId, userEmail: user.email, failedSteps });
      return res.status(502).json({
        success: false,
        error: 'Blocked in Helios, but some Google Workspace steps failed',
        failedSteps,
        data: blockResult
      });
    }

    res.json({
      success: true,
      message: 'User account blocked successfully',
      data: blockResult
    });

  } catch (error: any) {
    logger.error('Failed to block user', { error: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      error: 'Failed to block user',
      message: error.message
    });
  }
});

// ==========================================
// DELEGATE VALIDATION & DATA TRANSFER
// ==========================================


/**
 * @openapi
 * /api/v1/organization/users/{userId}/transfer:
 *   post:
 *     summary: Initiate data transfer from one user to another
 *     description: Transfer Drive and/or Calendar data to another user
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *         description: UUID of the source user
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - toUserId
 *               - applications
 *             properties:
 *               toUserId:
 *                 type: string
 *                 description: UUID or email of the target user
 *               applications:
 *                 type: array
 *                 items:
 *                   type: string
 *                   enum: [drive, calendar]
 *                 description: Applications to transfer
 *     responses:
 *       200:
 *         description: Transfer initiated
 *       400:
 *         description: Invalid request
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: User not found
 */
router.post('/users/:userId/transfer', requirePermission('data_transfers:write'), guardTarget('userId'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const { toUserId, applications } = req.body;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return res.status(401).json({ success: false, error: 'Organization ID not found' });
    }


    if (!toUserId || !applications || !Array.isArray(applications) || applications.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'toUserId and applications array are required'
      });
    }

    // Get source user
    const sourceResult = await db.query(
      'SELECT * FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (sourceResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Source user not found' });
    }

    const sourceUser = sourceResult.rows[0];

    // Get target user (by UUID or email)
    let targetEmail: string;
    let targetPersonId: string | null = null;
    const targetResult = await db.query(
      'SELECT id, email FROM person_directory WHERE (id::text = $1 OR LOWER(email) = LOWER($1)) AND organization_id = $2',
      [toUserId, organizationId]
    );

    if (targetResult.rows.length > 0) {
      targetEmail = targetResult.rows[0].email;
      targetPersonId = targetResult.rows[0].id;
    } else {
      // Assume it's an email if not found by UUID
      targetEmail = toUserId;
    }

    // Recorded before the transfer starts; refused when it cannot be. The
    // receiving person is kept by id (an outside address only when there is no person).
    const audit = await beginAudit(req, {
      action: 'data_transfer.create',
      targetType: 'person',
      targetId: userId,
      targetIdentifier: sourceUser.email,
      changesBefore: {
        to_person_id: targetPersonId,
        ...(targetPersonId ? {} : { to_address: targetEmail }),
        applications,
      },
    });
    if (!audit) return res.status(500).json({ success: false, error: AUDIT_REFUSAL });
    closeAuditOnFinish(res, audit);

    // Initiate transfer via Google Admin API
    const { initiateDataTransfer } = await import('../services/data-transfer.service.js');
    const transferResult = await initiateDataTransfer(
      sourceUser,
      {
        enabled: true,
        transferTo: targetEmail,
        items: applications
      },
      googleAsCaller(req)
    );

    if (!transferResult.success) {
      return res.status(400).json({
        success: false,
        error: transferResult.error || 'Data transfer failed'
      });
    }

    await audit.done('success', { changesAfter: { transfer_id: transferResult.transferId } });

    res.json({
      success: true,
      data: {
        transferId: transferResult.transferId,
        sourceEmail: sourceUser.email,
        targetEmail,
        applications,
        status: 'initiated'
      },
      message: `Data transfer initiated from ${sourceUser.email} to ${targetEmail}`
    });
  } catch (error: any) {
    logger.error('Error initiating data transfer', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to initiate data transfer' });
  }
});

/**
 * @openapi
 * /api/v1/organization/users/{userId}/reassign-reports:
 *   post:
 *     summary: Reassign direct reports to new managers
 *     description: Reassign direct reports when a manager is being offboarded
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *         description: UUID of the departing manager
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               mode:
 *                 type: string
 *                 enum: [all_to_one, individual]
 *                 description: Reassignment mode
 *               targetManagerId:
 *                 type: string
 *                 description: UUID of new manager (for all_to_one mode)
 *               assignments:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     reportId:
 *                       type: string
 *                     newManagerId:
 *                       type: string
 *                 description: Individual assignments (for individual mode)
 *     responses:
 *       200:
 *         description: Reports reassigned
 *       400:
 *         description: Invalid request
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 */
router.post('/users/:userId/reassign-reports', requirePermission('people:write'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const { mode, targetManagerId, assignments } = req.body;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return res.status(401).json({ success: false, error: 'Organization ID not found' });
    }


    // Validate inputs
    if (!mode || (mode !== 'all_to_one' && mode !== 'individual')) {
      return res.status(400).json({
        success: false,
        error: 'mode must be either "all_to_one" or "individual"'
      });
    }

    if (mode === 'all_to_one' && !targetManagerId) {
      return res.status(400).json({
        success: false,
        error: 'targetManagerId is required for all_to_one mode'
      });
    }

    if (mode === 'individual' && (!assignments || !Array.isArray(assignments) || assignments.length === 0)) {
      return res.status(400).json({
        success: false,
        error: 'assignments array is required for individual mode'
      });
    }

    // The target rule for each person whose manager changes.
    const reports = await db.query(
      'SELECT id FROM people WHERE reports_to_id = $1 AND organization_id = $2 AND deleted_at IS NULL',
      [userId, organizationId],
    );
    const moving: string[] = mode === 'all_to_one'
      ? reports.rows.map((r: { id: string }) => r.id)
      : (assignments as Array<{ reportId?: string }>).map((a) => String(a?.reportId ?? '')).filter(Boolean);
    for (const reportId of moving) {
      const d = await checkTarget(req.user!.userId, reportId);
      if (!d.ok && d.status !== 404) return res.status(d.status ?? 403).json({ success: false, code: d.code, error: d.error });
    }

    // Get current direct reports
    let reassignedCount = 0;
    let results: any[] = [];
    let totalReports = 0;
    try {
      const r = await orgPolicyService.reassignDirectReports(
        organizationId,
        userId,
        mode === 'all_to_one' ? { mode: 'all_to_one', targetManagerId } : { mode: 'individual', assignments }
      );
      reassignedCount = r.reassignedCount;
      results = r.results;
      totalReports = r.totalReports;
    } catch (e: any) {
      return res.status(400).json({ success: false, error: e.message });
    }
    const directReports = { length: totalReports };

    await securityAudit.log({
      action: 'person.direct_reports.reassign',
      actorId: req.user?.userId,
      actorEmail: req.user?.email,
      actorIp: req.ip || undefined,
      targetType: 'person',
      targetId: userId,
      targetIdentifier: `Reassigned ${reassignedCount} direct reports`,
      organizationId,
      requestId: auditRequestId(req),
      outcome: 'success',
      changesAfter: {
        mode,
        targetManagerId: mode === 'all_to_one' ? targetManagerId : null,
        totalReports: directReports.length,
        reassignedCount,
        results
      },
    });

    res.json({
      success: true,
      data: {
        totalReports: directReports.length,
        reassignedCount,
        results
      },
      message: `Successfully reassigned ${reassignedCount} of ${directReports.length} direct reports`
    });
  } catch (error: any) {
    logger.error('Error reassigning direct reports', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to reassign direct reports' });
  }
});

/**
 * @openapi
 * /api/v1/organization/users/{userId}/email-settings:
 *   get:
 *     summary: Get email settings for a user
 *     description: Returns current email forwarding, vacation responder, and delegate settings
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: The user ID
 *     responses:
 *       200:
 *         description: Email settings retrieved successfully
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/users/:userId/email-settings', requirePermission('mail_forwarding:write'), guardTarget('userId'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return res.status(401).json({ success: false, error: 'Organization ID not found' });
    }

    // Get user
    const userResult = await db.query(
      'SELECT id, email, first_name, last_name FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (!userResult.rows[0]) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const user = userResult.rows[0];

    // Get email settings from Google Workspace
    const googleWorkspaceService = await import('../services/google-workspace.service.js');
    const gwService = new googleWorkspaceService.GoogleWorkspaceService();

    const settingsResult = await gwService.getEmailSettings(organizationId, user.email);

    if (!settingsResult.success) {
      return res.status(500).json({
        success: false,
        error: settingsResult.error || 'Failed to retrieve email settings'
      });
    }

    // Get delegates list
    const delegatesResult = await gwService.listGmailDelegates(organizationId, user.email);

    res.json({
      success: true,
      data: {
        userId,
        email: user.email,
        forwarding: settingsResult.settings?.forwarding,
        vacation: settingsResult.settings?.vacation,
        delegates: delegatesResult.success ? delegatesResult.delegates : [],
        delegateCount: settingsResult.settings?.delegateCount || 0,
        maxDelegates: 25 // Google's limit
      }
    });
  } catch (error: any) {
    logger.error('Error getting email settings', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to get email settings' });
  }
});

/**
 * @openapi
 * /api/v1/organization/users/{userId}/email-settings:
 *   post:
 *     summary: Update email settings for a user
 *     description: Configure email forwarding, vacation responder, and delegates for a user
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: The user ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               forwarding:
 *                 type: object
 *                 properties:
 *                   enabled:
 *                     type: boolean
 *                   forwardTo:
 *                     type: string
 *                     format: email
 *               vacation:
 *                 type: object
 *                 properties:
 *                   enabled:
 *                     type: boolean
 *                   subject:
 *                     type: string
 *                   message:
 *                     type: string
 *               addDelegates:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: email
 *               removeDelegates:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: email
 *     responses:
 *       200:
 *         description: Email settings updated successfully
 *       400:
 *         $ref: '#/components/responses/ValidationError'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.post('/users/:userId/email-settings', requirePermission('mail_forwarding:write'), guardTarget('userId'), async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const organizationId = req.user?.organizationId;
    const { forwarding, vacation, addDelegates, removeDelegates } = req.body;

    if (!organizationId) {
      return res.status(401).json({ success: false, error: 'Organization ID not found' });
    }

    // Get user
    const userResult = await db.query(
      'SELECT id, email, first_name, last_name FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (!userResult.rows[0]) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const user = userResult.rows[0];

    // Recorded before anything changes in Gmail; refused when it cannot be.
    // Forwarding and delegates decide who can read this mailbox, so their
    // addresses are kept; the person is the row's target.
    const audit = await beginAudit(req, {
      action: 'settings.email.update',
      targetType: 'person',
      targetId: userId,
      targetIdentifier: user.email,
      changesBefore: {
        forwarding: forwarding ? { enabled: forwarding.enabled, forward_to: forwarding.forwardTo } : undefined,
        vacation: vacation ? { enabled: vacation.enabled } : undefined,
        delegates_add: Array.isArray(addDelegates) ? addDelegates : undefined,
        delegates_remove: Array.isArray(removeDelegates) ? removeDelegates : undefined,
      },
    });
    if (!audit) return res.status(500).json({ success: false, error: AUDIT_REFUSAL });
    closeAuditOnFinish(res, audit);

    const googleWorkspaceService = await import('../services/google-workspace.service.js');
    const gwService = new googleWorkspaceService.GoogleWorkspaceService();

    const results: {
      forwarding?: { success: boolean; error?: string };
      vacation?: { success: boolean; error?: string };
      delegatesAdded?: Array<{ email: string; success: boolean; error?: string }>;
      delegatesRemoved?: Array<{ email: string; success: boolean; error?: string }>;
    } = {};

    // Handle forwarding
    if (forwarding !== undefined) {
      if (forwarding.enabled && forwarding.forwardTo) {
        const allowed = ['leaveInInbox', 'archive', 'trash', 'markRead'];
        results.forwarding = await gwService.setupEmailForwarding(
          organizationId,
          user.email,
          forwarding.forwardTo,
          allowed.includes(forwarding.disposition) ? forwarding.disposition : 'leaveInInbox'
        );
      } else if (forwarding.enabled === false) {
        results.forwarding = await gwService.disableEmailForwarding(
          organizationId,
          user.email
        );
      }
    }

    // Handle vacation responder
    if (vacation !== undefined) {
      if (vacation.enabled && vacation.subject && vacation.message) {
        results.vacation = await gwService.setVacationResponder(
          organizationId,
          user.email,
          {
            subject: vacation.subject,
            body: vacation.message,
            restrictToContacts: vacation.restrictToContacts || false,
            restrictToDomain: vacation.restrictToDomain || false
          }
        );
      } else if (vacation.enabled === false) {
        results.vacation = await gwService.disableVacationResponder(
          organizationId,
          user.email
        );
      }
    }

    // Handle adding delegates (with 25 delegate limit check)
    if (addDelegates && Array.isArray(addDelegates) && addDelegates.length > 0) {
      // Check current delegate count
      const currentDelegates = await gwService.listGmailDelegates(organizationId, user.email);
      const currentCount = currentDelegates.delegates?.length || 0;

      if (currentCount + addDelegates.length > 25) {
        return res.status(400).json({
          success: false,
          error: `Cannot add ${addDelegates.length} delegates. Current count: ${currentCount}, maximum: 25`
        });
      }

      results.delegatesAdded = [];
      for (const delegateEmail of addDelegates) {
        const result = await gwService.addGmailDelegate(organizationId, user.email, delegateEmail);
        results.delegatesAdded.push({
          email: delegateEmail,
          success: result.success,
          error: result.error
        });
      }
    }

    // Handle removing delegates
    if (removeDelegates && Array.isArray(removeDelegates) && removeDelegates.length > 0) {
      results.delegatesRemoved = [];
      for (const delegateEmail of removeDelegates) {
        const result = await gwService.removeGmailDelegate(organizationId, user.email, delegateEmail);
        results.delegatesRemoved.push({
          email: delegateEmail,
          success: result.success,
          error: result.error
        });
      }
    }

    // The outcome: every part done, some, or none.
    const parts = [
      results.forwarding, results.vacation,
      ...(results.delegatesAdded ?? []), ...(results.delegatesRemoved ?? []),
    ].filter((p): p is { success: boolean; error?: string } => Boolean(p));
    const failed = parts.filter((p) => !p.success).length;
    await audit.done(failed === 0 ? 'success' : failed === parts.length ? 'failure' : 'partial', {
      changesAfter: {
        forwarding: results.forwarding ? { success: results.forwarding.success } : undefined,
        vacation: results.vacation ? { success: results.vacation.success } : undefined,
        delegates_added: results.delegatesAdded?.map((d) => ({ email: d.email, success: d.success })),
        delegates_removed: results.delegatesRemoved?.map((d) => ({ email: d.email, success: d.success })),
      },
      ...(failed > 0 ? { errorMessage: `${failed} of ${parts.length} changes failed` } : {}),
    });

    res.json({
      success: true,
      data: {
        userId,
        email: user.email,
        results
      },
      message: 'Email settings updated'
    });
  } catch (error: any) {
    logger.error('Error updating email settings', { error: error.message });
    res.status(500).json({ success: false, error: 'Failed to update email settings' });
  }
});

/**
 * GET /organization/delegations
 * Org-wide Gmail delegation overview: for each Google-linked mailbox, its
 * delegates. Returns only mailboxes that HAVE at least one delegate. Iterates the
 * directory (one Gmail API call per mailbox), which is fine at typical org sizes;
 * a very large org would want caching/pagination.
 */
/**
 * Google Workspace licence for ONE user: read, assign/switch, remove.
 * Reaches Google first; the local inventory is a cache that the next sync refreshes.
 */
async function loadGoogleBoundUser(req: Request, res: Response): Promise<{ organizationId: string; email: string } | null> {
  const organizationId = req.user?.organizationId;
  if (!organizationId) { res.status(401).json({ success: false, error: 'Organization ID not found' }); return null; }
  const { userId } = req.params;
  const r = await db.query(
    `SELECT email, google_workspace_id FROM person_directory WHERE id = $1 AND organization_id = $2`,
    [userId, organizationId]
  );
  if (r.rows.length === 0) { res.status(404).json({ success: false, error: 'User not found' }); return null; }
  if (!r.rows[0].google_workspace_id) { res.status(400).json({ success: false, error: 'User is not bound to Google Workspace' }); return null; }
  return { organizationId, email: r.rows[0].email };
}

router.get('/users/:userId/google-license', requirePermission('platform_licenses:read'), async (req: Request, res: Response) => {
  try {
    const u = await loadGoogleBoundUser(req, res);
    if (!u) return;
    const result = await googleWorkspaceService.getUserGoogleLicenses(u.organizationId, u.email);
    if (!result.success) return res.status(502).json({ success: false, error: result.error });
    return res.json({ success: true, data: { email: u.email, licenses: result.licenses } });
  } catch (error: any) {
    logger.error('Failed to read Google licence', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to read Google licence' });
  }
});

router.put('/users/:userId/google-license', requirePermission('platform_licenses:write'), guardTarget('userId'), async (req: Request, res: Response) => {
  try {
    const u = await loadGoogleBoundUser(req, res);
    if (!u) return;
    const skuId = String(req.body?.skuId || '').trim();
    const productId = String(req.body?.productId || 'Google-Apps').trim();
    if (!skuId) return res.status(400).json({ success: false, error: 'skuId is required' });
    const result = await googleWorkspaceService.assignGoogleLicense(u.organizationId, u.email, skuId, productId);
    if (!result.success) {
      const refusal = explainLicenceRefusal('assign', result.error, result.googleStatus);
      return res.status(refusal.status).json({
        success: false,
        error: refusal.message,
        reason: refusal.reason,
        googleStatus: refusal.googleStatus ?? null,
      });
    }
    await activityTracker.trackUserChange(u.organizationId, req.params.userId, req.user?.userId || '', req.user?.email || '', 'updated', {
      googleLicense: { productId, skuId, action: result.action }
    });
    return res.json({ success: true, data: { email: u.email, productId, skuId, action: result.action } });
  } catch (error: any) {
    logger.error('Failed to assign Google licence', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to assign Google licence' });
  }
});

router.delete('/users/:userId/google-license', requirePermission('platform_licenses:write'), guardTarget('userId'), async (req: Request, res: Response) => {
  try {
    const u = await loadGoogleBoundUser(req, res);
    if (!u) return;
    const skuId = String(req.query.skuId || req.body?.skuId || '').trim();
    const productId = String(req.query.productId || req.body?.productId || 'Google-Apps').trim();
    if (!skuId) return res.status(400).json({ success: false, error: 'skuId is required' });
    const result = await googleWorkspaceService.removeGoogleLicense(u.organizationId, u.email, skuId, productId);
    if (!result.success) {
      const refusal = explainLicenceRefusal('remove', result.error, result.googleStatus);
      return res.status(refusal.status).json({
        success: false,
        error: refusal.message,
        reason: refusal.reason,
        googleStatus: refusal.googleStatus ?? null,
      });
    }
    await activityTracker.trackUserChange(u.organizationId, req.params.userId, req.user?.userId || '', req.user?.email || '', 'updated', {
      googleLicense: { productId, skuId, action: 'removed' }
    });
    return res.json({ success: true, data: { email: u.email, productId, skuId, action: 'removed' } });
  } catch (error: any) {
    logger.error('Failed to remove Google licence', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to remove Google licence' });
  }
});

router.get('/delegations', requirePermission('mail_delegates:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return res.status(400).json({ success: false, error: 'Organization not found' });
    const users = await db.query(
      `SELECT email FROM person_directory
        WHERE organization_id = $1 AND google_workspace_id IS NOT NULL
        ORDER BY email`,
      [organizationId]
    );
    const delegations: Array<{ mailbox: string; delegates: Array<{ email: string; verificationStatus: string }> }> = [];
    const errors: Array<{ mailbox: string; error: string }> = [];
    for (const u of users.rows) {
      const r = await googleWorkspaceService.listGmailDelegates(organizationId, u.email);
      if (r.success) {
        if (r.delegates && r.delegates.length) delegations.push({ mailbox: u.email, delegates: r.delegates });
      } else if (r.error) {
        errors.push({ mailbox: u.email, error: r.error });
      }
    }
    return res.json({ success: true, data: { delegations, mailboxesChecked: users.rows.length, errors } });
  } catch (error: any) {
    logger.error('Failed to list org delegations', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to list delegations' });
  }
});

/** POST /organization/delegations { mailbox, delegateEmail } — add a Gmail delegate. */
router.post('/delegations', requirePermission('mail_delegates:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { mailbox, delegateEmail } = req.body || {};
    if (!organizationId || !mailbox || !delegateEmail) {
      return res.status(400).json({ success: false, error: 'mailbox and delegateEmail are required' });
    }
    // The target rule applies to the mailbox's person (a mailbox with no
    // person in Helios, such as a shared mailbox, is not protected here).
    const mailboxCheck = await checkTarget(req.user!.userId, String(mailbox));
    if (!mailboxCheck.ok && mailboxCheck.status !== 404) {
      return res.status(mailboxCheck.status ?? 403).json({ success: false, code: mailboxCheck.code, error: mailboxCheck.error });
    }
    const result = await changeMailDelegation(req, 'add', mailbox, delegateEmail);
    if (!result.success) return res.status(400).json({ success: false, error: result.error });
    return res.json({ success: true, data: { mailbox, delegateEmail } });
  } catch (error: any) {
    logger.error('Failed to add delegate', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to add delegate' });
  }
});

/** DELETE /organization/delegations { mailbox, delegateEmail } — remove a Gmail delegate. */
router.delete('/delegations', requirePermission('mail_delegates:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { mailbox, delegateEmail } = req.body || {};
    if (!organizationId || !mailbox || !delegateEmail) {
      return res.status(400).json({ success: false, error: 'mailbox and delegateEmail are required' });
    }
    // The target rule applies to the mailbox's person (a mailbox with no
    // person in Helios, such as a shared mailbox, is not protected here).
    const mailboxCheck = await checkTarget(req.user!.userId, String(mailbox));
    if (!mailboxCheck.ok && mailboxCheck.status !== 404) {
      return res.status(mailboxCheck.status ?? 403).json({ success: false, code: mailboxCheck.code, error: mailboxCheck.error });
    }
    const result = await changeMailDelegation(req, 'remove', mailbox, delegateEmail);
    if (!result.success) return res.status(400).json({ success: false, error: result.error });
    return res.json({ success: true, data: { mailbox, delegateEmail } });
  } catch (error: any) {
    logger.error('Failed to remove delegate', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to remove delegate' });
  }
});

/**
 * GET /organization/license-limits — the admin-configured "available licenses"
 * per platform, used to drive the dashboard license cards + limit banners.
 * null means "use the provider-reported total" (or, for Google whose total is
 * not reliably reported, means "not tracked"). Stored as a single JSON setting.
 */
router.get('/license-limits', requirePermission('platform_licenses:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return res.status(400).json({ success: false, error: 'Organization not found' });
    const result = await db.query(
      `SELECT value FROM organization_settings WHERE organization_id = $1 AND key = 'license_limits'`,
      [organizationId]
    );
    let limits: { google: number | null; microsoft: number | null } = { google: null, microsoft: null };
    if (result.rows[0]?.value) {
      try { limits = { ...limits, ...JSON.parse(result.rows[0].value) }; } catch { /* keep defaults */ }
    }
    return res.json({ success: true, data: limits });
  } catch (error: any) {
    logger.error('Failed to get license limits', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to get license limits' });
  }
});

/** PUT /organization/license-limits { google, microsoft } — set the per-platform
 * available-license counts. null/empty clears a platform (falls back to provider
 * total). This is display-only guidance and NEVER enforces a hard cap. */
router.put('/license-limits', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return res.status(400).json({ success: false, error: 'Organization not found' });
    const norm = (v: any): number | null => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return null;
      return Math.floor(n);
    };
    const value = JSON.stringify({ google: norm(req.body?.google), microsoft: norm(req.body?.microsoft) });
    await db.query(
      `INSERT INTO organization_settings (organization_id, key, value)
       VALUES ($1, 'license_limits', $2)
       ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [organizationId, value]
    );
    return res.json({ success: true, data: JSON.parse(value) });
  } catch (error: any) {
    logger.error('Failed to set license limits', { error: error.message });
    return res.status(500).json({ success: false, error: 'Failed to set license limits' });
  }
});

export default router;