import { requirePermission } from '../middleware/require-permission.js';
import { guardTarget } from '../lib/account-guard.js';
import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { db } from '../database/connection.js';
import { addGroupMember, requestActor, requestContext } from '../lib/group-members.js';
import { logger } from '../utils/logger.js';
import { startSessionAfterSetup } from '../lib/setup-sign-in.js';
import { googleAsCaller } from '../lib/in-process-request.js';
import { authenticateToken, optionalAuth } from '../middleware/auth.js';
import { ADMIN_ROLES, sessionHolds } from '../utils/roles.js';
import { setupTokenStore, presentedSetupToken } from '../services/setup-token.service.js';
import { PasswordSetupService } from '../services/password-setup.service.js';
import { queuedReasonText, type EmailOutcome } from '../services/email-queue.service.js';
import { syncScheduler } from '../services/sync-scheduler.service.js';
import { orgPolicyService, ReassignInputError, type ReassignInput } from '../services/org-policy.service.js';
import { userSnapshotService } from '../services/user-snapshot.service.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { microsoftGraphService, chooseUpnDomain } from '../services/microsoft-graph.service.js';
import { activityTracker } from '../services/activity-tracker.service.js';
import { securityAudit, AuditActions } from '../services/security-audit.service.js';
import { auditRequestId, beginAudit, closeAuditOnFinish, AUDIT_REFUSAL } from '../lib/audited-change.js';
import { changeMailDelegation } from '../lib/mail-delegation.js';
import { inParallel } from '../lib/in-parallel.js';
import { heliosIdOnly } from '../lib/person-id-param.js';
import { withinTime } from '../lib/time-limit.js';
import { forgetAllowedImpersonationDomains } from '../lib/google-delegation-subject.js';
import {
  administratorsAbleToSignIn, checkOrganizationDomain, LOCKOUT_REFUSAL, replaceGoogleDomainRule,
} from '../lib/organization-domain.js';
import { auditActorOf } from '../lib/audit-actor.js';
import {
  badRequest, conflict, fail, isUuid, listReply, notFound, ok, pageOf, readListQuery, serverError, unauthorized,
} from '../lib/api-reply.js';
import { RETIRED_PERSON_FIELDS, refuseRetiredNames, retiredNamesCheck } from '../lib/retired-names.js';
import { RETIRED_OWNED_FIELDS } from '../lib/field-ownership.js';
import { retiredReportsToName, retiredReportsToMessage } from '../lib/reports-to.js';
import type { MicrosoftUserChanges } from '../lib/microsoft-graph-user.js';
import { retiredJobTitleName, retiredJobTitleMessage } from '../lib/job-title.js';
import {
  ORGANIZATION_ITEM_COLUMNS, organizationItem, PERSON_ITEM_COLUMNS, PERSON_ITEM_FROM, personItem,
} from '../lib/core-items.js';
import {
  PERSON_DETAILS_COLUMNS, googleModuleEnabled, personDetails, unlinkedGoogleAccount, withGoogleCache,
} from '../lib/person-details.js';
import { noticesFor, setNotices, type NewNotice, type PersonNotice, type PersonNoticeCode } from '../lib/person-notices.js';

import { cacheService } from '../services/cache.service.js';
import { loadSyncSettings, saveSyncSettings, resolveDeletionAction, SyncSettingsError } from '../lib/sync-settings.js';
import { fieldDriftService } from '../services/field-drift.service.js';
import { ACCOUNT_PURPOSE_LABELS, isAccountPurpose } from '../lib/account-purpose.js';
import { isEmailFormat } from '../utils/email-format.js';
import { explainLicenceRefusal } from '../lib/google-licence-errors.js';
import { storeInitialPassword } from '../lib/initial-password-store.js';
import { isGoogleSetupRefusal, waitForGoogleSetup } from '../lib/google-setup.js';
import { endSessions, forgetRequestAccess } from '../lib/session-gate.js';
import {
  createPerson, updatePerson, deletePerson, restorePerson, PersonWriteError,
  upsertPlatformAccount, unlinkPlatformAccount, setPlatformState, liftPlatformSuspension, type PersonContactBody, type PersonDirectoryBody,
} from '../lib/person-store.js';
import {
  createAccount, setPassword, bootstrapOwner, grantRole, revokeRole,
  suspendAccount, reinstateAccount, isBlocked, settleNewAccount,
} from '../lib/accounts.js';
import { cancelUnusedSetupLinks } from '../lib/setup-link.js';
import { DELETION_SENT, deletionSent, isRunning, MADE_ACTIVE, plannedOffboardings, REMOVED_ACCOUNTS_KEPT, RESTORED, stillPlanned, stopOffboardings } from '../lib/unfinished-offboardings.js';
import { syncBuiltInRoles, setBuiltInRole } from '../lib/role-store.js';
import { GRANTABLE_BUILT_IN_ROLES, type BuiltInRoleName } from '../lib/roles.js';
import { checkTarget } from '../lib/account-guard.js';
import { asGoogleAccountId, asMicrosoftAccountId, NOT_AN_ACCOUNT_ID, type GoogleAccount, type GoogleAccountId, type GooglePrimaryAddress } from '../lib/vendor-account.js';
import { linkedMailboxes, mailDelegate, namedMailbox, personMailbox, refusedOnAccount, type MailboxRefusal } from '../lib/mailbox-account.js';
import { unfinishedChange } from '../lib/account-address.js';
import { changeEmail } from '../lib/email-change.js';
import { AccountLinkTakenError, checkAccountLink, storeAccountLink, type CheckedAccount } from '../lib/account-link.js';
import { refuseForbidden, refusePermission, refuseTarget } from '../lib/refusals.js';
import { restoreOrgUnit } from '../lib/restore-org-unit.js';
import { accountMarkedDeleted, restoreMicrosoftAccount, RESTORE_UNCONFIRMED, type MicrosoftLink, type MicrosoftRestore } from '../lib/restore-microsoft.js';
import { safeErrorFields } from '../lib/safe-error-fields.js';
import { GOOGLE_WORKSPACE_PRODUCT, productOfSku } from '../config/google-license-skus.js';

const router = Router();

// The names these fields had before 1.0.0, refused with 400 (lib/retired-names.ts).
const refusedOldSetupToken = retiredNamesCheck({ setupToken: 'setup_token' });
const refusedOldSetupField = retiredNamesCheck({
  organizationName: 'organization_name',
  organizationDomain: 'organization_domain',
  adminEmail: 'admin_email',
  adminPassword: 'admin_password',
  adminFirstName: 'admin_first_name',
  adminLastName: 'admin_last_name',
});
const refuseOldSyncSettings = refuseRetiredNames({
  intervalSeconds: 'interval_seconds',
  autoSyncEnabled: 'auto_sync_enabled',
  deletionDefault: 'deletion_default',
  fieldOwnership: 'field_ownership',
});
const refusedOldOwnedField = retiredNamesCheck(RETIRED_OWNED_FIELDS);
const refuseOldPeopleQuery = refuseRetiredNames({ includeDeleted: 'include_deleted' });
const refuseOldCreateNames = refuseRetiredNames({
  ...RETIRED_PERSON_FIELDS,
  alternateEmail: 'alternate_email',
  passwordSetupMethod: 'password_setup_method',
  expiryHours: 'expiry_hours',
  createInGoogle: 'create_in_google',
  createInMicrosoft: 'create_in_microsoft',
  changePasswordAtNextLogin: 'change_password_at_next_login',
  licenseId: 'license_id',
  secondaryEmails: 'secondary_emails',
});
const refuseOldUpdateNames = refuseRetiredNames({
  ...RETIRED_PERSON_FIELDS,
  isActive: 'is_active',
  accountPurpose: 'account_purpose',
});
const refuseOldDeleteNames = refuseRetiredNames({ googleAction: 'google_action', reassignReports: 'reassign_reports' });
const refuseOldStatusNames = refuseRetiredNames({ reassignReports: 'reassign_reports' });
const refusedOldManager = retiredNamesCheck({ targetManagerId: 'target_manager_id' });
const refusedOldAssignment = retiredNamesCheck({ reportId: 'report_id', newManagerId: 'new_manager_id' });
/** Inside the reassignment sent with a delete, a status change or on its own. */
const refusedOldReassignment = (res: Response, reassignment: any): boolean =>
  refusedOldManager(res, reassignment) || refusedOldAssignment(res, reassignment?.assignments);
const refuseOldBlockNames = refuseRetiredNames({
  delegateTo: 'delegate_to',
  emailForwarding: 'email_forwarding',
  dataTransfer: 'data_transfer',
});
const refusedOldForwarding = retiredNamesCheck({ forwardTo: 'forward_to', autoReply: 'auto_reply' });
const refusedOldTransfer = retiredNamesCheck({ transferTo: 'transfer_to' });
const refuseOldTransferNames = refuseRetiredNames({ toUserId: 'to_person_id' });
const refuseOldEmailSettingNames = refuseRetiredNames({ addDelegates: 'add_delegates', removeDelegates: 'remove_delegates' });
const refusedOldVacation = retiredNamesCheck({ restrictToContacts: 'restrict_to_contacts', restrictToDomain: 'restrict_to_domain' });
const refuseOldLicenceNames = refuseRetiredNames({ skuId: 'sku_id', productId: 'product_id' });
const refuseOldDelegationNames = refuseRetiredNames({ delegateEmail: 'delegate_email' });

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
 *   (POST /organization/admins/promote/:person_id).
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
 *                 data:
 *                   type: object
 *                   properties:
 *                     is_setup_complete:
 *                       type: boolean
 *                       description: True if organization and admin exist
 *                     has_organization:
 *                       type: boolean
 *                     has_admin:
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

    ok(res, {
      is_setup_complete: orgCount > 0 && adminCount > 0,
      has_organization: orgCount > 0,
      has_admin: adminCount > 0
    });
  } catch (error) {
    logger.error('Failed to check setup status', error);
    serverError(res, 'Failed to check setup status');
  }
});

/**
 * @openapi
 * /organization/setup:
 *   post:
 *     operationId: set_up_organization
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
 *             required: [organization_name, organization_domain, admin_email, admin_password, admin_first_name, admin_last_name]
 *             properties:
 *               organization_name:
 *                 type: string
 *                 example: Acme Corp
 *               organization_domain:
 *                 type: string
 *                 example: acme.com
 *               admin_email:
 *                 type: string
 *                 format: email
 *                 example: admin@acme.com
 *               admin_password:
 *                 type: string
 *                 format: password
 *                 minLength: 8
 *               admin_first_name:
 *                 type: string
 *               admin_last_name:
 *                 type: string
 *     responses:
 *       200:
 *         description: Organization created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     message:
 *                       type: string
 *                     organization:
 *                       type: object
 *                     admin:
 *                       type: object
 *                     signed_in:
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
      organization_name: organizationName,
      organization_domain: organizationDomain,
      admin_email: adminEmail,
      admin_password: adminPassword,
      admin_first_name: adminFirstName,
      admin_last_name: adminLastName
    } = req.body;

    // Closed for good once an organization exists (checked before the token so
    // an installed system always answers 409, token or not).
    const alreadySetUp = await db.query('SELECT id FROM organizations LIMIT 1');
    if (alreadySetUp.rows.length > 0) {
      return conflict(res, 'Organization already exists');
    }

    // One-time setup token (services/setup-token.service.ts): printed to the
    // backend log at boot. Header X-Helios-Setup-Token or body `setup_token`
    // (its old name is refused here: it would read as no token at all).
    if (refusedOldSetupToken(res, req.body)) return;
    if (!setupTokenStore.verify(presentedSetupToken(req.headers, req.body))) {
      return fail(
        res,
        403,
        'forbidden',
        'A valid setup token is required. Find it in the backend logs: ' +
          "docker compose logs backend | grep 'setup token'"
      );
    }

    if (refusedOldSetupField(res, req.body)) return;

    // Validate input
    if (!organizationName || !organizationDomain || !adminEmail || !adminPassword || !adminFirstName || !adminLastName) {
      return badRequest(res, 'All fields are required', [{ message: 'All fields are required' }]);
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
      return conflict(res, 'Organization already exists');
    }

    // Check if admin already exists
    const existingAdmin = await db.query('SELECT id FROM accounts WHERE lower(email) = lower($1)', [adminEmail]);
    if (existingAdmin.rows.length > 0) {
      return conflict(res, 'Admin user already exists');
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
      return conflict(res, 'Organization already exists');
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

    ok(res, {
      message: 'Organization setup completed successfully',
      organization: {
        id: organization.id,
        name: organization.name,
        domain: organization.domain
      },
      admin: {
        id: admin.id,
        email: admin.email,
        first_name: admin.first_name,
        last_name: admin.last_name,
        role: admin.role
      },
      signed_in: signedIn
    });
  } catch (error) {
    logger.error('Failed to setup organization', error);
    serverError(res, 'Failed to setup organization');
  }
});

/**
 * @openapi
 * /organization/current:
 *   get:
 *     operationId: get_current_organization
 *     summary: Get current organization
 *     description: |
 *       Signed in: core's organization item (`organization.get`). Without a
 *       session: only `{ data: { name } }`, for the sign-in page.
 *     tags: [Organization]
 *     responses:
 *       200:
 *         description: "{ data: organization }"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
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
      // Core's organization item (organization.get).
      const result = await db.query(
        `SELECT ${ORGANIZATION_ITEM_COLUMNS} FROM organizations o WHERE o.id = $1`,
        [organizationId]
      );
      if (result.rows.length === 0) {
        return notFound(res, 'Organization not found');
      }
      return ok(res, organizationItem(result.rows[0]));
    }

    const result = await db.query('SELECT name FROM organizations ORDER BY created_at ASC LIMIT 1');

    if (result.rows.length === 0) {
      return notFound(res, 'Organization not found');
    }

    ok(res, { name: result.rows[0].name });
  } catch (error) {
    logger.error('Failed to get organization', error);
    serverError(res, 'Failed to get organization');
  }
});

// Update organization settings
router.put('/settings', requirePermission('organization:write'), async (req: Request, res: Response) => {
  try {
    const { name, domain } = req.body;
    const organizationId = req.user!.organizationId;

    // Validate input
    if (!name && !domain) {
      return badRequest(res, 'At least one field (name or domain) is required', [{ field: 'name', message: 'At least one field (name or domain) is required' }]);
    }

    // The domain decides who may sign in with Google: a plain, lower-case
    // domain name only (no address, scheme or path).
    let newDomain: string | undefined;
    if (domain !== undefined && domain !== null && domain !== '') {
      const checked = checkOrganizationDomain(domain);
      if (checked.message !== undefined) {
        return fail(res, 400, 'validation_failed', checked.message, {
          fields: [{ field: 'domain', message: checked.message }],
        });
      }
      newDomain = checked.domain;
    }

    // Read here for the audit's request row; the change itself is decided on
    // the row read again, locked, inside the transaction below.
    const current = await db.query('SELECT domain FROM organizations WHERE id = $1', [organizationId]);
    if (current.rows.length === 0) {
      return notFound(res, 'Organization not found');
    }
    const oldDomain: string | null = current.rows[0].domain ?? null;
    const domainChanged = newDomain !== undefined && newDomain !== oldDomain;

    // A domain change is recorded first (old and new), and refused when it cannot be.
    let audit: Awaited<ReturnType<typeof beginAudit>> = null;
    if (domainChanged) {
      audit = await beginAudit(req, {
        action: 'settings.organization_domain.update',
        targetType: 'organization',
        targetId: organizationId,
        targetIdentifier: newDomain!,
        changesBefore: { domain: oldDomain },
      });
      if (!audit) return serverError(res, AUDIT_REFUSAL);
      closeAuditOnFinish(res, audit);
    }

    // The update and the Google sign-in rule change together: the old
    // domain's rule goes and the new domain's is seeded, or neither happens.
    // The organization row is locked first, so two saves at once run one
    // after the other and each replaces the rule of the domain it replaces.
    type SaveOutcome = 'done' | 'not_found' | 'changed_meanwhile' | 'lockout';
    const outcome = await db.inTransaction(async (): Promise<SaveOutcome> => {
      const locked = await db.query('SELECT domain FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
      if (locked.rows.length === 0) return 'not_found';
      const lockedDomain: string | null = locked.rows[0].domain ?? null;
      const changesDomain = newDomain !== undefined && newDomain !== lockedDomain;
      // Changed by another save since the read above: this save's audit
      // rows would not describe what it does.
      if (changesDomain && !domainChanged) return 'changed_meanwhile';

      // Nobody who runs Helios could sign in afterwards: refused.
      if (changesDomain && (await administratorsAbleToSignIn(organizationId, newDomain!)) === 0) return 'lockout';

      const updates: string[] = [];
      const values: unknown[] = [];
      if (name) {
        values.push(name);
        updates.push(`name = $${values.length}`);
      }
      if (changesDomain) {
        values.push(newDomain);
        updates.push(`domain = $${values.length}`);
      }
      if (updates.length === 0) return 'done';
      values.push(organizationId);
      await db.query(
        `UPDATE organizations SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${values.length}`,
        values,
      );
      if (changesDomain) await replaceGoogleDomainRule(organizationId, lockedDomain);
      return 'done';
    });

    if (outcome === 'not_found') {
      return notFound(res, 'Organization not found');
    }
    if (outcome === 'changed_meanwhile') {
      return conflict(res, 'Not changed: the domain was changed at the same time. Reload the page and try again.');
    }
    if (outcome === 'lockout') {
      await audit?.done('blocked', { errorMessage: LOCKOUT_REFUSAL });
      return fail(res, 409, 'would_lock_out_admins', LOCKOUT_REFUSAL);
    }

    if (domainChanged) {
      forgetAllowedImpersonationDomains(organizationId);
      await audit!.done('success', { changesAfter: { domain: newDomain } });
    }

    logger.info('Organization settings updated', { organizationId, domainChanged });
    // Core's organization item (organization.update).
    const item = await db.query(
      `SELECT ${ORGANIZATION_ITEM_COLUMNS} FROM organizations o WHERE o.id = $1`,
      [organizationId]
    );
    ok(res, organizationItem(item.rows[0]));
  } catch (error) {
    logger.error('Failed to update organization settings', error);
    serverError(res, 'Failed to update organization settings');
  }
});

/**
 * GET /api/v1/organization/field-drift
 * Open differences between Helios and Google for owned profile fields.
 */
router.get('/field-drift', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Organization ID not found');
    return ok(res, await fieldDriftService.listOpen(organizationId));
  } catch (error: any) {
    logger.error('Failed to list field differences', { error: error.message });
    return serverError(res, 'Failed to list field differences');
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
    if (!organizationId || !adminId) return unauthorized(res, 'Not authenticated');
    const keep = req.body?.keep;
    if (keep !== 'helios' && keep !== 'google') {
      return badRequest(res, "keep must be 'helios' or 'google'");
    }
    // The target rule for the person the difference is about.
    const drift = await db.query(
      'SELECT user_id FROM user_field_drift WHERE id = $1 AND organization_id = $2',
      [req.params.id, organizationId],
    );
    if (drift.rows[0]?.user_id) {
      const d = await checkTarget(adminId, String(drift.rows[0].user_id));
      if (!d.ok && d.status !== 404) return refuseTarget(res, d);
    }
    await fieldDriftService.resolve(organizationId, req.params.id, keep, adminId);
    return ok(res, { id: req.params.id, kept: keep, message: keep === 'google' ? 'Kept the Google value' : 'Sent the Helios value to Google' });
  } catch (error: any) {
    logger.warn('Could not resolve a field difference', { error: error.message });
    return conflict(res, error.message);
  }
});

/**
 * GET /api/v1/organization/sync-settings
 * The saved directory sync settings, or the defaults when none were ever saved.
 * `needs_saving` true: a saved row cannot be read in full, so every setting is null
 * until the settings are saved again.
 */
router.get('/sync-settings', requirePermission('sync:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Organization ID not found');
    const settings = await loadSyncSettings(organizationId);
    return ok(res, settings);
  } catch (error: any) {
    logger.error('Failed to load sync settings', { error: error.message });
    return serverError(res, 'Failed to load sync settings');
  }
});

/**
 * PUT /api/v1/organization/sync-settings
 * Admin only (it was open to any signed-in user). Validates, stores under the
 * key/value table's `sync_settings` key, and reschedules immediately so the change
 * takes effect now rather than at the next server restart. A body may carry some of
 * the settings, except while `needs_saving` is true: then it has to carry them all,
 * and 400 names what is missing.
 */
router.put('/sync-settings', requirePermission('settings:write'), refuseOldSyncSettings, async (req: Request, res: Response) => {
  try {
    if (refusedOldOwnedField(res, req.body?.field_ownership)) return;
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Organization ID not found');
    let saved;
    try {
      saved = await saveSyncSettings(organizationId, req.body);
    } catch (e: any) {
      if (e instanceof SyncSettingsError) return badRequest(res, e.message);
      throw e;
    }
    await syncScheduler.scheduleFromSettings(organizationId);
    logger.info('Sync settings updated', { organizationId, ...saved });
    return ok(res, saved);
  } catch (error: any) {
    logger.error('Failed to save sync settings', { error: error.message });
    return serverError(res, 'Failed to save sync settings');
  }
});

/**
 * `person_type` (staff, contact) and `has_guest_account` (true, false) as SQL
 * on person_directory `ou`, added to `params`. A Guest is a contact with a
 * guest account (`person_type=contact&has_guest_account=true`). Any other value
 * is refused, so a retired value (`guest`, `local`) fails instead of matching
 * nobody.
 */
export function personTypeFilter(
  query: Request['query'], params: unknown[],
): { sql: string; person_type: 'staff' | 'contact' | null; has_guest_account: boolean | null } | { error: string } {
  // The names these replaced are refused, not ignored: an ignored filter would
  // answer with everyone.
  for (const retired of ['userType', 'guestOnly']) { // vocabulary-allow: the retired parameter names
    if (query[retired] !== undefined) return { error: `${retired} is no longer accepted; use person_type and has_guest_account` };
  }
  const rawType = query.person_type;
  const rawGuest = query.has_guest_account;
  let sql = '';
  let personType: 'staff' | 'contact' | null = null;
  let hasGuestAccount: boolean | null = null;
  if (rawType !== undefined) {
    if (rawType !== 'staff' && rawType !== 'contact') return { error: 'person_type must be one of: staff, contact' };
    personType = rawType;
    params.push(personType);
    sql += ` AND ou.person_type = $${params.length}`;
  }
  if (rawGuest !== undefined) {
    if (rawGuest !== 'true' && rawGuest !== 'false') return { error: 'has_guest_account must be true or false' };
    hasGuestAccount = rawGuest === 'true';
    sql += hasGuestAccount ? ' AND ou.has_guest_account' : ' AND NOT ou.has_guest_account';
  }
  return { sql, person_type: personType, has_guest_account: hasGuestAccount };
}

/**
 * The filters the Users list, its /details and the export share, as SQL on
 * person_directory `ou`. `status` (active, pending/staged, suspended, deleted,
 * all), `person_type` and `has_guest_account` (personTypeFilter), `platform`
 * (local, google_workspace, microsoft_365, all), `purpose`, `search`,
 * `include_deleted`.
 */
function peopleFilter(req: Request, organizationId: string): { where: string; params: unknown[] } | { error: string } {
  const statusFilter = (req.query.status as string)?.toLowerCase() || 'all';
  const includeDeleted = req.query.include_deleted === 'true';
  const platformFilter = (req.query.platform as string)?.toLowerCase() || 'all';
  const params: unknown[] = [organizationId];
  let where = 'ou.organization_id = $1';

  if (includeDeleted) {
    // Every status, deleted included (for counts).
  } else if (statusFilter === 'active') {
    where += " AND ou.status = 'active'";
  } else if (statusFilter === 'pending' || statusFilter === 'staged') {
    // Must match normalizeUserStatus() in frontend/src/lib/people.ts.
    where += " AND ou.status IN ('staged', 'invited', 'pending')";
  } else if (statusFilter === 'suspended') {
    where += " AND ou.status = 'suspended'";
  } else if (statusFilter === 'deleted') {
    where += " AND ou.status = 'deleted'";
  } else {
    // 'all' means everyone not deleted.
    where += " AND (ou.status IS NULL OR ou.status != 'deleted')";
  }

  const type = personTypeFilter(req.query, params);
  if ('error' in type) return type;
  where += type.sql;

  // 'local': no Google Workspace or Microsoft 365 account (made in Helios).
  if (platformFilter === 'local') {
    where += ' AND ou.google_workspace_id IS NULL AND ou.microsoft_365_id IS NULL';
  } else if (platformFilter === 'google_workspace') {
    where += ' AND ou.google_workspace_id IS NOT NULL';
  } else if (platformFilter === 'microsoft_365') {
    where += ' AND ou.microsoft_365_id IS NOT NULL';
  }

  // ?purpose=person keeps shared mailboxes, service and resource accounts out.
  const purposeFilter = req.query.purpose;
  if (purposeFilter !== undefined) {
    if (!isAccountPurpose(purposeFilter)) {
      return { error: `purpose must be one of: ${Object.keys(ACCOUNT_PURPOSE_LABELS).join(', ')}` };
    }
    params.push(purposeFilter);
    where += ` AND ou.account_purpose = $${params.length}`;
  }

  const search = String(req.query.search || '').trim();
  if (search) {
    params.push(`%${search}%`);
    const n = params.length;
    where += ` AND (ou.email ILIKE $${n} OR ou.first_name ILIKE $${n} OR ou.last_name ILIKE $${n} OR (ou.first_name || ' ' || ou.last_name) ILIKE $${n})`;
  }
  return { where, params };
}

const PEOPLE_ORDER = 'ORDER BY ou.first_name, ou.last_name, ou.email, ou.id';

/**
 * GET /api/v1/organization/users
 * core people.list: the organization's people, paged with limit and cursor.
 * What Helios knows beyond the person item is at GET /users/details (same
 * filters and order, so its pages line up with these).
 */
router.get('/users', requirePermission('people:read'), refuseOldPeopleQuery, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');
    const q = readListQuery(req, res);
    if (!q) return;
    const filter = peopleFilter(req, organizationId);
    if ('error' in filter) return badRequest(res, filter.error);
    const result = await db.query(
      `SELECT ${PERSON_ITEM_COLUMNS} FROM ${PERSON_ITEM_FROM}
        WHERE ${filter.where} ${PEOPLE_ORDER}
        LIMIT $${filter.params.length + 1} OFFSET $${filter.params.length + 2}`,
      [...filter.params, q.limit + 1, q.offset],
    );
    return listReply(res, result.rows.map(personItem), q);
  } catch (error: any) {
    logger.error('Failed to fetch users', { error: error.message });
    return serverError(res, 'Failed to fetch users');
  }
});

/**
 * GET /api/v1/organization/users/details
 * Helios's own fields for the people GET /users lists (same filters, order and
 * paging): status, roles, linked Google and Microsoft 365 accounts, profile extras.
 */
router.get('/users/details', requirePermission('people:read'), refuseOldPeopleQuery, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');
    const q = readListQuery(req, res);
    if (!q) return;
    const filter = peopleFilter(req, organizationId);
    if ('error' in filter) return badRequest(res, filter.error);
    const result = await db.query(
      `SELECT ${PERSON_DETAILS_COLUMNS} FROM person_directory ou
        WHERE ${filter.where} ${PEOPLE_ORDER}
        LIMIT $${filter.params.length + 1} OFFSET $${filter.params.length + 2}`,
      [...filter.params, q.limit + 1, q.offset],
    );
    const emails = new Map<string, string>(result.rows.filter((r: any) => r.email).map((r: any) => [r.id, String(r.email)]));
    return listReply(res, await withGoogleCache(organizationId, result.rows.map(personDetails), emails), q);
  } catch (error: any) {
    logger.error('Failed to fetch user details', { error: error.message });
    return serverError(res, 'Failed to fetch user details');
  }
});

/**
 * GET /api/v1/organization/users/google-only
 * Google Workspace accounts in the directory cache that no person in Helios
 * holds (not yet synced in). Empty when the Google module is off.
 */
router.get('/users/google-only', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');
    const q = readListQuery(req, res);
    if (!q) return;
    if (!(await googleModuleEnabled(organizationId))) return listReply(res, [], q);
    const result = await db.query(
      `SELECT g.id, g.google_id, g.email, g.given_name, g.family_name, g.full_name, g.is_admin, g.is_suspended,
              g.org_unit_path, g.department, g.job_title_name, g.last_login_time, g.creation_time
         FROM gw_synced_users g
        WHERE g.organization_id = $1
          AND NOT EXISTS (SELECT 1 FROM person_directory ou
                           WHERE ou.organization_id = $1
                             AND (LOWER(ou.email) = LOWER(g.email) OR ou.google_workspace_id = g.google_id))
        ORDER BY g.full_name, g.email, g.id
        LIMIT $2 OFFSET $3`,
      [organizationId, q.limit + 1, q.offset],
    );
    return listReply(res, result.rows.map(unlinkedGoogleAccount), q);
  } catch (error: any) {
    logger.error('Failed to fetch Google-only accounts', { error: error.message });
    return serverError(res, 'Failed to fetch Google-only accounts');
  }
});

/**
 * GET /api/v1/organization/users/count
 * How many people (not deleted) match `person_type` and `has_guest_account`
 * (the same filters as the Users list).
 */
router.get('/users/count', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');

    const countParams: unknown[] = [organizationId];
    const type = personTypeFilter(req.query, countParams);
    if ('error' in type) return badRequest(res, type.error);

    const result = await db.query(
      `SELECT COUNT(*) as count FROM person_directory ou
       WHERE ou.organization_id = $1${type.sql} AND ou.status != 'deleted'`,
      countParams
    );

    const count = parseInt(result.rows[0].count) || 0;

    return ok(res, { count });
  } catch (error: any) {
    logger.error('Failed to count users', { error: error.message });
    return serverError(res, 'Failed to count users');
  }
});

/**
 * @openapi
 * /organization/users/export:
 *   get:
 *     summary: Export users as CSV or JSON
 *     description: Export organization users in CSV or JSON format
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: person_type
 *         schema:
 *           type: string
 *           enum: [staff, contact]
 *           default: staff
 *         description: Staff or contacts
 *       - in: query
 *         name: has_guest_account
 *         schema:
 *           type: boolean
 *         description: Only people with (true) or without (false) a Google Workspace or Microsoft 365 guest account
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
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');
    const status = req.query.status as string;
    const format = req.query.format as string || 'csv';

    // The same people as the Users list for these filters. Staff when no
    // person type is given.
    const params: unknown[] = [organizationId];
    const type = personTypeFilter({ person_type: 'staff', ...req.query }, params);
    if ('error' in type) return badRequest(res, type.error);
    let whereClause = `WHERE ou.organization_id = $1${type.sql}`;
    const fileLabel = type.person_type === 'contact'
      ? (type.has_guest_account === true ? 'guests' : 'contacts')
      : 'staff';

    // The same people the Users list shows for this tab. With no status (the
    // All tab) that is everyone who is not deleted: the file used to include
    // deleted people the list does not show. Deleted people are exported only
    // from the Deleted tab.
    if (status === 'pending' || status === 'staged') {
      whereClause += " AND ou.status IN ('staged', 'invited', 'pending')";
    } else if (status && status !== 'all') {
      const idx = params.length + 1;
      whereClause += ` AND ou.status = $${idx}`;
      params.push(status);
    } else {
      whereClause += " AND (ou.status IS NULL OR ou.status != 'deleted')";
    }

    const result = await db.query(`
      SELECT
        email,
        first_name,
        last_name,
        role,
        job_title_name,
        department,
        location,
        employee_id,
        employment_type_name,
        mobile_phone,
        work_phone,
        status,
        is_active,
        google_workspace_id,
        microsoft_365_id,
        created_at,
        last_sign_in_at
      FROM person_directory ou
      ${whereClause}
      ORDER BY last_name, first_name
    `, params);

    const users = result.rows;

    if (format === 'json') {
      // Return JSON
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="users-${fileLabel}-export.json"`);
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
          escapeCsvValue(user.job_title_name),
          escapeCsvValue(user.department),
          escapeCsvValue(user.location),
          escapeCsvValue(user.employee_id),
          escapeCsvValue(user.employment_type_name),
          escapeCsvValue(user.mobile_phone),
          escapeCsvValue(user.work_phone),
          escapeCsvValue(user.status),
          user.is_active ? 'Yes' : 'No',
          escapeCsvValue(user.google_workspace_id),
          escapeCsvValue(user.microsoft_365_id),
          user.created_at ? new Date(user.created_at).toISOString() : '',
          user.last_sign_in_at ? new Date(user.last_sign_in_at).toISOString() : ''
        ];
        csvRows.push(row.join(','));
      }

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="users-${fileLabel}-export.csv"`);
      return res.send(csvRows.join('\n'));
    }
  } catch (error: any) {
    logger.error('Failed to export users', { error: error.message });
    return serverError(res, 'Failed to export users');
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
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');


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
        COALESCE(employment_type_name, 'Unknown') as employment_type_name,
        COUNT(*) as count
      FROM person_directory
      WHERE organization_id = $1 AND is_active = true AND status != 'deleted'
      GROUP BY employment_type_name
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
        AND job_title_name NOT LIKE '%Chief Executive%'
        AND COALESCE(job_title_name, '') != 'CEO'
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
      employeeTypeCounts[row.employment_type_name] = parseInt(row.count);
    });

    return ok(res, {
      total: parseInt(totalResult.rows[0].count),
      by_role: Object.fromEntries(
        GRANTABLE_BUILT_IN_ROLES.map((name) => [name, roleCounts[name] || 0]),
      ),
      by_employee_type: employeeTypeCounts,
      managers: parseInt(managersResult.rows[0].count),
      orphans: parseInt(orphansResult.rows[0].count)
    });

  } catch (error: any) {
    logger.error('Failed to get user stats', { error: error.message });
    return serverError(res, 'Failed to get user stats');
  }
});

/** A person of this organization as core's item, or null. */
async function readPersonItem(personId: string, organizationId: string) {
  const r = await db.query(
    `SELECT ${PERSON_ITEM_COLUMNS} FROM ${PERSON_ITEM_FROM} WHERE ou.id = $1 AND ou.organization_id = $2`,
    [personId, organizationId],
  );
  return r.rows[0] ? personItem(r.rows[0]) : null;
}

/**
 * GET /api/v1/organization/users/:person_id
 * core people.get: one person of the organization.
 */
router.get('/users/:person_id', requirePermission('people:read'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');
    const person = await readPersonItem(req.params.person_id, organizationId);
    if (!person) return notFound(res, 'User not found');
    return ok(res, person);
  } catch (error: any) {
    logger.error('Failed to fetch user', { error: error.message });
    return serverError(res, 'Failed to fetch user');
  }
});

/**
 * GET /api/v1/organization/users/:person_id/details
 * Helios's own fields for one person (as in GET /users/details), with their
 * alternate (personal) email address.
 */
router.get('/users/:person_id/details', requirePermission('people:read'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');
    const r = await db.query(
      `SELECT ${PERSON_DETAILS_COLUMNS}, ou.alternate_email,
              -- Deleted there with no other one, or a restore could not see it.
              (SELECT bool_and(pa.platform_state = 'deleted') OR bool_or(pa.platform_state <> 'deleted' AND pa.sync_status = $3)
                 FROM platform_accounts pa WHERE pa.person_id = ou.id AND pa.source = 'microsoft_365') AS microsoft_restorable
         FROM person_directory ou
        WHERE ou.id = $1 AND ou.organization_id = $2`,
      [req.params.person_id, organizationId, RESTORE_UNCONFIRMED],
    );
    const row = r.rows[0];
    if (!row) return notFound(res, 'User not found');
    const [details] = await withGoogleCache(
      organizationId, [personDetails(row)], new Map(row.email ? [[row.id, String(row.email)]] : []),
    );
    // What the latest create, delete, restore or link of this person left for the
    // admin (lib/person-notices.ts). That a first Google password can be
    // revealed is said only to a caller who may reveal it, and the password
    // itself is never in this reply.
    const notices = noticesFor(organizationId, row.id).filter(
      (n) => n.code !== 'initial_password_available' || sessionHolds(req.user, 'passwords:write'),
    );
    // An account the latest change of the person's email left with the old address (lib/email-change.ts).
    const unfinished = await unfinishedChange(organizationId, row.id, row.email ?? null);
    return ok(res, {
      ...details!, alternate_email: row.alternate_email ?? null, notices, email_change_unfinished: unfinished,
      // Their Microsoft 365 account is deleted at Microsoft, or a restore could not see whether it is.
      microsoft_365_restorable: row.microsoft_restorable === true,
    });
  } catch (error: any) {
    logger.error('Failed to fetch user details', { error: error.message });
    return serverError(res, 'Failed to fetch user details');
  }
});

/** A checked account to store, and its audit row to close once it is stored. */
interface LinkToStore { link: CheckedAccount; saved: (personId: string) => Promise<void> }

/**
 * The Google Workspace and Microsoft 365 accounts this request links to a
 * person (lib/account-link.ts): each is looked up at the vendor, and the change
 * is recorded before anything is stored. A field that is left out, null, or the
 * link the person has changes nothing. Null when the request was answered.
 */
async function linksToStore(
  req: Request, res: Response, organizationId: string, person: { id: string | null; email: string | null },
): Promise<LinkToStore[] | null> {
  const body = req.body ?? {};
  const links: CheckedAccount[] = [];
  for (const [source, value, confirmedEmail] of [
    ['google_workspace', body.google_workspace_id, body.confirm_google_workspace_email],
    ['microsoft_365', body.microsoft_365_id, body.confirm_microsoft_365_email],
  ] as const) {
    if (value === undefined || value === null) continue;
    const answer = await checkAccountLink({
      organizationId, actorAccountId: req.user!.userId, source, value, personId: person.id, personEmail: person.email,
      confirmedEmail, confirmedChanges: body.confirm_link_changes,
      withGoogle: links.some((l) => l.source === 'google_workspace'),
    });
    if (answer.ok === false) {
      fail(res, answer.status, answer.code, answer.message, answer.details);
      return null;
    }
    if (answer.link) links.push(answer.link);
  }
  const toStore: LinkToStore[] = [];
  for (const link of links) {
    const audit = await beginAudit(req, {
      action: 'person.linked_account.update',
      targetType: 'person',
      ...(person.id ? { targetId: person.id } : {}),
      targetIdentifier: person.email ?? person.id ?? '',
      changesBefore: { source: link.source, external_id: link.replaces, linked_person_ids: link.takenFrom },
    });
    if (!audit) {
      serverError(res, AUDIT_REFUSAL);
      return null;
    }
    closeAuditOnFinish(res, audit);
    toStore.push({
      link,
      saved: (personId) => audit.done('success', {
        targetId: personId, changesAfter: { source: link.source, external_id: link.externalId, linked_person_ids: [personId] },
      }),
    });
  }
  return toStore;
}

/**
 * POST /api/v1/organization/users
 * Create a new organization user (manual account creation)
 *
 * SECURITY: admin-gated, and account creation NEVER sets a privileged role
 * from client input. To make someone an admin: create them as a regular user
 * here, then elevate via POST /organization/admins/promote/:person_id
 * (separate, admin-gated, audited).
 */
router.post('/users', requirePermission(['people:write', 'passwords:write']), refuseOldCreateNames, async (req: Request, res: Response) => {
  try {
    const {
      email,
      password,
      first_name: firstName,
      last_name: lastName,
      role,
      alternate_email: alternateEmail,
      password_setup_method: passwordSetupMethod, // 'admin_set' or 'email_link'
      expiry_hours: expiryHours,
      // Extended profile fields
      department,
      organizational_unit: organizationalUnit,
      location,
      employee_id: employeeId,
      start_date: startDate,
      end_date: endDate,
      bio,
      // Contact information
      work_phone_extension: workPhoneExtension,
      timezone,
      preferred_language: preferredLanguage,
      // Platform integration
      google_workspace_id: googleWorkspaceId,
      microsoft_365_id: microsoft365Id,
      github_username: githubUsername,
      slack_user_id: slackUserId,
      jumpcloud_user_id: jumpcloudUserId,
      associate_id: associateId,
      // Provider creation options
      create_in_google: createInGoogle,
      create_in_microsoft: createInMicrosoft,
      // Google only: false lets the person keep the first password (default true)
      change_password_at_next_login: changePasswordAtNextLogin,
      // License assignment
      license_id: licenseId
    } = req.body;
    // Phones, photo and the directory fields use the shared vocabulary names (VOCABULARY.md).
    const { mobile_phone, work_phone, photo_url }: PersonContactBody = req.body;
    const { department_id, job_title_name, cost_center_name, employment_type_name, reports_to_id }: PersonDirectoryBody = req.body;
    const retiredReportsTo = retiredReportsToName(req.body);
    if (retiredReportsTo) return badRequest(res, retiredReportsToMessage(retiredReportsTo));
    const retiredTitle = retiredJobTitleName(req.body);
    if (retiredTitle) return badRequest(res, retiredJobTitleMessage(retiredTitle));

    // Validate required fields
    const method = passwordSetupMethod || 'admin_set';
    if (method !== 'admin_set' && method !== 'email_link') {
      return badRequest(res, "password_setup_method must be 'admin_set' or 'email_link'");
    }

    if (!email || !firstName || !lastName) {
      return badRequest(res, 'Email, first name, and last name are required');
    }

    // If admin sets password, password is required
    // If email link method, alternate email is required
    if (method === 'admin_set' && !password) {
      return badRequest(res, 'Password is required when admin sets password');
    }

    if (method === 'email_link' && !alternateEmail) {
      return badRequest(res, 'Alternate email is required for password setup link');
    }

    // Validate email format
    if (!isEmailFormat(email)) {
      return badRequest(res, 'Invalid email format');
    }

    // Validate password strength if admin is setting it
    if (method === 'admin_set' && password && password.length < 8) {
      return badRequest(res, 'Password must be at least 8 characters long');
    }

    // Validate alternate email format if provided
    if (alternateEmail && !isEmailFormat(alternateEmail)) {
      return badRequest(res, 'Invalid alternate email format');
    }

    // Validate role.
    // SECURITY: privileged roles can never be assigned at creation — not even
    // by an admin. Admin is conferred only by the separate, audited elevation
    // route (POST /organization/admins/promote/:person_id).
    const userRole = role || 'user';
    if (PRIVILEGED_ROLES.includes(userRole)) {
      return fail(res, 400, 'role_not_allowed', 'An administrator cannot be created directly. Create the account as a user, then grant administrator access in Settings > Roles & Admins.');
    }

    // One request links an account that exists or has one made, not both.
    if ((googleWorkspaceId && createInGoogle) || (microsoft365Id && createInMicrosoft)) {
      return badRequest(res, 'Give the id of an existing account, or ask for a new one to be created, not both.');
    }

    // A new account is a member; another role is granted afterwards
    // (PUT /users/:person_id/role), so a grant always has its own audit row.
    const validRoles = ['user', 'member'];
    if (!validRoles.includes(userRole)) {
      return fail(res, 400, 'role_not_allowed', 'A new account starts as a member. Grant another role after it is created.');
    }

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return unauthorized(res, 'Not authenticated');
    }

    // Which outside account is a person's asks for admin:full, as on an edit.
    // Null links nothing.
    if (((googleWorkspaceId ?? null) !== null || (microsoft365Id ?? null) !== null) && !sessionHolds(req.user, 'admin:full')) {
      return refusePermission(res, 'admin:full', 'You do not have permission to set this field.');
    }

    // Check if user already exists
    const existingUser = await db.query(
      'SELECT id FROM person_directory WHERE lower(email) = $1 AND organization_id = $2',
      [email.toLowerCase(), organizationId]
    );

    if (existingUser.rows.length > 0) {
      return conflict(res, 'User with this email already exists');
    }

    const links = await linksToStore(req, res, organizationId, { id: null, email });
    if (!links) return;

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
      if (reports_to_id) {
        const mgrRow = await db.query(
          'SELECT email FROM person_directory WHERE id = $1 AND organization_id = $2',
          [reports_to_id, organizationId]
        );
        createManagerEmail = mgrRow.rows[0]?.email || undefined;
      }

      const phones = [
        ...(mobile_phone ? [{ type: 'mobile', value: mobile_phone }] : []),
        ...(work_phone ? [{ type: 'work', value: workPhoneExtension ? `${work_phone} ext. ${workPhoneExtension}` : work_phone }] : []),
      ];
      const gwResult = await googleWorkspaceService.createUser(organizationId, {
        email: email.toLowerCase(),
        firstName,
        lastName,
        password: googleFirstPassword,
        orgUnitPath: organizationalUnit || '/',
        job_title_name: job_title_name || undefined,
        department: department || undefined,
        managerEmail: createManagerEmail,
        changePasswordAtNextLogin: changePasswordAtNextLogin !== false,
        phones: phones.length ? phones : undefined,
        location: location || undefined,
        secondaryEmails: Array.isArray(req.body.secondary_emails) ? req.body.secondary_emails : undefined,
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
        return fail(res, 502, 'upstream_error', `Google Workspace refused the new account: ${reason}. Nothing was created in Helios or Google Workspace.`);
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
          ...(department_id ? { department_id } : { department: department || null }),
          job_title_name: job_title_name || null,
          location: location || null,
          cost_center_name: cost_center_name || null,
          employment_type_name: employment_type_name || 'Full Time',
          reports_to_id: reports_to_id || null,
          employee_id: employeeId || null,
          start_date: startDate || null,
          end_date: endDate || null,
          mobile_phone: mobile_phone || null,
          work_phone: work_phone || null,
          photo_url: photo_url || null,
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

        if (googleWorkspaceUserId) {
          await upsertPlatformAccount({
            organization_id: organizationId,
            source: 'google_workspace',
            external_id: googleWorkspaceUserId,
            person_id: personId,
            email: email.toLowerCase(),
            sync_status: 'synced',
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
        // After the Helios account, which follows the state of a suspended one.
        for (const { link } of links) await storeAccountLink(organizationId, personId, link);

        const created = await db.query(
          `SELECT id, email, first_name, last_name, role, is_active, alternate_email, status AS user_status,
                  job_title_name, department, department_id, location, is_external_admin, created_at
             FROM person_directory WHERE id = $1`,
          [personId]
        );
        return created.rows[0];
      });
      for (const link of links) await link.saved(newUser.id);
    } catch (insertError: any) {
      if (insertError instanceof AccountLinkTakenError) return fail(res, 409, insertError.linkCode, insertError.message);
      if (insertError instanceof PersonWriteError && insertError.code === 'reports_to_loop') {
        return badRequest(res, insertError.message);
      }
      if (!createInGoogle) throw insertError;
      // Google already has the account: say so rather than a bare 500.
      logger.error('Created in Google Workspace but not saved in Helios', { email: email.toLowerCase(), error: insertError?.message });
      return serverError(res, 'Created in Google Workspace, but Helios could not save the person. The next directory sync adds them to Helios.');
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
    /** The chosen licence is not one of this workspace's, or could not be looked up. */
    let googleLicenseUnknown = false;
    let googlePasswordStored = false;
    // The chosen licence when it is a Google one, as productId/skuId.
    let googleLicense: string | null = null;
    if (createInGoogle && licenseId) {
      try {
        const lic = await db.query(
          `SELECT external_id FROM platform_licenses
            WHERE organization_id = $1 AND source = 'google_workspace' AND (id::text = $2 OR external_id = $2) LIMIT 1`,
          [organizationId, String(licenseId)]
        );
        googleLicense = lic.rows[0]?.external_id ?? null;
        // With Microsoft 365 chosen too, the licence may be a Microsoft one (looked up below).
        if (!googleLicense && !createInMicrosoft) googleLicenseUnknown = true;
      } catch (e: any) {
        googleLicenseUnknown = true;
        logger.warn('Google licence not looked up at create', { userId: newUser.id, error: e?.message });
      }
    }
    if (createInGoogle) {
      if (!adminChosePassword) {
        try {
          await storeInitialPassword(organizationId, email, googleFirstPassword, req.user?.userId || null);
          googlePasswordStored = true;
        } catch (e: any) {
          logger.warn('Google first password not stored', { userId: newUser.id, error: e?.message });
        }
      }


      // Google licence chosen in the form: a licence of the overview, by its id
      // or its external_id (productId/skuId).
      if (googleLicense) {
        const [productId, skuId] = googleLicense.split('/');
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
          logger.warn('Google licence not assigned at create', { userId: newUser.id, skuId, error: lic.error || 'unknown error' });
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
            display_name: `${firstName} ${lastName}`.trim(),
            mail_nickname: localPart,
            upn,
            password: tempPassword,
            is_account_enabled: true,
            job_title_name: job_title_name || undefined,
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

            // Optional license assignment (licenseId may be a platform_licenses.id, the Microsoft skuId (external_id) or skuPartNumber (sku_code)).
            if (licenseId && !googleLicense) {
              try {
                const lic = await db.query(
                  `SELECT external_id AS sku_id FROM platform_licenses
                    WHERE organization_id = $1 AND source = 'microsoft_365' AND (id::text = $2 OR external_id = $2 OR sku_code = $2) LIMIT 1`,
                  [organizationId, String(licenseId)]
                );
                const skuId = lic.rows[0]?.sku_id;
                if (skuId) {
                  // Graph rejects assignLicense for a user with no usageLocation —
                  // set it from the tenant country first (best-effort).
                  try {
                    const country = await microsoftGraphService.getTenantCountry();
                    if (country) {
                      await microsoftGraphService.updateUser(microsoft365UserId, { usage_location: country });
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
          if (!gw.success) {
            logger.warn('Google refused a group membership at create', { groupId: grp.id, error: gw.error });
            groupFailures.push(`${grp.name}: Google rejected the membership`);
            continue;
          }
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
        logger.warn('Group membership not added at create', { groupRef, error: e?.message });
        groupFailures.push(`${groupRef}: not added`);
      }
    }

    // The person is created. What else was asked for and did not happen is
    // said in a partially_applied error (fixed texts; what the platforms
    // answered is in the log), so it is never read as a plain success.
    const notDone: string[] = [];
    const failedSteps: string[] = [];
    if ((googleLicense || googleLicenseUnknown) && !googleLicenseAssigned && !microsoftLicenseAssigned) {
      failedSteps.push('google_licence');
      notDone.push('the Google licence was not assigned');
    }
    if (groupFailures.length > 0) {
      failedSteps.push('groups');
      notDone.push(`${groupFailures.length} of ${requestedGroups.length} group(s) were not added (${groupFailures.join('; ')})`);
    }
    if (createInMicrosoft && !microsoft365UserId) {
      failedSteps.push('microsoft_account');
      notDone.push(microsoftCreationError === 'Microsoft 365 not configured'
        ? 'Microsoft 365 is not configured, so no Microsoft 365 account was created'
        : 'Microsoft 365 did not create the account');
    } else if (createInMicrosoft && licenseId && !googleLicense && !microsoftLicenseAssigned) {
      failedSteps.push('microsoft_licence');
      notDone.push('the Microsoft 365 licence was not assigned');
    }
    // An invite that could not be emailed is not a successful invite: nobody
    // will ever receive the setup link.
    const setupEmailQueued = setupEmail?.state === 'queued' || setupEmail?.state === 'duplicate';
    if (method === 'email_link' && !signsInWithGoogle && !emailSent && !setupEmailQueued) {
      failedSteps.push('setup_email');
      notDone.push('the password setup email was not sent, so nobody has the setup link yet (email delivery may not be configured in Settings)');
    }
    // Notes for the admin, served on GET /users/:id/details (the reply is core's item).
    const createNotices: Array<{ code: PersonNoticeCode; message: string }> = [];
    if (googlePasswordStored) {
      createNotices.push({
        code: 'initial_password_available',
        message: 'Their first Google password can be revealed once under Show initial password in their panel. They must change it at first sign-in.',
      });
    }
    if (microsoftUpnNote && microsoft365UserId && upnForResponse) {
      createNotices.push({
        code: 'microsoft_upn_differs',
        message: `Their Microsoft 365 sign-in name is ${upnForResponse}, not their email address: ${microsoftUpnNote}`,
      });
    }
    setNotices(organizationId, newUser.id, 'create', createNotices);
    if (failedSteps.length > 0) {
      return fail(res, 502, 'partially_applied', `${email.toLowerCase()} was created, but ${notDone.join('; ')}.`, {
        person_id: newUser.id,
        failed_steps: failedSteps,
      });
    }
    if (microsoftUpnNote) logger.info('Microsoft 365 sign-in name differs from the address', { userId: newUser.id, upn: upnForResponse });
    if (googlePasswordStored) logger.info('First Google password kept for one reveal (Show initial password)', { userId: newUser.id });

    // 202: created, and the setup email is waiting in the outgoing queue
    // (Settings > Email shows its progress).
    const person = await readPersonItem(newUser.id, organizationId);
    return ok(res, person, method === 'email_link' && !signsInWithGoogle && setupEmailQueued ? 202 : 201);
  } catch (error: any) {
    logger.error('Failed to create user', { error: error.message, stack: error.stack });
    return serverError(res, 'Failed to create user');
  }
});

/**
 * PUT /api/v1/organization/users/:person_id
 * Update an existing organization user
 *
 * SECURITY: admin-gated. This generic update route can never GRANT a
 * privileged role (use POST /organization/admins/promote/:person_id), and it
 * refuses to demote or deactivate the last remaining admin.
 */
router.put('/users/:person_id', requirePermission('people:write'), guardTarget('person_id'), refuseOldUpdateNames, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;
    const {
      email,
      first_name: firstName,
      last_name: lastName,
      role,
      is_active: isActive,
      // Extended profile fields
      department,
      organizational_unit: organizationalUnit,
      location,
      employee_id: employeeId,
      start_date: startDate,
      end_date: endDate,
      bio,
      // Contact information
      work_phone_extension: workPhoneExtension,
      timezone,
      preferred_language: preferredLanguage,
      // Platform integration
      google_workspace_id: googleWorkspaceId,
      microsoft_365_id: microsoft365Id,
      github_username: githubUsername,
      slack_user_id: slackUserId,
      jumpcloud_user_id: jumpcloudUserId,
      associate_id: associateId
    } = req.body;
    // Phones, photo and the directory fields use the shared vocabulary names (VOCABULARY.md).
    const { mobile_phone, work_phone, photo_url }: PersonContactBody = req.body;
    const { job_title_name, cost_center_name, employment_type_name, reports_to_id }: PersonDirectoryBody = req.body;
    const retiredReportsTo = retiredReportsToName(req.body);
    if (retiredReportsTo) return badRequest(res, retiredReportsToMessage(retiredReportsTo));
    const retiredTitle = retiredJobTitleName(req.body);
    if (retiredTitle) return badRequest(res, retiredJobTitleMessage(retiredTitle));

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');

    // Check if user exists
    const existingUser = await db.query(
      'SELECT id, role, email, google_workspace_id, microsoft_365_id FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (existingUser.rows.length === 0) return notFound(res, 'User not found');

    const currentRole = existingUser.rows[0].role;

    // An address is changed on its own: it can be the name of the person's
    // Google Workspace or Microsoft 365 account too.
    if (email !== undefined && email !== null && String(email).trim().toLowerCase() !== String(existingUser.rows[0].email ?? '').toLowerCase()) {
      return fail(res, 409, 'email_changes_separately', 'The email address is changed on its own, with PUT /organization/users/{person_id}/email. Nothing was changed.');
    }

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
      [req.body?.account_purpose !== undefined, 'admin:full'],
    ];
    const missing = moreAsked.find(([sent, perm]) => sent && !sessionHolds(req.user, perm));
    if (missing) {
      return refusePermission(res, missing[1], 'You do not have permission to change this field.');
    }

    // Account purpose (person, shared mailbox, service, resource).
    const accountPurpose = req.body.account_purpose;
    if (accountPurpose !== undefined && !isAccountPurpose(accountPurpose)) {
      return badRequest(res, `account_purpose must be one of: ${Object.keys(ACCOUNT_PURPOSE_LABELS).join(', ')}`);
    }
    if (accountPurpose !== undefined && accountPurpose !== 'person') {
      // The purpose is kept on the person's Google Workspace / Microsoft 365 account.
      if (!existingUser.rows[0].google_workspace_id && !existingUser.rows[0].microsoft_365_id) {
        return badRequest(res, 'Only a Google Workspace or Microsoft 365 account can be marked as a shared mailbox, service or resource account.');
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
        return fail(res, 409, 'has_direct_reports', `${n} ${n === 1 ? 'person reports' : 'people report'} to this account. Give them another manager before marking it as a ${ACCOUNT_PURPOSE_LABELS[accountPurpose as keyof typeof ACCOUNT_PURPOSE_LABELS].toLowerCase()}.`);
      }
    }

    // SECURITY: elevation to a privileged role is NOT allowed through this
    // generic update route. It happens only via the separate, admin-gated,
    // audited route POST /organization/admins/promote/:person_id.
    // (Echoing back the target's current role is allowed so profile edits of
    // existing admins don't break.)
    if (role && PRIVILEGED_ROLES.includes(role) && role !== currentRole) {
      return fail(res, 400, 'role_not_allowed', 'Administrator access cannot be granted by editing a user. Grant it in Settings > Roles & Admins.');
    }

    // The last owner and the last administrator keep their access
    // (lib/account-guard.ts; owners count as administrators).
    const isDemotion = !!role && PRIVILEGED_ROLES.includes(currentRole) && !PRIVILEGED_ROLES.includes(role);
    const isDeactivation = isActive === false && PRIVILEGED_ROLES.includes(currentRole);
    if (isDemotion || isDeactivation) {
      const d = await checkTarget(req.user!.userId, userId, { removesAccess: true });
      if (!d.ok) return refuseTarget(res, d);
    }

    // The person this person reports to: `reports_to_id`. Everything below
    // (the column, Google, Microsoft 365) acts on this one value. Only write
    // the column when it was actually sent: a partial update that omits it
    // must NOT wipe the existing manager.
    const managerProvided = reports_to_id !== undefined;
    const reportsTo: string | null = reports_to_id || null;
    if (reportsTo) {
      const mgr = await db.query(
        'SELECT account_purpose FROM person_directory WHERE id = $1 AND organization_id = $2',
        [reportsTo, organizationId],
      );
      if (mgr.rows[0] && mgr.rows[0].account_purpose !== 'person') {
        return badRequest(res, 'A manager must be a person, not a shared mailbox, service or resource account.');
      }
    }

    // Update the person. A field left out (or null) is not touched, except the
    // manager, start date, end date and bio, which are written whenever sent.
    const given = (v: unknown) => v !== undefined && v !== null;
    const personFields: Record<string, unknown> = {};
    if (given(firstName)) personFields.first_name = firstName;
    if (given(lastName)) personFields.last_name = lastName;
    if (given(job_title_name)) personFields.job_title_name = job_title_name;
    if (given(department)) personFields.department = department;
    if (given(organizationalUnit)) personFields.organizational_unit = organizationalUnit;
    if (given(location)) personFields.location = location;
    if (managerProvided) personFields.reports_to_id = reportsTo;
    if (given(employeeId)) personFields.employee_id = employeeId;
    if (given(employment_type_name)) personFields.employment_type_name = employment_type_name;
    if (given(cost_center_name)) personFields.cost_center_name = cost_center_name;
    // Written only when the caller sent them. They were assigned unconditionally,
    // so every save from the edit form (which never sends them) blanked a user's
    // start date, end date and bio.
    if (req.body.start_date !== undefined) personFields.start_date = startDate || null;
    if (req.body.end_date !== undefined) personFields.end_date = endDate || null;
    if (req.body.bio !== undefined) personFields.bio = bio;
    if (given(mobile_phone)) personFields.mobile_phone = mobile_phone;
    if (given(work_phone)) personFields.work_phone = work_phone;
    if (given(workPhoneExtension)) personFields.work_phone_extension = workPhoneExtension;
    if (given(timezone)) personFields.timezone = timezone;
    if (given(preferredLanguage)) personFields.preferred_language = preferredLanguage;
    if (given(githubUsername)) personFields.github_username = githubUsername;
    if (given(slackUserId)) personFields.slack_user_id = slackUserId;
    if (given(jumpcloudUserId)) personFields.jumpcloud_user_id = jumpcloudUserId;
    if (given(associateId)) personFields.associate_id = associateId;
    if (given(photo_url)) personFields.photo_url = photo_url;

    // A blocked account is activated only by an explicit unblock.
    const unblock = req.body?.unblock === true;
    if (isActive === true && !unblock && (await isBlocked(userId))) {
      return fail(res, 409, 'account_blocked', BLOCKED_MESSAGE);
    }

    const links = await linksToStore(req, res, organizationId, { id: userId, email: existingUser.rows[0].email });
    if (!links) return;

    let purposeChanged = false;
    await db.inTransaction(async () => {
      await updatePerson(userId, personFields);

      for (const { link } of links) await storeAccountLink(organizationId, userId, link);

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
    for (const link of links) await link.saved(userId);
    if (links.some(({ link }) => link.suspends)) forgetRequestAccess(userId);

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
      const { asked, stopped } = await reinstateAccount(userId, { unblock, by: req.user?.userId });
      const planned = asked ? stillPlanned(await plannedOffboardings(userId)) : null;
      setNotices(organizationId, userId, 'status', [
        ...(stopped.length ? [{ code: 'offboarding_cancelled' as const, message: OFFBOARDING_CANCELLED }] : []),
        ...(asked && deletionSent(userId) ? [{ code: 'offboarding_deletion_sent' as const, message: DELETION_SENT }] : []),
        ...(planned ? [{ code: 'offboarding_planned' as const, message: planned }] : []),
      ]);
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

    const linkedGoogleId = asGoogleAccountId(userDetailsResult.rows[0]?.google_workspace_id);
    if (userDetailsResult.rows[0]?.google_workspace_id && !linkedGoogleId) {
      platformWarnings.push('Google Workspace was not asked, because the account on record is not an account id');
    }
    if (linkedGoogleId) {
      const googleWorkspaceId = linkedGoogleId;

      // Get manager email if a manager was provided
      let managerEmail = undefined;
      if (managerProvided) {
        if (reportsTo) {
          const managerResult = await db.query(
            'SELECT email FROM person_directory WHERE id = $1',
            [reportsTo]
          );
          managerEmail = managerResult.rows[0]?.email;
        } else {
          managerEmail = null; // Clear manager
        }
      }

      // Build phones array if provided
      const phones = [];
      if (mobile_phone) phones.push({ type: 'mobile', value: mobile_phone });
      if (work_phone) phones.push({ type: 'work', value: work_phone });

      // Push updates to Google Workspace
      const syncResult = await googleWorkspaceService.updateUser(
        organizationId,
        googleWorkspaceId,
        {
          firstName,
          lastName,
          job_title_name,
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
        platformWarnings.push('Google Workspace refused the change');
      } else {
        logger.info('User synced to Google Workspace', { userId, googleWorkspaceId });
      }

      // Mirror the purpose to Google's Helios.AccountPurpose attribute, so the Google
      // console and Helios agree and a later change in Google comes back on sync.
      if (purposeChanged) {
        const mirrored = await googleWorkspaceService.setAccountPurpose(organizationId, googleWorkspaceId, accountPurpose);
        if (!mirrored.success) {
          logger.warn('Google did not record the account purpose', { userId, error: mirrored.error });
          platformWarnings.push('Google did not record the account purpose');
        }
      }
    }

    // Sync to Microsoft 365 / Entra ID if the user is linked (parity with the
    // Google branch above — editing an M365-linked user must reach Entra, not
    // just the local row). Best-effort: a Graph failure logs a warning and does
    // not fail the request. Manager is written via the dedicated $ref endpoints.
    const linkedMs365Id = asMicrosoftAccountId(userDetailsResult.rows[0]?.microsoft_365_id);
    if (userDetailsResult.rows[0]?.microsoft_365_id && !linkedMs365Id) {
      platformWarnings.push('Microsoft 365 was not asked, because the account on record is not an account id');
    }
    if (linkedMs365Id) {
      try {
        await microsoftGraphService.initialize(organizationId);

        // Only the fields this request carries are sent.
        const microsoftChanges: MicrosoftUserChanges = {
          job_title_name,
          department,
          office_location: location,
          mobile_phone,
          given_name: firstName,
          surname: lastName,
        };
        if (Object.values(microsoftChanges).some((value) => value !== undefined)) {
          await microsoftGraphService.updateUser(linkedMs365Id, microsoftChanges);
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
          if (designation) extProps['professionalDesignations'] = designation; // snake-case-allow professionalDesignations: a property of the Microsoft 365 open extension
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
          if (reportsTo) {
            const mgr = await db.query(
              'SELECT microsoft_365_id FROM person_directory WHERE id = $1 AND organization_id = $2',
              [reportsTo, organizationId]
            );
            const managerMsId = asMicrosoftAccountId(mgr.rows[0]?.microsoft_365_id);
            if (managerMsId) {
              await microsoftGraphService.setUserManager(linkedMs365Id, managerMsId);
            } else if (mgr.rows[0]?.microsoft_365_id) {
              platformWarnings.push('Microsoft 365 was not told the manager, because the account on record for the manager is not an account id');
            } else {
              logger.warn('M365 manager not set: manager has no microsoft_365_id', { userId, reportsTo });
            }
          } else {
            await microsoftGraphService.removeUserManager(linkedMs365Id);
          }
        }
        logger.info('User synced to Microsoft 365', { userId, microsoft365Id: linkedMs365Id });
      } catch (err) {
        logger.warn('Failed to sync user update to Microsoft 365', { userId, error: (err as Error).message });
        // Continue - don't fail the whole request if the Graph sync fails
        platformWarnings.push('Microsoft 365 refused the change');
      }
    }

    // A person suspended with their former account is not reinstated by the new
    // one: an administrator decides. Served on GET /users/:id/details (the reply is core's item).
    if (links.length > 0) {
      const toActive = links.every(({ link }) => !link.suspends);
      const account = toActive ? (await db.query('SELECT status FROM accounts WHERE person_id = $1', [userId])).rows[0] : null;
      setNotices(organizationId, userId, 'link', account?.status !== 'suspended' ? [] : [{
        code: 'still_suspended',
        message: 'This person is still suspended in Helios: linking the account did not change that. Activate them if they should have access.',
      }]);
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

    // Saved in Helios. A platform that refused the change is said in a
    // partially_applied error, so the difference is never read as success.
    if (platformWarnings.length > 0) {
      return fail(res, 502, 'partially_applied',
        `Saved in Helios, but ${platformWarnings.join('; ')}. Helios and the platform now differ until this is fixed.`,
        { person_id: updatedUser.id, warnings: platformWarnings });
    }
    const person = await readPersonItem(updatedUser.id, organizationId);
    return ok(res, person);
  } catch (error: any) {
    logger.error('Failed to update user', { error: error.message });
    if (error instanceof AccountLinkTakenError) return fail(res, 409, error.linkCode, error.message);
    // A reporting line that would loop is the caller's mistake, not a 500.
    if (error instanceof PersonWriteError && error.code === 'reports_to_loop') {
      return badRequest(res, error.message);
    }
    if (/own manager/i.test(error?.message || '')) {
      return badRequest(res, 'A person cannot be their own manager.');
    }
    if (/circular manager/i.test(error?.message || '')) {
      return badRequest(res, 'That manager would make a loop in the reporting lines.');
    }
    // An address or another id names the person to the target rule above; the first query here takes their id only.
    if (error?.code === '22P02' && !isUuid(req.params.person_id)) {
      return fail(res, 400, 'invalid_id', 'Name the person by their Helios id, not by an address or another id.');
    }
    return serverError(res, 'Failed to update user');
  }
});

/**
 * @openapi
 * /organization/users/{person_id}/email:
 *   put:
 *     operationId: change_person_email
 *     summary: Change a person's email address
 *     description: |
 *       Changes the address of a person, and of their Google Workspace and
 *       Microsoft 365 accounts, which change first. When an account would
 *       change, the first call changes nothing and answers 409
 *       `account_confirmation_required`: `details.accounts` says what happens
 *       to each account and `details.confirm_email_change` is the value to send
 *       back as `confirm_email_change`. If an account or address is different by then,
 *       the question is asked again. A person without a linked account needs
 *       no confirmation.
 *
 *       Needs `people:write`, and `accounts:write` too for a person with a
 *       linked account. Without `accounts:write` the address the person signs
 *       in to Helios with stays as it is, and the reply says so.
 *
 *       Send the same address again to finish a change that was made in part.
 *     tags: [Users]
 *     parameters:
 *       - in: path
 *         name: person_id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 description: The new address. It is stored in lower case.
 *               confirm_email_change:
 *                 type: array
 *                 description: The value of `details.confirm_email_change` from the 409 reply, unchanged.
 *                 items:
 *                   type: object
 *                   properties:
 *                     source: { type: string, enum: [google_workspace, microsoft_365] }
 *                     external_id: { type: string }
 *                     names: { type: array, items: { type: string, enum: [email, sign_in_name] } }
 *                     old_emails: { type: array, items: { type: string } }
 *                     new_email: { type: string }
 *     responses:
 *       200:
 *         description: |
 *           Everything was changed: `{ data: { person_id, email, old_email, accounts, helios_sign_in, message } }`.
 *           Each account has its `outcome`: `changed`, `already_there` or `stays`.
 *       400:
 *         description: "`invalid_request`: not an email address, or one Microsoft 365 does not take"
 *       403:
 *         description: "`forbidden`, or the target rule refused the person or one of their accounts"
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       409:
 *         description: |
 *           Nothing was changed: `account_confirmation_required`, `email_held`, `domain_not_verified`,
 *           `protected_admin`, `account_not_found`, `account_not_changeable`, `not_configured`, `not_linked`,
 *           `email_change_running`, `last_owner`, `sign_in_rule`, `person_deleted` or `account_link_changed`.
 *           `vendor_refused`: Google or Microsoft refused, and the address in Helios is the old one; `details.accounts` has each outcome.
 *       502:
 *         description: |
 *           `partially_applied`: some of it was changed; `outcome_unknown`: the platform did not answer the change;
 *           both with each account's outcome in `details.accounts`. `upstream_error`: an account could not be read, and nothing was changed.
 */
router.put('/users/:person_id/email', requirePermission('people:write'), guardTarget('person_id'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');
    const personId = req.params.person_id;
    if (!isUuid(personId)) return fail(res, 400, 'invalid_id', 'Name the person by their Helios id, not by an address or another id.');
    const { email, confirm_email_change: confirmed } = req.body ?? {};
    const answer = await changeEmail({
      organizationId, actorAccountId: req.user!.userId, personId, newEmail: email, confirmed,
      mayChangeAccounts: sessionHolds(req.user, 'accounts:write'),
      audit: async (change) => {
        const audit = await beginAudit(req, change);
        if (audit) closeAuditOnFinish(res, audit);
        return audit;
      },
    });
    return answer.ok === true ? ok(res, answer.result) : fail(res, answer.status, answer.code, answer.message, answer.details);
  } catch (error: any) {
    logger.error('Failed to change an email address', { error: error.message });
    return serverError(res, 'Failed to change the email address');
  }
});

/**
 * DELETE /api/v1/organization/users/:person_id
 * Soft delete an organization user (can be restored within 30 days)
 */
/**
 * Snapshots taken of this user's Google account before a suspend, offboard or
 * delete. Summary only (counts, OU, what was partial); the full record stays server-side.
 */
router.get('/users/:person_id/snapshots', requirePermission('people:read'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Organization ID not found');
    const q = readListQuery(req, res);
    if (!q) return;
    // One person's snapshots (a handful), read for this organization only.
    const rows = await userSnapshotService.list(organizationId, req.params.person_id);
    return pageOf(res, rows, q);
  } catch (error: any) {
    logger.error('Failed to list user snapshots', { error: error.message });
    return serverError(res, 'Failed to list snapshots');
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
      return unauthorized(res, 'Organization ID not found');
    }

    // The outcome now comes from gw_credentials (migration 099), the way Microsoft's
    // always has. The module row only knows when a sync last RAN, not whether it worked.
    const google = await db.query(
      `SELECT COALESCE(c.last_sync_at, om.last_sync_at) AS last_sync_at,
              c.sync_status,
              c.sync_error,
              (SELECT COUNT(*) FROM gw_synced_users g WHERE g.organization_id = $1) AS platform_account_count
         FROM organization_modules om
         JOIN modules m ON m.id = om.module_id
         LEFT JOIN gw_credentials c ON c.organization_id = om.organization_id
        WHERE om.organization_id = $1 AND m.slug = 'google_workspace' AND om.is_enabled = true`,
      [organizationId]
    );

    /** One sync-status row: `platform_account_count` counts the platform's synced accounts. */
    type SyncRow = { last_sync_at: string | null; sync_status: string | null; sync_error: string | null; platform_account_count: string | number | null };
    let microsoft: { rows: SyncRow[] } = { rows: [] };
    try {
      microsoft = await db.query(
        `SELECT last_sync_at, sync_status, sync_error,
                (SELECT COUNT(*) FROM ms_synced_users u WHERE u.organization_id = $1) AS platform_account_count
           FROM ms_credentials WHERE organization_id = $1 AND is_active = true`,
        [organizationId]
      );
    } catch {
      // Microsoft tables are optional on an install that never connected it.
    }

    // Both platforms now carry state and error. Without them a failing sync looked
    // exactly like an old one — proven on 2026-09-13, when a deleted workspace kept
    // reporting "synced 21m ago" while every attempt failed.
    const shape = (row: SyncRow | undefined) =>
      row
        ? {
            last_sync: row.last_sync_at || null,
            platform_account_count: Number(row.platform_account_count) || 0,
            state: row.sync_status || null,
            error: row.sync_error || null,
          }
        : null;

    return ok(res, {
      google: shape(google.rows[0]),
      microsoft: shape(microsoft.rows[0]),
      // The schedule as it actually runs, so the stamp can say "every 15 minutes,
      // next in 7" truthfully, that automatic sync is off, or (`needs_saving`)
      // that no sync runs until the settings are saved again.
      schedule: { ...(await loadSyncSettings(organizationId)), ...syncScheduler.getSchedule(organizationId) },
      server_time: new Date().toISOString(),
    });
  } catch (error: any) {
    logger.error('Failed to read sync status', { error: error.message });
    return serverError(res, 'Failed to read sync status');
  }
});

router.delete('/users/:person_id', requirePermission('people:delete'), guardTarget('person_id', { removesAccess: true }), refuseOldDeleteNames, heliosIdOnly, async (req: Request, res: Response) => {
  try {
    if (refusedOldReassignment(res, req.body?.reassign_reports)) return;
    const { person_id: userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');


    // Prevent self-deletion
    if (userId === req.user?.userId) {
      return fail(res, 400, 'self_delete', 'You cannot delete yourself');
    }

    // Check if user exists and get their info for the audit log
    const userResult = await db.query(
      'SELECT id, email, role, status FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (userResult.rows.length === 0) return notFound(res, 'User not found');

    const userToDelete = userResult.rows[0];

    // Recorded before anything changes (here or in Google); refused when it cannot be.
    const audit = await beginAudit(req, {
      action: AuditActions.PERSON_DELETE,
      targetType: 'person',
      targetId: userId,
      targetIdentifier: userToDelete.email,
      changesBefore: { status: userToDelete.status },
    });
    if (!audit) return serverError(res, AUDIT_REFUSAL);
    closeAuditOnFinish(res, audit);

    // The last owner and the last administrator are kept by guardTarget
    // (lib/account-guard.ts) on this route.


    // No-orphans policy: nobody is deleted while people still report to
    // them, unless the reports are reassigned in this same request
    // (body.reassign_reports = { mode: 'all_to_one', target_manager_id } or
    // { mode: 'individual', assignments }). Enforced here, not only in the wizard.
    let reassigned: { total_reports: number; reassigned_count: number; results: any[] } | null = null;
    {
      let reassignInput;
      try {
        reassignInput = orgPolicyService.parseReassignInput(req.body?.reassign_reports);
      } catch (e: any) {
        if (e instanceof ReassignInputError) return badRequest(res, e.message);
        throw e;
      }
      let orphans = await orgPolicyService.checkNoOrphans(organizationId, userId);
      if (!orphans.ok && reassignInput) {
        if (await refusedReassignment(req, res, organizationId, userId, reassignInput)) return;
        try {
          reassigned = await orgPolicyService.reassignDirectReports(organizationId, userId, reassignInput);
        } catch (e: any) {
          if (e instanceof ReassignInputError) return badRequest(res, e.message);
          throw e;
        }
        orphans = await orgPolicyService.checkNoOrphans(organizationId, userId);
      }
      if (!orphans.ok) {
        return fail(res, 409, 'has_direct_reports', orgPolicyService.describeOrphans('delete', orphans.reports), {
          orphans: orphans.reports.map((r) => ({ id: r.id, email: r.email, name: [r.first_name, r.last_name].filter(Boolean).join(' ') })),
          reassigned,
          hint: 'Reassign their manager (Edit user, or the offboarding wizard) or send reassign_reports with this request.'
        });
      }
    }

    // Get user's Google Workspace ID before deletion
    const userInfo = await db.query(
      'SELECT google_workspace_id FROM person_directory WHERE id = $1',
      [userId]
    );
    const onRecord = userInfo.rows[0]?.google_workspace_id;
    const googleWorkspaceId = asGoogleAccountId(onRecord);
    if (onRecord && !googleWorkspaceId && req.body?.google_action !== 'keep') {
      return fail(res, 409, 'not_linked', `${NOT_AN_ACCOUNT_ID} Nothing was changed. To delete the person in Helios only, choose to keep the Google account.`);
    }

    // What happens in Google: the admin's choice, else the organisation's default.
    // Saved settings that cannot be read in full name no default: Google is kept as it is.
    let googleAction: 'keep' | 'suspend' | 'delete' = 'keep';
    if (googleWorkspaceId) {
      try {
        const settings = await loadSyncSettings(organizationId);
        googleAction = resolveDeletionAction(
          req.body?.google_action,
          settings.needs_saving ? 'keep' : settings.deletion_default
        );
      } catch (e: any) {
        if (e instanceof SyncSettingsError) return badRequest(res, e.message);
        throw e;
      }
    }

    // Snapshot the Google account first (profile, groups, licence, mail
    // settings) so a Restore after Google's 20-day window can re-create it.
    let snapshotTaken = true;
    if (googleWorkspaceId) {
      const snap = await userSnapshotService.capture(organizationId, {
        userId,
        googleWorkspaceId,
        primaryEmail: userToDelete.email,
        reason: 'delete',
        takenBy: req.user?.userId || null,
      });
      if (!snap.success) {
        snapshotTaken = false;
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
        // An account Google has no more counts as deleted: deleteUser looked, and says so.
        if (!result.success) {
          logger.warn('Google refused the delete action; user not deleted in Helios', { googleWorkspaceId, googleAction, error: result.error });
          return fail(res, 502, 'upstream_error',
            'unconfirmed' in result && result.unconfirmed
              ? `Google did not confirm whether ${userToDelete.email} was deleted there. Nothing was changed in Helios. Try again in a few minutes: an account that is gone by then counts as deleted.`
              : `Google did not ${googleAction} ${userToDelete.email}. Nothing was changed in Helios.`,
            { google: { action: googleAction, ok: false } });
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
    await db.inTransaction(async () => {
      await deletePerson(userId, req.user?.userId || null, deleteReason);
      // Their accounts stay as they are: no scheduled offboarding may change that later.
      if (googleAction === 'keep') {
        await stopOffboardings(userId, { reason: REMOVED_ACCOUNTS_KEPT, by: req.user?.userId, notBegun: true });
      }
    });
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

    // A restore starts afresh; a missing snapshot is said on GET /users/:id/details.
    setNotices(organizationId, userId, 'restore', []);
    setNotices(organizationId, userId, 'delete', snapshotTaken ? [] : [{
      code: 'snapshot_not_taken',
      message: 'A snapshot of the Google account was not taken, so a restore after Google keeps the account (20 days) cannot re-create it.',
    }]);

    // core people.delete: the deleted person. What was done in Google is the
    // caller's choice (or the default) and is in GET /users/:id/details.
    const person = await readPersonItem(userId, organizationId);
    return ok(res, person);
  } catch (error: any) {
    logger.error('Failed to delete user', { error: error.message });
    return serverError(res, 'Failed to delete user');
  }
});

/** Said to the admin who makes someone active, or restores them, when that stopped an offboarding. */
const OFFBOARDING_CANCELLED = 'The offboarding that was under way for this person was cancelled.';

/**
 * Apply a suspend/restore to every platform the user is bound to.
 * Returns per-platform outcomes; ok=false if any bound platform failed.
 */
export async function applyStatusToPlatforms(
  organizationId: string,
  user: { id: string; email: string; google_workspace_id?: string | null; microsoft_365_id?: string | null },
  status: 'suspended' | 'active',
): Promise<{ ok: boolean; error?: string; platforms: Array<{ platform: 'google' | 'microsoft'; action: string; success: boolean; error?: string }> }> {
  const platforms: Array<{ platform: 'google' | 'microsoft'; action: string; success: boolean; error?: string }> = [];
  const action = status === 'suspended' ? 'suspend' : 'restore';

  if (user.google_workspace_id) {
    const googleId = asGoogleAccountId(user.google_workspace_id);
    const r = !googleId ? { success: false, error: NOT_AN_ACCOUNT_ID }
      : status === 'suspended'
        ? await googleWorkspaceService.suspendUser(organizationId, googleId)
        : await googleWorkspaceService.restoreUser(organizationId, googleId);
    platforms.push({ platform: 'google', action, success: r.success, error: r.error });
  }

  // Helios has their Microsoft 365 account as deleted: nobody is said to be
  // suspended before Microsoft says so too. There after all, it is linked again.
  const marked = status === 'suspended' && !user.microsoft_365_id
    ? await accountMarkedDeleted(organizationId, { id: user.id, hasGoogle: !!user.google_workspace_id }) : null;
  if (marked?.state === 'present') user.microsoft_365_id = marked.id;
  if (marked?.state === 'unknown') platforms.push({ platform: 'microsoft', action, success: false, error: marked.why });

  if (user.microsoft_365_id) {
    try {
      const microsoftId = asMicrosoftAccountId(user.microsoft_365_id);
      const initialized = await microsoftGraphService.initialize(organizationId);
      if (!initialized) {
        platforms.push({ platform: 'microsoft', action, success: false, error: 'Microsoft 365 is not configured' });
      } else if (!microsoftId) {
        platforms.push({ platform: 'microsoft', action, success: false, error: NOT_AN_ACCOUNT_ID });
      } else {
        if (status === 'suspended') await microsoftGraphService.disableUser(microsoftId);
        else await microsoftGraphService.enableUser(microsoftId);
        platforms.push({ platform: 'microsoft', action, success: true });
      }
    } catch (e: any) {
      // The caught text stays in the log; the reply gets a fixed message.
      logger.warn('Microsoft 365 refused a status change', { action, error: e?.message });
      platforms.push({ platform: 'microsoft', action, success: false, error: 'Microsoft 365 refused the change' });
    }
  }

  const failed = platforms.filter(p => !p.success);
  if (failed.length > 0) {
    const names = failed.map(f => f.platform === 'google' ? 'Google Workspace' : 'Microsoft 365').join(' and ');
    // Google answers 412 "User creation is not complete." for an account made
    // seconds ago. Say when it is worth trying again.
    const notReady = failed.some(f => isGoogleSetupRefusal(f.error))
      ? ' Google is still setting up this new account.' + (failed.length === platforms.length ? ' Nothing was changed; try' : ' Try') + ' again in a minute.'
      : '';
    // The other one did it, and that stays: say so.
    const done = platforms.filter(p => p.success).map(p => p.platform === 'google' ? 'Google Workspace' : 'Microsoft 365');
    const changed = done.length ? done.join(' and ') + ' did it: the account is ' + status + ' there.' : '';
    return {
      ok: false,
      error: 'Could not ' + action + ' ' + user.email + ' on ' + names + ': ' + failed.map(f => f.error).join('; ').replace(/\.?$/, changed ? '. ' : '$&') + changed + notReady,
      platforms,
    };
  }
  return { ok: true, platforms };
}

/**
 * PATCH /api/v1/organization/users/:person_id/status
 * Change user status (active, staged, suspended)
 */
router.patch('/users/:person_id/status', requirePermission('accounts:write'), guardTarget('person_id'), refuseOldStatusNames, heliosIdOnly, async (req: Request, res: Response) => {
  try {
    if (refusedOldReassignment(res, req.body?.reassign_reports)) return;
    const { person_id: userId } = req.params;
    const { status } = req.body;

    // Validate status
    const validStatuses = ['active', 'staged', 'suspended'];
    if (!status || !validStatuses.includes(status)) {
      return badRequest(res, 'Invalid status. Must be active, staged, or suspended');
    }

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return unauthorized(res, 'Organization ID not found');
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
      return notFound(res, 'User not found');
    }

    const oldStatus = userResult.rows[0].status;

    // A blocked account is activated only by an explicit unblock, and only by
    // an administrator. Checked before any platform is touched.
    const unblock = req.body?.unblock === true;
    if (status === 'active' && (await isBlocked(userId))) {
      if (!unblock) {
        return fail(res, 409, 'account_blocked', BLOCKED_MESSAGE);
      }
      if (!callerIsAdmin) {
        return refusePermission(res, 'admin:full', 'Only an administrator can unblock an account');
      }
    }

    // LAST-OWNER / LAST-ADMIN GUARD first: a refusal must happen before any
    // platform is touched (lib/account-guard.ts; owners count as administrators).
    if (status !== 'active') {
      const d = await checkTarget(req.user!.userId, userId, { removesAccess: true });
      if (!d.ok) {
        return refuseTarget(res, d);
      }
    }

    // No-orphans policy: nobody is suspended while people still report to
    // them, unless the reports are reassigned in this same request
    // (body.reassign_reports = { mode: 'all_to_one', target_manager_id } or
    // { mode: 'individual', assignments }). Enforced here, not only in the wizard.
    let reassigned: { total_reports: number; reassigned_count: number; results: any[] } | null = null;
    if (status === 'suspended') {
      let reassignInput;
      try {
        reassignInput = orgPolicyService.parseReassignInput(req.body?.reassign_reports);
      } catch (e: any) {
        if (e instanceof ReassignInputError) return badRequest(res, e.message);
        throw e;
      }
      let orphans = await orgPolicyService.checkNoOrphans(organizationId, userId);
      if (!orphans.ok && reassignInput) {
        if (await refusedReassignment(req, res, organizationId, userId, reassignInput)) return;
        try {
          reassigned = await orgPolicyService.reassignDirectReports(organizationId, userId, reassignInput);
        } catch (e: any) {
          if (e instanceof ReassignInputError) return badRequest(res, e.message);
          throw e;
        }
        orphans = await orgPolicyService.checkNoOrphans(organizationId, userId);
      }
      if (!orphans.ok) {
        return fail(res, 409, 'has_direct_reports', orgPolicyService.describeOrphans('suspend', orphans.reports), {
          orphans: orphans.reports.map((r) => ({ id: r.id, email: r.email, name: [r.first_name, r.last_name].filter(Boolean).join(' ') })),
          reassigned,
          hint: 'Reassign their manager (Edit user, or the offboarding wizard) or send reassign_reports with this request.'
        });
      }
    }

    // Reach the bound platform(s) BEFORE touching the local row. Until
    // 2026-09-07 this route only flipped the local status: "Suspend" in the
    // Users list left the Google/Microsoft account fully active while Helios
    // showed Suspended. A platform failure must surface, never be swallowed.
    // To be active means not to be offboarded by a run that has begun, whatever
    // the platforms answer: stopped first, so that none goes on while they are
    // asked. One planned for a later day stays, and the reply says so.
    // A deletion that was sent cannot be called back: then the reply says that.
    const wasRunning = status === 'active' && isRunning(userId);
    const tooLate = status === 'active' && deletionSent(userId);
    const cancelledOffboardings = status === 'active'
      ? await stopOffboardings(userId, { reason: MADE_ACTIVE, by: req.user?.userId }) : [];
    const planned = status === 'active' ? await plannedOffboardings(userId) : [];
    const offboardings = {
      cancelled_offboardings: cancelledOffboardings, offboarding_cancelled: wasRunning || cancelledOffboardings.length > 0,
      offboarding_deletion_sent: tooLate, planned_offboardings: planned,
    };
    if (status === 'suspended' || status === 'active') {
      const platformResult = await applyStatusToPlatforms(organizationId, userResult.rows[0], status);
      if (!platformResult.ok) {
        // What one provider did is recorded though the other refused: the
        // directory shows it.
        const changed = platformResult.platforms.filter((p) => p.success);
        for (const { platform } of changed) await setPlatformState(userId, platform === 'google' ? 'google_workspace' : 'microsoft_365', status);
        if (changed.length > 0) {
          if (status === 'suspended') await endSessions(userId);
          else forgetRequestAccess(userId);
        }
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
          outcome: changed.length > 0 ? 'partial' : 'failure',
          changesBefore: { status: oldStatus },
          changesAfter: { platforms: platformResult.platforms, cancelled_offboardings: cancelledOffboardings },
        });
        const message = platformResult.error ?? 'A connected platform refused the change.';
        const said = [offboardings.offboarding_cancelled ? OFFBOARDING_CANCELLED : null, tooLate ? DELETION_SENT : null, stillPlanned(planned)].filter(Boolean).join(' ');
        return fail(res, 502, 'upstream_error', said ? `${message.replace(/\.$/, '')}. ${said}` : message, { platforms: platformResult.platforms, ...offboardings });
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
      await reinstateAccount(userId, { unblock, by: req.user?.userId, asked: true });
      await userSnapshotService.endDeparture(organizationId, userId);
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

    return ok(res, {
      person_id: userId,
      status,
      is_active: isActive,
      reassigned,
      platforms: res.locals.platforms ?? [],
      ...offboardings
    });
  } catch (error: any) {
    logger.error('Failed to update user status', { error: error.message });
    return serverError(res, 'Failed to update user status');
  }
});

/** Said wherever Helios makes a new Google Workspace account in place of one that is gone. */
const NEW_NOT_RESTORED = 'It is a new account, not a restore: the mail, files and calendar of the old one do not come back.';

/** What to do about an account that cannot be signed in to. `suspended`: the person is suspended in Helios too. */
const stillBlocked = (what: string, suspended: boolean, otherwise: string, back = true): string =>
  ` ${what}${back ? ', as it was when it was deleted: an offboarding does that first' : ''}. ${suspended ? 'Make the person active to let them sign in again.' : otherwise}`;

/** What a restore did at Microsoft, for the admin. */
function microsoftNotice(result: MicrosoftRestore, suspended: boolean, address: string): NewNotice {
  const provider = 'microsoft_365' as const;
  if ('message' in result) {
    return { code: 'microsoft_not_restored', provider, outcome: result.outcome, message: result.message };
  }
  const blocked = result.suspended
    ? stillBlocked('Sign-in to it is blocked in Microsoft 365', suspended, `To turn it on, run "helios m365 users enable ${address}" in the Developer Console.`, result.outcome === 'restored')
    : result.suspended === null ? ' Helios could not see yet whether sign-in to it is blocked; the next sync shows it.' : '';
  return result.outcome === 'restored'
    ? { code: 'microsoft_restored', provider, outcome: 'restored', message: `Their Microsoft 365 account was restored, and Microsoft brings its mailbox, licences and groups back with it.${blocked}` }
    : { code: 'microsoft_not_deleted', provider, outcome: 'not_deleted', message: `Their Microsoft 365 account is not deleted, so nothing was changed there.${blocked}` };
}

/**
 * PATCH /api/v1/organization/users/:person_id/restore
 * Restore a soft-deleted user, with their Google Workspace and Microsoft 365
 * accounts. For someone who is not deleted, it restores their Microsoft 365
 * account when that one is.
 *
 * `if_google_gone` answers a 409 that lists `choices`: Google keeps the account
 * no longer, so Helios makes a new one from its snapshot (`new_account`), links
 * the other Google account that has the address now (`link_existing`), or
 * restores the person with no Google account (`without`).
 */
router.patch('/users/:person_id/restore', requirePermission('people:delete'), guardTarget('person_id'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;
    const ifGoogleGone = req.body?.if_google_gone as unknown;
    if (ifGoogleGone !== undefined && ifGoogleGone !== 'new_account' && ifGoogleGone !== 'link_existing' && ifGoogleGone !== 'without') {
      return badRequest(res, 'if_google_gone must be "new_account", "link_existing" or "without"');
    }

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');


    // Check if user exists and is deleted
    const userResult = await db.query(
      // The Google link, even when a sync has since marked that account deleted.
      `SELECT pd.id, pd.email, pd.status, pd.organizational_unit, pd.deleted_at,
              COALESCE(pd.google_workspace_id,
                       (SELECT pa.external_id FROM platform_accounts pa
                         WHERE pa.person_id = pd.id AND pa.source = 'google_workspace'
                         ORDER BY pa.state_changed_at DESC NULLS LAST, pa.updated_at DESC LIMIT 1)) AS google_workspace_id,
              (SELECT jsonb_build_object('external_id', ms.external_id, 'email', ms.email, 'platform_state', ms.platform_state, 'sync_status', ms.sync_status)
                 FROM platform_accounts ms WHERE ms.person_id = pd.id AND ms.source = 'microsoft_365'
                ORDER BY ms.platform_state = 'deleted', ms.updated_at DESC LIMIT 1) AS microsoft
         FROM person_directory pd WHERE pd.id = $1 AND pd.organization_id = $2`,
      [userId, organizationId]
    );

    if (userResult.rows.length === 0) return notFound(res, 'User not found');

    const microsoft: MicrosoftLink | null = userResult.rows[0].microsoft ?? null;
    const microsoftAddress = microsoft?.email ?? userResult.rows[0].email;
    const user = { ...userResult.rows[0], google_workspace_id: asGoogleAccountId(userResult.rows[0].google_workspace_id) as string | null };

    // Recorded before anything changes (here or in Google); refused when it cannot be.
    const audit = await beginAudit(req, {
      action: 'person.restore',
      targetType: 'person',
      targetId: userId,
      targetIdentifier: user.email,
      changesBefore: { status: user.status },
    });
    if (!audit) return serverError(res, AUDIT_REFUSAL);
    closeAuditOnFinish(res, audit);
    const daysSinceDeleted = user.deleted_at
      ? Math.floor((Date.now() - new Date(user.deleted_at).getTime()) / 86400000)
      : 0;

    // deleted_at is the record of a deletion. status alone is not enough: a row
    // whose status was overwritten while deleted_at stayed set must still be
    // restorable.
    if (user.status !== 'deleted' && !user.deleted_at) {
      const open = microsoft?.platform_state === 'deleted' || microsoft?.sync_status === RESTORE_UNCONFIRMED;
      const back = microsoft && await restoreMicrosoftAccount(organizationId, { id: userId, email: user.email, hasGoogle: !!user.google_workspace_id }, microsoft);
      if (!back || (back.outcome === 'not_deleted' && !open)) return fail(res, 400, 'not_deleted', 'User is not deleted');
      forgetRequestAccess(userId);
      const notice = microsoftNotice(back, user.status === 'suspended', microsoftAddress);
      const done = !('message' in back);
      await audit.done(done ? 'success' : 'failure', { changesAfter: { microsoft: back }, ...(done ? {} : { errorMessage: notice.message }) });
      setNotices(organizationId, userId, 'restore', [notice]);
      return done ? ok(res, await readPersonItem(userId, organizationId)) : fail(res, 409, 'microsoft_not_restored', notice.message);
    }

    // Before anything is made or changed at Google: two people cannot have one address.
    const addressTaken = async (address: string): Promise<boolean> => {
      const other = (await db.query(
        `SELECT person_display_name(p) AS name FROM people p
          WHERE p.organization_id = $1 AND lower(p.email) = lower($2) AND p.id <> $3 AND p.deleted_at IS NULL LIMIT 1`,
        [organizationId, address, userId],
      )).rows[0];
      if (!other) return false;
      fail(res, 409, 'address_in_use', `${address} belongs to ${other.name && other.name !== address ? other.name : 'another person'} in Helios now. Give them another address first, then restore this person. Nothing was changed.`);
      return true;
    };
    if (user.email && await addressTaken(user.email)) return;

    // A Google-bound user is restored in Google FIRST (users.undelete, valid
    // for 20 days after deletion). Until 2026-09-08 this route only flipped
    // the local row and the Google account stayed deleted.
    let googleRestored = false;
    let recreated: { snapshot_id: string; taken_at: string; google_workspace_id: string; restored?: { groups: number; licenses: number }; failures: string[] } | null = null;
    // Set when the Google account turned out not to be deleted at all, so only
    // the Helios record is restored.
    let heliosOnly: { suspended: boolean; relinked: boolean } | null = null;
    // Google has the account no more, and the admin chose to go on without one.
    let withoutGoogle = false;
    // Another Google account that has their address: said, and linked only when asked for.
    let addressHeld: string | null = null;
    let otherName = '';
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
          // The address belongs to another Google account: a newer one of
          // theirs, or somebody else's. Helios cannot tell, so it asks.
          otherName = live.name ? ` (${live.name})` : '';
          addressHeld = `${user.email} is the address of another Google account now${otherName}`;
          const holder = await db.query(
            'SELECT id FROM person_directory WHERE organization_id = $1 AND google_workspace_id = $2 AND id <> $3',
            [organizationId, live.googleId, userId]
          );
          if (ifGoogleGone === 'without') withoutGoogle = true;
          else if (holder.rows.length > 0) {
            return fail(res, 409, 'google_account_linked_elsewhere',
              `Google no longer has their account. ${addressHeld}, and that one is linked to another person in Helios. You can restore the person without a Google Workspace account. Nothing was changed.`,
              { days_since_deleted: daysSinceDeleted, past_window: false, choices: ['without'] });
          } else if (ifGoogleGone !== 'link_existing') {
            return fail(res, 409, 'google_address_taken',
              `Google no longer has their account. ${addressHeld}. Link it only if it is theirs. Without it, the next sync links it to them all the same while both have this address. Nothing was changed.`,
              { days_since_deleted: daysSinceDeleted, past_window: false, choices: ['link_existing', 'without'] });
          }
          // Checked like any newly linked account (lib/account-link.ts). Its
          // address is this person's: that is how it was found.
          const answer = withoutGoogle ? null : await checkAccountLink({
            organizationId, actorAccountId: req.user!.userId, source: 'google_workspace', value: live.googleId,
            personId: userId, personEmail: user.email, confirmedEmail: user.email, inPlaceOfGone: true,
          });
          if (answer?.ok === false) return fail(res, answer.status, answer.code, answer.message, answer.details);
          const link = answer?.link;
          if (link) await db.inTransaction(() => storeAccountLink(organizationId, userId, link));
          if (!withoutGoogle) user.google_workspace_id = live.googleId;
        }
        if (!withoutGoogle) heliosOnly = { suspended: live.suspended, relinked };
      } else if (!gw.success && gw.pastWindow && live?.answer !== 'gone') {
        // Nothing to undelete, and Google would not say whether the account
        // exists. Do not guess: re-creating an account that is still there, or
        // reviving a person whose account is gone, are both wrong.
        return fail(res, 409, 'google_state_unknown',
          'Google has no deleted account to restore for this person, and Helios could not check whether the account still exists in Google. Nothing was changed. Try again in a few minutes.',
          { days_since_deleted: daysSinceDeleted, past_window: false });
      } else if (!gw.success && gw.pastWindow && ifGoogleGone === 'without') {
        withoutGoogle = true;
      } else if (!gw.success && gw.pastWindow) {
        // Google has neither a deleted nor a live account: a new one can be made from a snapshot.
        const gone = `Google no longer has this account, deleted or active (Helios marked this person deleted ${daysSinceDeleted} day(s) ago; Google keeps deleted users for 20 days)`;
        if (!lastSnapshot) {
          return fail(res, 409, 'past_restore_window',
            `${gone}, and Helios has no snapshot to make a new one from. You can restore the person without a Google Workspace account. Nothing was changed.`,
            { days_since_deleted: daysSinceDeleted, past_window: true, snapshot: false, choices: ['without'] });
        }
        if (ifGoogleGone !== 'new_account') {
          return fail(res, 409, 'new_google_account_needed',
            `${gone}. Helios can make a new one from the snapshot it took. ${NEW_NOT_RESTORED} Nothing was changed.`,
            { days_since_deleted: daysSinceDeleted, past_window: true, snapshot: true, choices: ['new_account', 'without'] });
        }
        // The one from before they were offboarded has the groups and licences;
        // the address is the last one the account had.
        const snapshot = await userSnapshotService.beforeDeparture(organizationId, lastSnapshot);
        if (lastSnapshot.primary_email && await addressTaken(lastSnapshot.primary_email)) return;
        const rc = await userSnapshotService.recreate(organizationId, snapshot.id, {
          actorId: req.user?.userId, primaryEmailOverride: lastSnapshot.primary_email,
        });
        if (!rc.success) {
          logger.warn('Re-creating a Google account from its snapshot failed', { userId, snapshotId: snapshot.id, error: rc.error });
          return fail(res, 409, 'recreate_failed',
            `Google can no longer restore this account, and making a new one from the ${new Date(snapshot.taken_at).toISOString().slice(0, 10)} snapshot failed. The person is still deleted.`,
            { days_since_deleted: daysSinceDeleted, past_window: true, snapshot: true, choices: ['new_account', 'without'] });
        }
        recreated = {
          snapshot_id: snapshot.id,
          taken_at: snapshot.taken_at,
          google_workspace_id: rc.googleWorkspaceId!,
          restored: rc.restored,
          failures: rc.failures || []
        };
        await unlinkPlatformAccount(userId, 'google_workspace');
        // What the old account was does not count against the new one.
        await liftPlatformSuspension(userId, 'google_workspace');
        await upsertPlatformAccount({
          organization_id: organizationId, source: 'google_workspace',
          external_id: String(rc.googleWorkspaceId), person_id: userId, email: user.email,
        });
        user.google_workspace_id = rc.googleWorkspaceId;
      } else if (!gw.success) {
        logger.warn('Google Workspace rejected the restore', { userId, error: gw.error });
        return fail(res, 409, 'google_refused', 'Google Workspace rejected the restore.', { days_since_deleted: daysSinceDeleted, past_window: false });
      }
      googleRestored = !heliosOnly && !withoutGoogle;
    }

    // Google restores the account in the state it was deleted in (usually
    // suspended after an offboarding). Mirror that instead of asserting active.
    let restoredStatus: 'active' | 'suspended' = 'active';
    let googleSeen = true;
    if (heliosOnly) {
      if (heliosOnly.suspended) restoredStatus = 'suspended';
    } else if (googleRestored && !recreated) {
      try {
        const g = await googleWorkspaceService.getUserByGoogleId(organizationId, user.google_workspace_id);
        if (g?.suspended) restoredStatus = 'suspended';
        googleSeen = !!g;
      } catch { googleSeen = false; /* leave active; the next sync corrects it */ }
    }

    // Restore the person (lifts only the suspension their deletion made), then
    // record the Google account's state: a suspended one keeps the person
    // suspended in Helios too.
    let [wasRunning, tooLate] = [false, false];
    const stopped = await db.inTransaction(async () => {
      await restorePerson(userId, req.user?.userId || null);
      if (withoutGoogle) {
        await unlinkPlatformAccount(userId, 'google_workspace');
        await liftPlatformSuspension(userId, 'google_workspace');
      }
      [wasRunning, tooLate] = [isRunning(userId), deletionSent(userId)];
      return stopOffboardings(userId, { reason: RESTORED, by: req.user?.userId });
    });
    if (user.google_workspace_id && !withoutGoogle) {
      await upsertPlatformAccount({
        organization_id: organizationId, source: 'google_workspace',
        external_id: String(user.google_workspace_id), person_id: userId,
        platform_state: restoredStatus,
      });
    }
    if (restoredStatus === 'active') await userSnapshotService.endDeparture(organizationId, userId);
    // After the person and Google, and after the offboardings were stopped: none deletes it again.
    const hasGoogle = !!user.google_workspace_id && !withoutGoogle;
    const microsoftBack = microsoft && await restoreMicrosoftAccount(organizationId, { id: userId, email: user.email, hasGoogle }, microsoft);
    forgetRequestAccess(userId);

    await audit.done('success', {
      changesAfter: {
        days_since_deleted: daysSinceDeleted,
        status: restoredStatus,
        ...(user.google_workspace_id && {
          google: withoutGoogle ? { outcome: 'not_possible', message: `Google no longer has the account; restored without one.${addressHeld ? ` ${addressHeld}; it was not linked.` : ''}` }
            : recreated ? { outcome: 'new_account', message: NEW_NOT_RESTORED, google_workspace_id: recreated.google_workspace_id, snapshot_taken_at: recreated.taken_at }
              : {
                outcome: heliosOnly?.relinked ? 'linked_existing' : heliosOnly ? 'not_deleted' : 'restored',
                suspended: googleSeen ? restoredStatus === 'suspended' : null,
                ...(heliosOnly?.relinked && { google_workspace_id: user.google_workspace_id }),
              },
        }),
        ...(microsoftBack && { microsoft: microsoftBack }),
      },
    });

    logger.info('User restored successfully', {
      userId: user.id,
      email: user.email,
      restoredBy: req.user?.userId,
      daysSinceDeleted
    });

    if (heliosOnly) logger.info('Restored in Helios only; the Google account was not deleted', { userId, relinked: heliosOnly.relinked });
    if (recreated) logger.info('Google account re-created from a snapshot at restore', { userId, snapshotId: recreated.snapshot_id, failures: recreated.failures });

    // Notes for the admin, served on GET /users/:id/details (the reply is core's item).
    const restoreNotices: NewNotice[] = [];
    const provider = 'google_workspace' as const;
    if (withoutGoogle) {
      restoreNotices.push({
        code: 'google_account_gone', provider, outcome: 'not_possible',
        message: `Google no longer has their account, so ${user.email} is restored without a Google Workspace account. ${addressHeld
          ? `${addressHeld}. It was not linked; the next sync links it while both have this address.` : 'You can create a new one from the Connections tab of the person.'}`,
      });
    }
    if (googleRestored && !recreated) {
      restoreNotices.push({
        code: 'google_restored', provider, outcome: 'restored',
        message: `Their Google Workspace account was restored.${restoredStatus === 'suspended' ? stillBlocked('It is suspended in Google', true, '')
          : googleSeen ? '' : ' Helios could not see whether it is suspended there; the next sync shows it.'}`,
      });
    }
    if (heliosOnly) {
      const asSuspended = restoredStatus === 'suspended' ? ' as suspended, as in Google' : '';
      const activate = asSuspended && ' Make the person active to let them sign in again.';
      restoreNotices.push(heliosOnly.relinked
        ? {
          code: 'restored_relinked', provider, outcome: 'linked_existing',
          message: `${user.email} is restored in Helios${asSuspended}. Google no longer has their account; the other Google account with this address${otherName} is linked to them now. Nothing was changed in Google.${activate}`,
        }
        : {
          code: 'restored_helios_only', provider, outcome: 'not_deleted',
          message: `${user.email} is restored in Helios${asSuspended}. Their Google account was not deleted, so nothing was changed in Google.${activate}`,
        });
    }
    if (recreated) {
      const parts = [`Google no longer had their account, so Helios made ${user.email} again from the snapshot taken ${new Date(recreated.taken_at).toISOString().slice(0, 10)}. ${NEW_NOT_RESTORED.slice(0, -1)}`];
      if (recreated.restored) parts.push(`${recreated.restored.groups} group(s) and ${recreated.restored.licenses} licence(s) restored`);
      // Only what was not restored, never Google's own words (they are in the log).
      if (recreated.failures.length) parts.push(`not restored: ${recreated.failures.map((f) => String(f).split(':')[0]).join(', ')}`);
      parts.push('The user signs in with a one-time password set by an admin');
      restoreNotices.push({ code: 'recreated_from_snapshot', provider, outcome: 'new_account', message: `${parts.join('. ')}.` });
    }
    if (microsoftBack) {
      const now = await db.query('SELECT status FROM person_directory WHERE id = $1', [userId]);
      restoreNotices.push(microsoftNotice(microsoftBack, now.rows[0]?.status === 'suspended', microsoftAddress));
    }
    if (stopped.length || wasRunning) restoreNotices.push({ code: 'offboarding_cancelled', message: OFFBOARDING_CANCELLED });
    if (tooLate) restoreNotices.push({ code: 'offboarding_deletion_sent', message: DELETION_SENT });
    const planned = stillPlanned(await plannedOffboardings(userId));
    if (planned) restoreNotices.push({ code: 'offboarding_planned', message: planned });
    setNotices(organizationId, userId, 'restore', restoreNotices);
    setNotices(organizationId, userId, 'delete', []);

    // core people.restore: the restored person. Their Google state is in GET /users/:id/details.
    const person = await readPersonItem(userId, organizationId);
    return ok(res, person);
  } catch (error: any) {
    logger.error('Failed to restore user', { error: error.message });
    return serverError(res, 'Failed to restore user');
  }
});

/**
 * POST /api/v1/organization/users/:person_id/reset-password
 * Send password reset email to user
 */
router.post('/users/:person_id/reset-password', requirePermission('passwords:write'), guardTarget('person_id'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return unauthorized(res, 'Organization ID not found');
    }


    // Get user details
    const userResult = await db.query(
      `SELECT id, email, first_name, last_name, status, alternate_email, google_workspace_id
         FROM person_directory WHERE id = $1 AND organization_id = $2`,
      [userId, organizationId]
    );

    if (userResult.rows.length === 0) {
      return notFound(res, 'User not found');
    }

    const user = userResult.rows[0];

    if (user.status === 'deleted') {
      return badRequest(res, 'Cannot reset password for a deleted user');
    }

    // D-084: a reset sends the person a setup link, so they choose the new
    // password and the admin never knows it. It goes to their personal address:
    // someone who cannot sign in cannot read their work mailbox. Someone with a
    // Google account gets the chosen password on Google too (setup link).
    if (!user.alternate_email) {
      return badRequest(res, 'Add a personal email address to this person first. The reset link goes there, because someone who cannot sign in cannot read their work mailbox.');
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
      return fail(res, 502, 'upstream_error', 'The reset link could not be sent. Check Settings > Email; nothing was changed.');
    }
    if (!sent) {
      // Not sent yet. The link is made when the email goes out, so nothing has
      // changed for the person until then.
      const why = email.state === 'queued' ? queuedReasonText(email) : 'an earlier reset link to them is already waiting';
      return ok(res, {
        email_state: 'queued',
        message: `The reset link to ${user.alternate_email} has not been sent yet: ${why}. Settings > Email shows its progress.`,
      }, 202);
    }
    return ok(res, {
      email_state: 'sent',
      message: `A reset link was sent to ${user.alternate_email}. It works for ${hours} hours.${user.google_workspace_id ? ' The password they choose becomes their Google password too.' : ''}`,
    });

  } catch (error: any) {
    logger.error('Failed to initiate password reset', { error: error.message });
    return serverError(res, 'Failed to send password reset email');
  }
});

/**
 * GET /api/v1/organization/users/:person_id/activity
 * Get activity log for a specific user
 */
router.get('/users/:person_id/activity', requirePermission('audit:read'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return unauthorized(res, 'Organization ID not found');
    }
    const q = readListQuery(req, res, 50);
    if (!q) return;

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
        se.ip_address as ip_address,
        se.created_at as timestamp,
        se.actor_email as actor_email,
        se.actor_name as actor_name,
        actor.first_name as actor_first_name,
        actor.last_name as actor_last_name
      FROM security_events se
      LEFT JOIN person_directory actor ON se.actor_id = actor.id
      WHERE se.organization_id = $1 AND (se.user_id = $2 OR se.actor_id = $2)
      ORDER BY se.created_at DESC, se.id
      LIMIT $3 OFFSET $4
    `, [organizationId, userId, q.limit + 1, q.offset]);

    logger.info('Activity logs fetched', { userId, count: result.rows.length });

    return listReply(res, result.rows, q);
  } catch (error: any) {
    logger.error('Failed to fetch activity logs', { error: error.message });
    return serverError(res, 'Failed to fetch activity logs');
  }
});

/**
 * GET /api/v1/organization/users/:person_id/groups
 * Get groups for a specific user (both access groups and GW groups)
 */
router.get('/users/:person_id/groups', requirePermission('groups:read'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return unauthorized(res, 'Organization ID not found');
    }
    const q = readListQuery(req, res);
    if (!q) return;

    // The person's groups, with each group's member count.
    const accessGroupsResult = await db.query(`
      SELECT
        g.id,
        g.external_id as external_id,
        g.name,
        g.email,
        g.description,
        (SELECT count(*)::int FROM group_members c WHERE c.group_id = g.id) as member_count,
        COALESCE(g.external_source, 'helios') as source,
        gm.membership_source as membership_source,
        COALESCE(mr.role, 'member') as "role",
        COALESCE(d.group_type, 'helios') as group_type
      FROM groups g
      JOIN group_members gm ON gm.group_id = g.id
      LEFT JOIN helios_group_member_roles mr ON mr.group_id = gm.group_id AND mr.person_id = gm.person_id
      LEFT JOIN helios_group_details d ON d.group_id = g.id
      WHERE g.organization_id = $1
        AND gm.person_id = $2
      ORDER BY g.name, g.id
      LIMIT $3 OFFSET $4
    `, [organizationId, userId, q.limit + 1, q.offset]);

    logger.info('User groups fetched', { userId, count: accessGroupsResult.rows.length });

    return listReply(res, accessGroupsResult.rows, q);
  } catch (error: any) {
    logger.error('Failed to fetch user groups', { error: error.message });
    return serverError(res, 'Failed to fetch user groups');
  }
});

// Get organization statistics (Platform-specific)
router.get('/stats', requirePermission('people:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');

    // If no organizationId, get the only organization (single-organization)

    logger.info('Fetching platform-specific organization stats', { organizationId });

    // Use the sync-scheduler service to get platform-specific stats
    const stats = await syncScheduler.getOrganizationStats(organizationId as string);

    ok(res, stats);
  } catch (error: any) {
    logger.error('Failed to fetch organization stats', { error: error.message });
    serverError(res, 'Failed to fetch organization statistics');
  }
});

// Get all administrators for the organization
router.get('/admins', requirePermission('roles:read'), async (req: Request, res: Response) => {
  try {
    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');

    // If no organizationId, get the only organization (single-organization)

    // Every person whose account holds the owner or admin role
    const adminsResult = await db.query(`
      SELECT
        id, email, first_name, last_name, role,
        is_active, created_at, last_sign_in_at
      FROM person_directory
      WHERE organization_id = $1 AND role = 'admin'
      ORDER BY first_name, last_name, email
    `, [organizationId]);

    ok(res, adminsResult.rows);
  } catch (error: any) {
    logger.error('Failed to fetch admins', { error: error.message });
    serverError(res, 'Failed to fetch administrators');
  }
});

// Promote a user to admin
//
// SECURITY: this is the ONLY way to become admin after the one-time bootstrap
// (POST /organization/setup). It is a separate, existing-admin-performed,
// AUDITED elevation — account creation routes never set a privileged role.
router.post('/admins/promote/:person_id', requirePermission('roles:write'), guardTarget('person_id'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');


    // Only an owner or admin grants a role (core refuses anyone else too).
    if (!sessionHolds(req.user, 'admin:full')) {
      return refusePermission(res, 'admin:full', 'Only administrators can promote users');
    }
    // Nobody grants themselves a role (core refuses it too).
    if (userId === req.user?.userId) {
      return fail(res, 400, 'own_role', 'You cannot change your own role');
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
      return badRequest(res, 'This person has no Helios account, so cannot be an administrator.');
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
      return notFound(res, 'User not found');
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

    ok(res, result.rows[0]);
  } catch (error: any) {
    logger.error('Failed to promote user', safeErrorFields(error));
    serverError(res, 'Failed to promote user');
  }
});

/**
 * PUT /organization/users/:person_id/role  { role: member | reader | technician | admin | owner }
 *
 * Gives the person's account one built-in role (every account also keeps
 * member). Only an owner or admin grants (core); only an owner grants or
 * removes owner; nobody changes their own role; the last owner and the last
 * administrator keep their access.
 */
router.put('/users/:person_id/role', requirePermission('roles:write'), guardTarget('person_id'), heliosIdOnly, async (req: Request, res: Response) => {
  const { person_id: userId } = req.params;
  const role = String(req.body?.role ?? '');
  if (!GRANTABLE_BUILT_IN_ROLES.includes(role as BuiltInRoleName)) {
    return badRequest(res, `role must be one of: ${GRANTABLE_BUILT_IN_ROLES.join(', ')}`);
  }
  if (userId === req.user?.userId) {
    return fail(res, 400, 'own_role', 'You cannot change your own role');
  }
  // Only an owner or admin grants a role (core refuses anyone else too).
  if (!sessionHolds(req.user, 'admin:full')) {
    return refusePermission(res, 'admin:full', 'Only an owner or administrator can grant roles');
  }
  try {
    const target = await db.query(
      `SELECT account_id, email, role, role_names FROM person_directory
        WHERE id = $1 AND organization_id = $2 AND status IS DISTINCT FROM 'deleted'`,
      [userId, req.user!.organizationId]
    );
    const row = target.rows[0];
    if (!row) return notFound(res, 'User not found');
    if (!row.account_id) {
      return badRequest(res, 'This person has no Helios account, so cannot hold a role.');
    }
    const before: string[] = Array.isArray(row.role_names) ? row.role_names : [];
    // Taking owner or administrator away is refused for the last of either.
    const losesAdmin = row.role === 'admin' && role !== 'admin' && role !== 'owner';
    const losesOwner = before.includes('owner') && role !== 'owner';
    if (losesAdmin || losesOwner) {
      const d = await checkTarget(req.user!.userId, userId, { removesAccess: true });
      if (!d.ok) return refuseTarget(res, d);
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
    return ok(res, after.rows[0]);
  } catch (error: any) {
    // Core's grant rules (only an owner grants owner, the last owner stays).
    if (error?.code === '42501') {
      return refuseForbidden(res, 'This role change is not allowed for you.');
    }
    logger.error('Failed to change a role', safeErrorFields(error));
    return serverError(res, 'Failed to change the role');
  }
});

// Demote an admin to regular user
router.post('/admins/demote/:person_id', requirePermission('roles:write'), guardTarget('person_id', { removesAccess: true }), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;

    // Get organizationId from authenticated user
    const organizationId = req.user?.organizationId;
    if (!organizationId) return unauthorized(res, 'Not authenticated');


    // Only an owner or admin removes a role (core refuses anyone else too).
    if (!sessionHolds(req.user, 'admin:full')) {
      return refusePermission(res, 'admin:full', 'Only administrators can demote users');
    }

    // Prevent self-demotion
    if (userId === req.user?.userId) {
      return fail(res, 400, 'own_role', 'You cannot demote yourself');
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
      return notFound(res, 'User not found');
    }

    // The person's open sessions carry the old role; the next request reads
    // the new one instead of waiting for the kept answer to age out.
    forgetRequestAccess(userId);

    logger.info('Admin demoted to user', {
      demotedUserId: userId,
      demotedBy: req.user?.userId
    });

    ok(res, result.rows[0]);
  } catch (error: any) {
    logger.error('Failed to demote admin', safeErrorFields(error));
    serverError(res, 'Failed to demote administrator');
  }
});

/**
 * The person someone's Google data is handed to: another person in this
 * organization, with a linked Google Workspace account. Receiving is not being
 * acted on, so the target rule is not asked about them: an owner may receive.
 * Null when the request was answered.
 */
async function transferReceiver(
  res: Response, organizationId: string, fromPersonId: string, named: unknown,
): Promise<{ id: string; email: string; account: GoogleAccountId } | null> {
  const found = await db.query(
    `SELECT id, email, google_workspace_id FROM person_directory
      WHERE (id::text = lower($1) OR lower(email) = lower($1)) AND organization_id = $2 AND deleted_at IS NULL`,
    [String(named).trim(), organizationId],
  );
  const receiver = found.rows[0];
  if (!receiver) {
    notFound(res, 'The person to transfer to was not found in this organization.');
    return null;
  }
  if (receiver.id === fromPersonId) {
    badRequest(res, 'The person to transfer to is the person the data comes from. Choose someone else.');
    return null;
  }
  const googleId = asGoogleAccountId(receiver.google_workspace_id);
  if (!googleId) {
    badRequest(res, 'The person to transfer to is not linked to a Google Workspace account.');
    return null;
  }
  return { id: receiver.id, email: receiver.email, account: googleId };
}

/**
 * Moving a manager's reports changes each report, so the target rule applies to
 * each of them; a refusal names the report to a caller who may read people. A new
 * manager is a person in this organization; they receive the reports and are not
 * changed, so an owner may be one. True when the request was refused.
 */
async function refusedReassignment(
  req: Request, res: Response, organizationId: string, leavingId: string, input: ReassignInput,
): Promise<boolean> {
  const reports: string[] = input.mode === 'all_to_one'
    ? (await db.query(
      'SELECT id FROM people WHERE reports_to_id = $1 AND organization_id = $2 AND deleted_at IS NULL',
      [leavingId, organizationId],
    )).rows.map((r: { id: string }) => r.id)
    : input.assignments.map((a) => String(a?.report_id ?? '')).filter(Boolean);
  for (const report of reports) {
    const decision = await checkTarget(req.user!.userId, report);
    if (!decision.ok && decision.status !== 404) {
      const person = sessionHolds(req.user, 'people:read')
        ? (await db.query('SELECT id, first_name, last_name, email FROM people WHERE id::text = lower($1) AND organization_id = $2', [report, organizationId])).rows[0]
        : undefined;
      const name = person && ([person.first_name, person.last_name].filter(Boolean).join(' ') || person.email);
      const by = decision.code === 'admin_only' ? 'an owner or administrator' : 'an owner';
      fail(res, decision.status!, decision.code!,
        `${name ? `${name} is one of the reports, and` : 'One of the reports is someone'} you cannot change${name ? ' them' : ''}: ${by} has to move them. Nothing was changed.`,
        person ? { report_id: person.id } : undefined);
      return true;
    }
  }
  const managers = input.mode === 'all_to_one' ? [input.target_manager_id] : input.assignments.map((a) => a?.new_manager_id);
  for (const manager of new Set(managers.filter(Boolean).map(String))) {
    const found = isUuid(manager) && (await db.query(
      'SELECT 1 FROM people WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL', [manager, organizationId],
    )).rows.length > 0;
    if (!found) {
      notFound(res, 'The new manager was not found in this organization.');
      return true;
    }
  }
  return false;
}

/**
 * POST /api/v1/organization/users/:person_id/block
 * Block user account (security lockout while maintaining delegation capability)
 */
router.post('/users/:person_id/block', requirePermission('accounts:write'), guardTarget('person_id', { removesAccess: true }), refuseOldBlockNames, heliosIdOnly, async (req: Request, res: Response) => {
  try {
    if (refusedOldForwarding(res, req.body?.email_forwarding) || refusedOldTransfer(res, req.body?.data_transfer)) return;
    const { person_id: userId } = req.params;
    const { reason, delegate_to: delegateTo, email_forwarding: emailForwarding, data_transfer: dataTransfer } = req.body;

    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return unauthorized(res, 'Organization ID not found');
    }


    // Get user details
    const userResult = await db.query(
      'SELECT * FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (userResult.rows.length === 0) {
      return notFound(res, 'User not found');
    }

    const user = userResult.rows[0];

    // The last owner and the last administrator are kept by guardTarget
    // (lib/account-guard.ts) on this route.

    if (!user.google_workspace_id) {
      return badRequest(res, 'Cannot block local-only user. Use suspend instead.');
    }

    // Who receives the person's files is settled before anything changes.
    const transferring = !!(dataTransfer?.enabled && dataTransfer?.transfer_to && dataTransfer?.items);
    const receiver = transferring ? await transferReceiver(res, organizationId, user.id, dataTransfer.transfer_to) : null;
    if (transferring && !receiver) return;

    // The account to act on, as Google has it now. The admin Helios connects
    // with is refused, as a suspend refuses it. When Google cannot say which
    // account this is, no Google step runs; the block in Helios still does.
    const googleId = asGoogleAccountId(user.google_workspace_id);
    const answer = googleId
      ? await googleWorkspaceService.readAccount(organizationId, googleId, 'block')
      : { ok: false as const, code: 'lookup_failed' as const, message: NOT_AN_ACCOUNT_ID };
    if (answer.ok === false && answer.code === 'protected_admin') {
      return fail(res, 409, 'protected_admin', `${answer.message} Nothing was changed.`);
    }
    const account = answer.ok === false ? null : answer.account;
    if (answer.ok === false) {
      logger.warn('Block: the Google account could not be read; no Google step was run', { userId, code: answer.code });
    }

    // Giving the mailbox to a delegate, or forwarding it, acts on everyone the
    // account names, and the delegate is someone in Helios with a linked
    // account: both are settled before anything changes. When Google does not
    // answer for the delegate, only that step fails and the block goes on.
    const forwarding = !!(emailForwarding?.enabled && emailForwarding?.forward_to);
    let delegate: GooglePrimaryAddress | null = null;
    if (answer.ok && (delegateTo || forwarding)) {
      const refused = await refusedOnAccount(req.user!.userId, answer);
      if (refused) return fail(res, refused.status, refused.code, `${refused.message} Nothing was changed.`);
    }
    if (account && delegateTo) {
      const found = await mailDelegate(organizationId, delegateTo, account.id);
      if (found.ok) delegate = found.address;
      else if (found.ok === false && found.status !== 502) return fail(res, found.status, found.code, `${found.message} Nothing was changed.`);
    }

    // Google steps run in this process through the Google proxy, as the
    // administrator making this request (same guards, scopes and audit).
    const google = googleAsCaller(req);
    const userPath = `admin/directory/v1/users/${account?.id}`;
    const failedSteps: string[] = [];

    // Execute block operations
    const blockResult = {
      password_reset: false,
      sessions_signed_out: false,
      asps_revoked: 0,
      tokens_revoked: 0,
      delegation_enabled: false,
      email_forwarding_enabled: false,
      data_transfer_initiated: false,
      groups_removed: 0,
      groups_not_removed: [] as string[]
    };

    const step = async (name: string, run: (account: GoogleAccount) => Promise<boolean>): Promise<boolean> => {
      try {
        const ok = !!account && await run(account);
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
    blockResult.password_reset = await step('password_reset', async () =>
      succeeded(await google('PATCH', userPath, { password: randomPassword, changePasswordAtNextLogin: false })));

    // 2. Sign out all sessions
    blockResult.sessions_signed_out = await step('sessions_signed_out', async () =>
      succeeded(await google('POST', `${userPath}/signOut`)));

    // 3. Revoke all ASPs
    await step('asps_revoked', async () => {
      const list = await google('GET', `${userPath}/asps`);
      if (!succeeded(list)) return false;
      let allRevoked = true;
      for (const asp of ((list.body as any)?.items || [])) {
        if (succeeded(await google('DELETE', `${userPath}/asps/${encodeURIComponent(asp.codeId)}`))) {
          blockResult.asps_revoked++;
        } else {
          allRevoked = false;
        }
      }
      return allRevoked;
    });

    // 4. Revoke all OAuth tokens
    await step('tokens_revoked', async () => {
      const list = await google('GET', `${userPath}/tokens`);
      if (!succeeded(list)) return false;
      let allRevoked = true;
      for (const token of ((list.body as any)?.items || [])) {
        if (succeeded(await google('DELETE', `${userPath}/tokens/${encodeURIComponent(token.clientId)}`))) {
          blockResult.tokens_revoked++;
        } else {
          allRevoked = false;
        }
      }
      return allRevoked;
    });

    // 5. Set up delegation if requested
    if (delegateTo) {
      blockResult.delegation_enabled = await step('delegation_enabled', async ({ primaryEmail }) =>
        !!delegate && succeeded(await google('POST', `gmail/v1/users/${encodeURIComponent(primaryEmail)}/settings/delegates`, { delegateEmail: delegate })));
    }

    // 6. Set up email forwarding if requested
    if (forwarding) {
      const { createHiddenForwardingGroup } = await import('../services/email-forwarding.service.js');
      blockResult.email_forwarding_enabled = await step('email_forwarding_enabled', async ({ primaryEmail }) =>
        (await createHiddenForwardingGroup({ ...user, email: primaryEmail }, emailForwarding, google, organizationId)).success);
    }

    // 7. Transfer data if requested
    if (receiver) {
      const { initiateDataTransfer } = await import('../services/data-transfer.service.js');
      blockResult.data_transfer_initiated = await step('data_transfer_initiated', async ({ id }) =>
        (await initiateDataTransfer({ from: id, to: receiver.account, items: dataTransfer.items }, google)).success);
    }

    // 7.5. Remove the user from every Google group. A list that could not be
    // read, or a group the user could not be removed from, fails the step and
    // is named: neither may pass as "no groups".
    await step('groups_removed', async ({ id }) => {
      const { googleWorkspaceService } = await import('../services/google-workspace.service.js');
      const userGroupsResult = await googleWorkspaceService.getUserGroups(organizationId, id);
      if (!userGroupsResult.success) {
        logger.warn('Could not list the user\'s groups during block', { userEmail: user.email, error: userGroupsResult.error });
        return false;
      }
      for (const group of userGroupsResult.data as Array<{ id: string; email?: string }>) {
        const removeResult = await googleWorkspaceService.removeUserFromGroup(organizationId, id, group.id);
        if (removeResult.success) {
          blockResult.groups_removed++;
        } else {
          blockResult.groups_not_removed.push(group.email || group.id);
        }
      }
      logger.info('Completed group removal during block', {
        userEmail: user.email,
        groupsRemoved: blockResult.groups_removed,
        groupsNotRemoved: blockResult.groups_not_removed,
      });
      return blockResult.groups_not_removed.length === 0;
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
        emailForwardingEnabled: blockResult.email_forwarding_enabled,
        dataTransferInitiated: blockResult.data_transfer_initiated,
        groupsRemoved: blockResult.groups_removed,
        groupsNotRemoved: blockResult.groups_not_removed,
        failedSteps
      })
    ]);

    logger.info('User account blocked', {
      userId,
      userEmail: user.email,
      blockedBy: req.user?.email,
      delegationEnabled: blockResult.delegation_enabled,
      groupsRemoved: blockResult.groups_removed
    });

    // Helios has blocked the account and ended its sessions either way; say
    // plainly when Google did not do its part, so the account is not left
    // usable in Google behind a success message.
    if (failedSteps.length > 0) {
      logger.warn('User blocked in Helios; Google Workspace steps failed', { userId, userEmail: user.email, failedSteps });
      return fail(res, 502, 'upstream_error', 'Blocked in Helios, but some Google Workspace steps failed', {
        failed_steps: failedSteps,
        result: blockResult
      });
    }

    return ok(res, blockResult);

  } catch (error: any) {
    logger.error('Failed to block user', { error: error.message, stack: error.stack });
    return serverError(res, 'Failed to block user');
  }
});

// ==========================================
// DELEGATE VALIDATION & DATA TRANSFER
// ==========================================


/**
 * @openapi
 * /organization/users/{person_id}/transfer:
 *   post:
 *     operationId: transfer_user_data
 *     summary: Initiate data transfer from one user to another
 *     description: Transfer Drive and/or Calendar data to another user
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: person_id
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
 *               - to_person_id
 *               - applications
 *             properties:
 *               to_person_id:
 *                 type: string
 *                 description: UUID or email of the person who receives the data; in this organization, with a linked Google Workspace account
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
 *         description: The person, or the person to transfer to, is not in this organization
 */
router.post('/users/:person_id/transfer', requirePermission('data_transfers:write'), guardTarget('person_id'), refuseOldTransferNames, heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;
    const { to_person_id: toPersonId, applications } = req.body;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return unauthorized(res, 'Organization ID not found');
    }

    if (!toPersonId || !applications || !Array.isArray(applications) || applications.length === 0) {
      return badRequest(res, 'to_person_id and applications array are required');
    }

    // Get source user
    const sourceResult = await db.query(
      'SELECT * FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (sourceResult.rows.length === 0) {
      return notFound(res, 'Source user not found');
    }

    const sourceUser = sourceResult.rows[0];

    const sourceGoogleId = asGoogleAccountId(sourceUser.google_workspace_id);
    if (!sourceGoogleId) return badRequest(res, 'This person is not linked to a Google Workspace account.');
    const receiver = await transferReceiver(res, organizationId, sourceUser.id, toPersonId);
    if (!receiver) return;

    // Recorded before the transfer starts; refused when it cannot be.
    const audit = await beginAudit(req, {
      action: 'data_transfer.create',
      targetType: 'person',
      targetId: userId,
      targetIdentifier: sourceUser.email,
      changesBefore: {
        to_person_id: receiver.id,
        applications,
      },
    });
    if (!audit) return serverError(res, AUDIT_REFUSAL);
    closeAuditOnFinish(res, audit);

    // Initiate transfer via Google Admin API
    const { initiateDataTransfer } = await import('../services/data-transfer.service.js');
    const transferResult = await initiateDataTransfer(
      { from: sourceGoogleId, to: receiver.account, items: applications },
      googleAsCaller(req)
    );

    if (!transferResult.success) {
      return badRequest(res, transferResult.error || 'Data transfer failed');
    }

    await audit.done('success', { changesAfter: { transfer_id: transferResult.transferId } });

    return ok(res, {
      transfer_id: transferResult.transferId,
      source_email: sourceUser.email,
      target_email: receiver.email,
      applications,
      status: 'initiated',
      message: `Data transfer initiated from ${sourceUser.email} to ${receiver.email}`
    });
  } catch (error: any) {
    logger.error('Error initiating data transfer', { error: error.message });
    return serverError(res, 'Failed to initiate data transfer');
  }
});

/**
 * @openapi
 * /organization/users/{person_id}/reassign-reports:
 *   post:
 *     operationId: reassign_direct_reports
 *     summary: Reassign direct reports to new managers
 *     description: Reassign direct reports when a manager is being offboarded
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: person_id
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
 *               target_manager_id:
 *                 type: string
 *                 description: UUID of new manager (for all_to_one mode); a person in this organization
 *               assignments:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     report_id:
 *                       type: string
 *                     new_manager_id:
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
 *       404:
 *         description: A new manager is not in this organization
 */
router.post('/users/:person_id/reassign-reports', requirePermission('people:write'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    if (refusedOldReassignment(res, req.body)) return;
    const { person_id: userId } = req.params;
    const { mode, target_manager_id: targetManagerId, assignments } = req.body;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return unauthorized(res, 'Organization ID not found');
    }


    // Validate inputs
    if (!mode || (mode !== 'all_to_one' && mode !== 'individual')) {
      return badRequest(res, 'mode must be either "all_to_one" or "individual"');
    }

    if (mode === 'all_to_one' && !targetManagerId) {
      return badRequest(res, 'target_manager_id is required for all_to_one mode');
    }

    if (mode === 'individual' && (!assignments || !Array.isArray(assignments) || assignments.length === 0)) {
      return badRequest(res, 'assignments array is required for individual mode');
    }

    const input: ReassignInput = mode === 'all_to_one' ? { mode, target_manager_id: targetManagerId } : { mode, assignments };
    if (await refusedReassignment(req, res, organizationId, userId, input)) return;

    // Get current direct reports
    let reassignedCount = 0;
    let results: any[] = [];
    let totalReports = 0;
    try {
      const r = await orgPolicyService.reassignDirectReports(organizationId, userId, input);
      reassignedCount = r.reassigned_count;
      results = r.results;
      totalReports = r.total_reports;
    } catch (e: any) {
      if (e instanceof ReassignInputError) return badRequest(res, e.message);
      throw e;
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

    return ok(res, {
      total_reports: directReports.length,
      reassigned_count: reassignedCount,
      results,
      message: `Successfully reassigned ${reassignedCount} of ${directReports.length} direct reports`
    });
  } catch (error: any) {
    logger.error('Error reassigning direct reports', { error: error.message });
    return serverError(res, 'Failed to reassign direct reports');
  }
});

/**
 * An email-settings request refused because of whose mailbox it is
 * (lib/mailbox-account.ts: no linked account, one the caller may not act on,
 * one outside the workspace's verified domains, or one Google did not answer
 * for) leaves one audit row: the person as the target and the refusal's code.
 * Best-effort: the request is refused anyway.
 */
async function recordRefusedEmailSettings(
  req: Request,
  action: 'settings.email.read' | 'settings.email.update',
  person: { id: string; email: string | null },
  refusal: MailboxRefusal,
): Promise<void> {
  const actor = auditActorOf(req);
  try {
    await securityAudit.log({
      organizationId: req.user!.organizationId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorEmail: actor.actorEmail,
      context: actor.context,
      actorIp: req.ip || undefined,
      actorUserAgent: req.get('User-Agent') || undefined,
      action,
      outcome: refusal.status === 403 ? 'blocked' : 'failure',
      targetType: 'person',
      targetId: person.id,
      targetIdentifier: person.email || '(no address)',
      errorCode: refusal.code,
      errorMessage: refusal.message,
      requestId: auditRequestId(req),
    });
  } catch {
    // The row is best-effort; the request is refused either way.
  }
}

/**
 * @openapi
 * /organization/users/{person_id}/email-settings:
 *   get:
 *     summary: Get email settings for a user
 *     description: Returns current email forwarding, vacation responder, and delegate settings
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: person_id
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
 *       403:
 *         description: The person's linked account also belongs to someone the caller cannot change (owner_only, admin_only, target_refused), or is not in one of the workspace's verified domains (impersonation_refused)
 *       409:
 *         description: The person has no linked Google Workspace account (not_linked), or Google Workspace is not configured (not_configured)
 *       502:
 *         description: Google Workspace did not answer for the linked account (upstream_error)
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.get('/users/:person_id/email-settings', requirePermission('mail_forwarding:write'), guardTarget('person_id'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const { person_id: userId } = req.params;
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return unauthorized(res, 'Organization ID not found');
    }

    // Get user
    const userResult = await db.query(
      'SELECT id, email, first_name, last_name FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (!userResult.rows[0]) {
      return notFound(res, 'User not found');
    }

    const user = userResult.rows[0];

    // Reading these settings acts as this person in Google: as their linked account.
    const answer = await personMailbox(organizationId, userId, req.user!.userId, 'read');
    if (answer.ok === false) {
      await recordRefusedEmailSettings(req, 'settings.email.read', user, answer);
      return fail(res, answer.status, answer.code, answer.message);
    }
    const { address: mailbox } = answer.mailbox;

    // Get email settings from Google Workspace
    const googleWorkspaceService = await import('../services/google-workspace.service.js');
    const gwService = new googleWorkspaceService.GoogleWorkspaceService();

    const settingsResult = await gwService.getEmailSettings(organizationId, mailbox);

    if (!settingsResult.success) {
      logger.warn('Email settings not read from Google Workspace', { organizationId });
      return serverError(res, 'Failed to retrieve email settings');
    }

    // Get delegates list
    const delegatesResult = await gwService.listGmailDelegates(organizationId, mailbox);

    return ok(res, {
      person_id: userId,
      email: user.email,
      forwarding: settingsResult.settings?.forwarding,
      vacation: settingsResult.settings?.vacation,
      delegates: delegatesResult.success ? delegatesResult.delegates : [],
      delegate_count: settingsResult.settings?.delegate_count || 0,
      max_delegates: 25 // Google's limit
    });
  } catch (error: any) {
    logger.error('Error getting email settings', { error: error.message });
    return serverError(res, 'Failed to get email settings');
  }
});

/**
 * @openapi
 * /organization/users/{person_id}/email-settings:
 *   post:
 *     operationId: update_user_email_settings
 *     summary: Update email settings for a user
 *     description: Configure email forwarding, vacation responder, and delegates for a user
 *     tags: [Users]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: person_id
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
 *                   forward_to:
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
 *               add_delegates:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: email
 *               remove_delegates:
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
 *       403:
 *         description: The person's linked account also belongs to someone the caller cannot change (owner_only, admin_only, target_refused), or is not in one of the workspace's verified domains (impersonation_refused)
 *       409:
 *         description: The person has no linked Google Workspace account (not_linked), it is the admin account Helios connects with (protected_admin), or Google Workspace is not configured (not_configured)
 *       502:
 *         description: Google Workspace did not answer for the linked account (upstream_error)
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
router.post('/users/:person_id/email-settings', requirePermission('mail_forwarding:write'), guardTarget('person_id'), refuseOldEmailSettingNames, heliosIdOnly, async (req: Request, res: Response) => {
  try {
    if (refusedOldForwarding(res, req.body?.forwarding) || refusedOldVacation(res, req.body?.vacation)) return;
    const { person_id: userId } = req.params;
    const organizationId = req.user?.organizationId;
    const { forwarding, vacation, add_delegates: addDelegates, remove_delegates: removeDelegates } = req.body;

    if (!organizationId) {
      return unauthorized(res, 'Organization ID not found');
    }

    // Get user
    const userResult = await db.query(
      'SELECT id, email, first_name, last_name FROM person_directory WHERE id = $1 AND organization_id = $2',
      [userId, organizationId]
    );

    if (!userResult.rows[0]) {
      return notFound(res, 'User not found');
    }

    const user = userResult.rows[0];

    // Every change here acts as this person in Google: as their linked
    // account, at the address Google gives for it now.
    const answer = await personMailbox(organizationId, userId, req.user!.userId, 'change');
    if (answer.ok === false) {
      await recordRefusedEmailSettings(req, 'settings.email.update', user, answer);
      return fail(res, answer.status, answer.code, answer.message);
    }
    const { address: mailbox } = answer.mailbox;

    // Recorded before anything changes in Gmail; refused when it cannot be.
    // Forwarding and delegates decide who can read this mailbox, so their
    // addresses are kept; the person is the row's target.
    const audit = await beginAudit(req, {
      action: 'settings.email.update',
      targetType: 'person',
      targetId: userId,
      targetIdentifier: user.email,
      changesBefore: {
        // Named when it is not the address the row's target is known by.
        mailbox: mailbox.toLowerCase() === String(user.email ?? '').toLowerCase() ? undefined : mailbox,
        forwarding: forwarding ? { enabled: forwarding.enabled, forward_to: forwarding.forward_to } : undefined,
        vacation: vacation ? { enabled: vacation.enabled } : undefined,
        delegates_add: Array.isArray(addDelegates) ? addDelegates : undefined,
        delegates_remove: Array.isArray(removeDelegates) ? removeDelegates : undefined,
      },
    });
    if (!audit) return serverError(res, AUDIT_REFUSAL);
    closeAuditOnFinish(res, audit);

    const googleWorkspaceService = await import('../services/google-workspace.service.js');
    const gwService = new googleWorkspaceService.GoogleWorkspaceService();

    const results: {
      forwarding?: { success: boolean; error?: string };
      vacation?: { success: boolean; error?: string };
      delegates_added?: Array<{ email: string; success: boolean; error?: string }>;
      delegates_removed?: Array<{ email: string; success: boolean; error?: string }>;
    } = {};

    // Handle forwarding
    if (forwarding !== undefined) {
      if (forwarding.enabled && forwarding.forward_to) {
        const allowed = ['leaveInInbox', 'archive', 'trash', 'markRead'];
        results.forwarding = await gwService.setupEmailForwarding(
          organizationId,
          mailbox,
          forwarding.forward_to,
          allowed.includes(forwarding.disposition) ? forwarding.disposition : 'leaveInInbox'
        );
      } else if (forwarding.enabled === false) {
        results.forwarding = await gwService.disableEmailForwarding(
          organizationId,
          mailbox
        );
      }
    }

    // Handle vacation responder
    if (vacation !== undefined) {
      if (vacation.enabled && vacation.subject && vacation.message) {
        results.vacation = await gwService.setVacationResponder(
          organizationId,
          mailbox,
          {
            subject: vacation.subject,
            body: vacation.message,
            restrictToContacts: vacation.restrict_to_contacts || false,
            restrictToDomain: vacation.restrict_to_domain || false
          }
        );
      } else if (vacation.enabled === false) {
        results.vacation = await gwService.disableVacationResponder(
          organizationId,
          mailbox
        );
      }
    }

    // Handle adding delegates (with 25 delegate limit check)
    if (addDelegates && Array.isArray(addDelegates) && addDelegates.length > 0) {
      // Check current delegate count
      const currentDelegates = await gwService.listGmailDelegates(organizationId, mailbox);
      const currentCount = currentDelegates.delegates?.length || 0;

      if (currentCount + addDelegates.length > 25) {
        return badRequest(res, `Cannot add ${addDelegates.length} delegates. Current count: ${currentCount}, maximum: 25`);
      }

      results.delegates_added = [];
      // Each is someone in Helios, given access at their linked account's address.
      for (const delegateEmail of addDelegates) {
        const delegate = await mailDelegate(organizationId, delegateEmail, answer.mailbox.id);
        if (delegate.ok === false) {
          results.delegates_added.push({ email: delegateEmail, success: false, error: delegate.message });
          continue;
        }
        const result = await gwService.addGmailDelegate(organizationId, mailbox, delegate.address);
        results.delegates_added.push({
          email: delegateEmail,
          success: result.success,
          error: result.error
        });
      }
    }

    // Handle removing delegates
    if (removeDelegates && Array.isArray(removeDelegates) && removeDelegates.length > 0) {
      results.delegates_removed = [];
      for (const delegateEmail of removeDelegates) {
        const result = await gwService.removeGmailDelegate(organizationId, mailbox, delegateEmail);
        results.delegates_removed.push({
          email: delegateEmail,
          success: result.success,
          error: result.error
        });
      }
    }

    // The outcome: every part done, some, or none.
    const parts = [
      results.forwarding, results.vacation,
      ...(results.delegates_added ?? []), ...(results.delegates_removed ?? []),
    ].filter((p): p is { success: boolean; error?: string } => Boolean(p));
    const failed = parts.filter((p) => !p.success).length;
    await audit.done(failed === 0 ? 'success' : failed === parts.length ? 'failure' : 'partial', {
      changesAfter: {
        forwarding: results.forwarding ? { success: results.forwarding.success } : undefined,
        vacation: results.vacation ? { success: results.vacation.success } : undefined,
        delegates_added: results.delegates_added?.map((d) => ({ email: d.email, success: d.success })),
        delegates_removed: results.delegates_removed?.map((d) => ({ email: d.email, success: d.success })),
      },
      ...(failed > 0 ? { errorMessage: `${failed} of ${parts.length} changes failed` } : {}),
    });

    return ok(res, {
      person_id: userId,
      email: user.email,
      results
    });
  } catch (error: any) {
    logger.error('Error updating email settings', { error: error.message });
    return serverError(res, 'Failed to update email settings');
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
async function loadGoogleBoundUser(req: Request, res: Response): Promise<{ organizationId: string; email: string; primary: string } | null> {
  const organizationId = req.user?.organizationId;
  if (!organizationId) { unauthorized(res, 'Organization ID not found'); return null; }
  const { person_id: userId } = req.params;
  const r = await db.query(
    `SELECT email, google_workspace_id FROM person_directory WHERE id = $1 AND organization_id = $2`,
    [userId, organizationId]
  );
  if (r.rows.length === 0) { notFound(res, 'User not found'); return null; }
  if (!r.rows[0].google_workspace_id) { badRequest(res, 'User is not bound to Google Workspace'); return null; }
  const googleId = asGoogleAccountId(r.rows[0].google_workspace_id);
  if (!googleId) { fail(res, 409, 'not_linked', NOT_AN_ACCOUNT_ID); return null; }
  // Google's licence calls take the account's primary address, not its id.
  const answer = await googleWorkspaceService.readAccount(organizationId, googleId);
  if (answer.ok === false) { fail(res, 502, 'upstream_error', answer.message); return null; }
  return { organizationId, email: r.rows[0].email, primary: answer.account.primaryEmail }; // snake-case-allow organizationId: read by the three licence routes, not sent
}

router.get('/users/:person_id/google-license', requirePermission('platform_licenses:read'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const u = await loadGoogleBoundUser(req, res);
    if (!u) return;
    const result = await googleWorkspaceService.getUserGoogleLicenses(u.organizationId, u.primary);
    if (!result.success) {
      logger.warn('Google licence not read', { userId: req.params.person_id, error: result.error });
      return fail(res, 502, 'upstream_error', 'Could not read the licence from Google Workspace');
    }
    return ok(res, { email: u.email, licenses: result.licenses });
  } catch (error: any) {
    logger.error('Failed to read Google licence', { error: error.message });
    return serverError(res, 'Failed to read Google licence');
  }
});

router.put('/users/:person_id/google-license', requirePermission('platform_licenses:write'), guardTarget('person_id'), refuseOldLicenceNames, heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const u = await loadGoogleBoundUser(req, res);
    if (!u) return;
    const skuId = String(req.body?.sku_id || '').trim();
    const productId = String(req.body?.product_id || productOfSku(skuId) || GOOGLE_WORKSPACE_PRODUCT).trim();
    if (!skuId) return badRequest(res, 'sku_id is required');
    const result = await googleWorkspaceService.assignGoogleLicense(u.organizationId, u.primary, skuId, productId);
    if (!result.success) {
      const refusal = explainLicenceRefusal('assign', result.error, result.googleStatus);
      return fail(res, refusal.status, refusal.reason, refusal.message, { google_status: refusal.googleStatus ?? null });
    }
    await activityTracker.trackUserChange(u.organizationId, req.params.person_id, req.user?.userId || '', req.user?.email || '', 'updated', {
      googleLicense: { productId, skuId, action: result.action }
    });
    return ok(res, { email: u.email, product_id: productId, sku_id: skuId, action: result.action });
  } catch (error: any) {
    logger.error('Failed to assign Google licence', { error: error.message });
    return serverError(res, 'Failed to assign Google licence');
  }
});

router.delete('/users/:person_id/google-license', requirePermission('platform_licenses:write'), guardTarget('person_id'), refuseOldLicenceNames, heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const u = await loadGoogleBoundUser(req, res);
    if (!u) return;
    const skuId = String(req.query.sku_id || req.body?.sku_id || '').trim();
    const productId = String(req.query.product_id || req.body?.product_id || productOfSku(skuId) || GOOGLE_WORKSPACE_PRODUCT).trim();
    if (!skuId) return badRequest(res, 'sku_id is required');
    const result = await googleWorkspaceService.removeGoogleLicense(u.organizationId, u.primary, skuId, productId);
    if (!result.success) {
      const refusal = explainLicenceRefusal('remove', result.error, result.googleStatus);
      return fail(res, refusal.status, refusal.reason, refusal.message, { google_status: refusal.googleStatus ?? null });
    }
    await activityTracker.trackUserChange(u.organizationId, req.params.person_id, req.user?.userId || '', req.user?.email || '', 'updated', {
      googleLicense: { productId, skuId, action: 'removed' }
    });
    return ok(res, { email: u.email, product_id: productId, sku_id: skuId, action: 'removed' });
  } catch (error: any) {
    logger.error('Failed to remove Google licence', { error: error.message });
    return serverError(res, 'Failed to remove Google licence');
  }
});

/**
 * How many mailboxes are asked for their delegates at once. Gmail counts a
 * project's calls by the minute (1,200,000 units; this read is 1), and each
 * mailbox is asked once, so this is well inside both of its limits.
 */
const DELEGATE_READS_AT_ONCE = 10;
/** One read, its sign-in to Google included. The mailbox then counts as not checked, and the list goes on. */
const DELEGATE_READ_MS = 10_000;

router.get('/delegations', requirePermission('mail_delegates:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return badRequest(res, 'Organization not found');
    const answer = await linkedMailboxes(organizationId, req.user!.userId);
    if (answer.ok === false) return fail(res, answer.status, answer.code, answer.message);
    const { mailboxes, errors } = answer.list;
    const delegations: Array<{ mailbox: string; delegates: Array<{ email: string; verification_status: string }> }> = [];
    let checked = 0;
    const answers = await inParallel(mailboxes, DELEGATE_READS_AT_ONCE, async (mailbox) => ({
      mailbox,
      r: await withinTime(googleWorkspaceService.listGmailDelegates(organizationId, mailbox), DELEGATE_READ_MS, 'Google did not answer in time.')
        .catch((error: Error) => ({ success: false, error: error.message }) as Awaited<ReturnType<typeof googleWorkspaceService.listGmailDelegates>>),
    }));
    for (const { mailbox, r } of answers) {
      if (r.success) {
        checked++;
        if (r.delegates && r.delegates.length) delegations.push({ mailbox, delegates: r.delegates });
      } else {
        errors.push({ mailbox, error: r.error || 'The delegates could not be read.' });
      }
    }
    return ok(res, { delegations, mailboxes_checked: checked, errors });
  } catch (error: any) {
    logger.error('Failed to list org delegations', { error: error.message });
    return serverError(res, 'Failed to list delegations');
  }
});

/**
 * The mailbox and delegate of a delegation change, checked before anything is
 * changed at Google (lib/mailbox-account.ts). The mailbox is the account that
 * has the address now, and the reply names it by its primary address. An added
 * delegate must be someone in Helios with a linked account. A removed one is
 * taken as Gmail lists it: removing only takes access away.
 */
async function delegationTarget(
  req: Request,
  res: Response,
  change: 'add' | 'remove'
): Promise<{ mailbox: GooglePrimaryAddress; delegate_email: string } | null> {
  const organizationId = req.user?.organizationId;
  const mailbox = typeof req.body?.mailbox === 'string' ? req.body.mailbox.trim() : '';
  const delegateEmail = typeof req.body?.delegate_email === 'string' ? req.body.delegate_email.trim() : '';
  if (!organizationId || !mailbox || !delegateEmail) {
    badRequest(res, 'mailbox and delegate_email are required');
    return null;
  }
  const answer = await namedMailbox(organizationId, mailbox, req.user!.userId, 'change');
  if (answer.ok === false) {
    fail(res, answer.status, answer.code, answer.message);
    return null;
  }
  if (change === 'remove') return { mailbox: answer.mailbox.address, delegate_email: delegateEmail };
  const delegate = await mailDelegate(organizationId, delegateEmail, answer.mailbox.id);
  if (delegate.ok === false) {
    fail(res, delegate.status, delegate.code, delegate.message);
    return null;
  }
  return { mailbox: answer.mailbox.address, delegate_email: delegate.address };
}

/** POST /organization/delegations { mailbox, delegate_email } — add a Gmail delegate. */
router.post('/delegations', requirePermission('mail_delegates:write'), refuseOldDelegationNames, async (req: Request, res: Response) => {
  try {
    const target = await delegationTarget(req, res, 'add');
    if (!target) return;
    const result = await changeMailDelegation(req, 'add', target.mailbox, target.delegate_email);
    if (!result.success) return badRequest(res, String(result.error ?? 'The delegation was not changed'));
    return ok(res, target);
  } catch {
    logger.error('Failed to add delegate', { organizationId: req.user?.organizationId });
    return serverError(res, 'Failed to add delegate');
  }
});

/** DELETE /organization/delegations { mailbox, delegate_email } — remove a Gmail delegate. */
router.delete('/delegations', requirePermission('mail_delegates:write'), refuseOldDelegationNames, async (req: Request, res: Response) => {
  try {
    const target = await delegationTarget(req, res, 'remove');
    if (!target) return;
    const result = await changeMailDelegation(req, 'remove', target.mailbox, target.delegate_email);
    if (!result.success) return badRequest(res, String(result.error ?? 'The delegation was not changed'));
    return ok(res, target);
  } catch {
    logger.error('Failed to remove delegate', { organizationId: req.user?.organizationId });
    return serverError(res, 'Failed to remove delegate');
  }
});

/**
 * GET /organization/license-limits — the admin-configured "available licenses"
 * per platform, used to drive the dashboard license cards + limit banners.
 * null means no limit entered: the totals the platforms report are used where
 * there are any. Stored as a single JSON setting.
 */
router.get('/license-limits', requirePermission('platform_licenses:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return badRequest(res, 'Organization not found');
    const result = await db.query(
      `SELECT value FROM organization_settings WHERE organization_id = $1 AND key = 'license_limits'`,
      [organizationId]
    );
    let limits: { google: number | null; microsoft: number | null } = { google: null, microsoft: null };
    if (result.rows[0]?.value) {
      try { limits = { ...limits, ...JSON.parse(result.rows[0].value) }; } catch { /* keep defaults */ }
    }
    return ok(res, limits);
  } catch (error: any) {
    logger.error('Failed to get license limits', { error: error.message });
    return serverError(res, 'Failed to get license limits');
  }
});

/** PUT /organization/license-limits { google, microsoft } — set the per-platform
 * available-license counts. null/empty clears a platform (falls back to provider
 * total). This is display-only guidance and NEVER enforces a hard cap. */
router.put('/license-limits', requirePermission('settings:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return badRequest(res, 'Organization not found');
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
    return ok(res, JSON.parse(value));
  } catch (error: any) {
    logger.error('Failed to set license limits', { error: error.message });
    return serverError(res, 'Failed to set license limits');
  }
});

export default router;