import { google } from 'googleapis';
import { JWT } from 'google-auth-library';
import { userClient } from '../lib/google-delegation-subject.js';
import {
  GOOGLE_LICENSE_PRODUCTS, GOOGLE_VAULT_PRODUCT, GOOGLE_WORKSPACE_PRODUCT, SEAT_TOTAL_SKUS, productOfSku, skuHasVault, skuName,
} from '../config/google-license-skus.js';
import { newestReportDates, notYetAvailableAfter, pacificDate, seatTotalsFrom } from '../lib/google-usage-report.js';
import { logger } from '../utils/logger.js';
import { db } from '../database/connection.js';
import { upsertExternalGroup, syncGroupMembers, deleteGroup, peopleByEmail, peopleByGoogleId, googleMemberRole } from '../lib/group-members.js';
import { encodeServiceAccountKey, decodeServiceAccountKey } from './gw-credentials.js';
import { assertNotProtectedAdmin } from './admin-protection.js';
import {
  readGoogleAccount, readGoogleAccountAt,
  type GoogleAccountAnswer as GoogleAccountRead, type GoogleAccountId, type GoogleAccountReader, type GooglePrimaryAddress,
} from '../lib/vendor-account.js';

/** `readAccount` did not ask Google, or the account is the admin Helios connects with. */
type GoogleAccountNotActedOn = { ok: false; code: 'not_configured' | 'protected_admin'; message: string };
import {
  DELEGATION_SCOPES,
  DELEGATION_SCOPE_DETAILS,
  ADMIN_SDK_CLIENT_SCOPES,
  googleScopesForPath,
  PERMISSION_FEATURES,
  type PermissionFeature,
} from '../config/google-scopes.js';
import { ACCOUNT_PURPOSE_FIELD, HELIOS_SCHEMA_NAME, type AccountPurpose } from '../lib/account-purpose.js';
import { errorKind } from '../utils/log-safe.js';
import { googleRefusalOf, googleStatusOf, type GoogleRefusal, isAlreadyLicensed } from '../lib/google-licence-errors.js';
import { markGoogleAccountCreated } from '../lib/google-setup.js';
import { answerFromError, type GoogleAccountAnswer } from '../lib/sync-absence.js';
import { isNoCalendarError } from '../lib/google-calendar-errors.js';
import { googleConnectionErrorMessage } from '../utils/google-connection-error.js';
import { readAllPages } from '../lib/list-paging.js';
import {
  fromGoogleBuilding, fromGoogleCalendarResource, fromGoogleGroup, fromGoogleLicenseAssignment, fromGoogleOrgUnit, fromGoogleUser,
  toGoogleManager, toGoogleOrganizations,
  type GoogleGroupMetadata, type GoogleGroupReply, type GoogleModuleConfig, type GoogleUserLists, type OrgUnitReply,
} from '../lib/google-user.js';

/** What Google says about a person's live account (GoogleWorkspaceService.findLiveAccount). */
export type LiveAccountAnswer =
  | { answer: 'present'; googleId: string; suspended: boolean }
  | { answer: 'gone' | 'unknown' };

/** Upper bound on Reports API pages read by one login activity pull (1,000 events each). */
export const LOGIN_ACTIVITY_MAX_PAGES = 20;

/**
 * A tenant that has not authorised an optional scope refuses the token
 * exchange with a bare `unauthorized_client`. Name the missing scope so the
 * admin knows what to add, instead of a generic delegation error.
 */
function optionalScopeError(error: any, feature: string, scopes: string[]): string {
  const message = String(error?.message || error);
  if (!message.includes('unauthorized_client')) return message;
  return `${feature} needs the ${scopes.join(', ')} scope, which this workspace has not authorised. ` +
    'Add it to the service account in Google Admin Console > Security > API Controls > Domain-wide delegation.';
}

/** One SKU's assignments, as the Licensing API lists them. */
export interface GoogleLicenseCount {
  productId: string;
  skuId: string;
  skuName: string;
  assignedCount: number;
}

export interface ServiceAccountCredentials {
  type: string;
  project_id: string;
  private_key_id: string;
  private_key: string;
  client_email: string;
  client_id: string;
  auth_uri: string;
  token_uri: string;
  auth_provider_x509_cert_url: string;
  client_x509_cert_url: string;
}

export interface WorkspaceUser {
  id: string;
  primaryEmail: string;
  name: {
    givenName: string;
    familyName: string;
    fullName: string;
  };
  isAdmin: boolean;
  isDelegatedAdmin: boolean;
  suspended: boolean;
  orgUnitPath: string;
  creationTime: string;
  lastLoginTime?: string;
  // Extended properties
  organizations?: any[];
  phones?: any[];
  relations?: any[];
  locations?: any[];
  customSchemas?: Record<string, any>;
  department?: string;
  job_title_name?: string;
  managerEmail?: string;
  /** Google reports the account as a Workspace guest (lib/google-classification.ts). */
  isGuestUser?: boolean;
  /** The account's other addresses. */
  aliases?: string[];
  nonEditableAliases?: string[];
}

/** Google's profile fields under the names WorkspaceUser gives them. */
function googleProfile(user: GoogleUserLists): Required<Pick<WorkspaceUser, 'department' | 'job_title_name' | 'managerEmail'>> {
  const { department, job_title_name, manager_email } = fromGoogleUser(user);
  return { department, job_title_name, managerEmail: manager_email };
}

export interface ConnectionTestResult {
  success: boolean;
  message: string;
  details?: {
    project_id: string;
    client_email: string;
    domain?: string;
  };
  error?: string;
}

/**
 * One failed data-migration item (a CRAWL_FAILURE event), surfaced so an admin can
 * see WHAT failed — not just the failure count.
 */
export interface MigrationFailureDetail {
  timestamp?: string;
  execution_id?: string;
  user?: string;
  source?: string;
  target?: string;
  reason?: string;
  params: Record<string, any>;
}

/**
 * Per-migrated-user progress rollup so the UI can show status per user rather than
 * only an aggregate. The DMS audit tags per-object events with the MAILBOX OWNER
 * (SOURCE_NAME, or the email embedded in the `users/<email>/…` resource paths) —
 * NOT a stable per-user id — so we derive the user email as the group key. (Grouping
 * by TARGET_IDENTIFIER would explode: it is `users/<email>/messages/<id>`, unique
 * per message.)
 */
export interface MigrationUserProgress {
  user: string;
  execution_id: string | null;
  total: number;
  failures: number;
  by_name: Record<string, number>;
  first_activity?: string;
  last_activity?: string;
}

export class GoogleWorkspaceService {
  /**
   * Test connection with domain-wide delegation
   */
  async testConnectionWithDelegation(
    serviceAccount: ServiceAccountCredentials,
    adminEmail: string,
    domain: string
  ): Promise<ConnectionTestResult> {
    try {
      // Create JWT client with domain-wide delegation
      const jwtClient = new JWT({
        email: serviceAccount.client_email,
        key: serviceAccount.private_key,
        scopes: [
          'https://www.googleapis.com/auth/admin.directory.user',
          'https://www.googleapis.com/auth/admin.directory.group',
          'https://www.googleapis.com/auth/admin.directory.orgunit'
        ],
        subject: adminEmail // Impersonate admin for domain-wide delegation
      });

      // Create admin client
      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      // Test access: one user and one group. These are probes, not counts.
      await admin.users.list({
        domain: domain,
        maxResults: 1
      });

      // Test groups access
      await admin.groups.list({
        domain: domain,
        maxResults: 1
      });

      return {
        success: true,
        message: 'Successfully connected to Google Workspace',
        details: {
          project_id: serviceAccount.project_id,
          client_email: serviceAccount.client_email,
          domain: domain
        }
      };
    } catch (error: any) {
      logger.error('Connection test failed', { error: error.message });

      const errorMessage = googleConnectionErrorMessage(error.message);

      return {
        success: false,
        message: errorMessage,
        error: error.message
      };
    }
  }

  /**
   * Test connection with inline credentials (wrapper for testConnectionWithDelegation)
   */
  async testConnectionWithCredentials(
    serviceAccount: ServiceAccountCredentials,
    domain: string,
    adminEmail: string
  ): Promise<ConnectionTestResult> {
    return this.testConnectionWithDelegation(serviceAccount, adminEmail, domain);
  }

  /**
   * Store service account credentials for an organization with Domain-Wide Delegation
   */
  async storeServiceAccountCredentials(
    organizationId: string,
    domain: string,
    credentials: ServiceAccountCredentials,
    adminEmail?: string
  ): Promise<{ success: boolean; message: string }> {
    try {
      // Validate credentials structure
      const requiredFields = [
        'type', 'project_id', 'private_key', 'client_email', 'client_id'
      ];

      for (const field of requiredFields) {
        if (!credentials[field as keyof ServiceAccountCredentials]) {
          throw new Error(`Missing required field: ${field}`);
        }
      }

      // Store in gw_credentials table. Helios acts as the admin named here
      // (domain-wide delegation); never a guessed address.
      const adminEmailToUse = (adminEmail || '').trim();
      if (!adminEmailToUse) {
        return { success: false, message: 'The admin email to act as is required.' };
      }

      await db.query(`
        INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain, is_valid, last_validated_at, created_at, updated_at)
        VALUES ($1, $2, $3, $4, true, NOW(), NOW(), NOW())
        ON CONFLICT (organization_id)
        DO UPDATE SET
          service_account_key = EXCLUDED.service_account_key,
          admin_email = EXCLUDED.admin_email,
          domain = EXCLUDED.domain,
          is_valid = true,
          last_validated_at = NOW(),
          updated_at = NOW()
      `, [
        organizationId,
        encodeServiceAccountKey(credentials),
        adminEmailToUse,
        domain
      ]);

      logger.info('Service account credentials stored with DWD', {
        organizationId,
        domain,
        projectId: credentials.project_id,
        clientEmail: credentials.client_email
      });

      // Mark the Google Workspace module enabled + configured for this org so
      // Settings > Modules reflects "Active". The initial sync is kicked off by
      // the caller immediately after this returns, hence sync_status 'syncing'.
      await this.markModuleEnabled(
        organizationId,
        { domain, admin_email: adminEmailToUse },
        'syncing'
      );

      return {
        success: true,
        message: 'Service account credentials stored successfully with Domain-Wide Delegation'
      };

    } catch (error: any) {
      logger.error('Failed to store service account credentials', {
        organizationId,
        domain,
        error: error.message
      });

      return {
        success: false,
        message: `Failed to store credentials: ${error.message}`
      };
    }
  }

  /**
   * Mark the Google Workspace module enabled + configured for an organization.
   *
   * This is the single writer of the `organization_modules` enable-row for
   * Google Workspace. It is deliberately self-healing:
   *
   *  1. It UPSERTs the canonical module row (slug `google_workspace`) so it works
   *     even on a database where the `modules` table was never seeded (the
   *     setup-wizard onboarding path does not run `seedDefaultAdmin`, which is
   *     the only place that seeds modules).
   *  2. It then UPSERTs the `organization_modules` row.
   *
   * Historically the setup path looked up the module by the slug
   * `google-workspace` (hyphen) while it is seeded as `google_workspace`
   * (underscore). The lookup returned no rows, the enable-write was silently
   * skipped, and Settings > Modules stayed on "Disabled" even though credentials
   * were saved and the initial sync ran. Every read path
   * (google-workspace.routes.ts module-status/disable, modules.routes.ts,
   * media-files.routes.ts) uses the underscore slug, so that is the canonical value.
   */
  async markModuleEnabled(
    organizationId: string,
    config: GoogleModuleConfig,
    syncStatus: string = 'syncing'
  ): Promise<void> {
    // Ensure the canonical Google Workspace module row exists.
    const moduleResult = await db.query(
      `INSERT INTO modules (name, slug, description, version, config_schema)
       VALUES ('Google Workspace', 'google_workspace',
               'Sync users and groups from Google Workspace', '1.0.0', '{}'::jsonb)
       ON CONFLICT (slug) DO UPDATE SET updated_at = NOW()
       RETURNING id`
    );
    const moduleId = moduleResult.rows[0].id;

    await db.query(
      `INSERT INTO organization_modules
         (organization_id, module_id, is_enabled, is_configured, config, sync_status, updated_at)
       VALUES ($1, $2, true, true, $3, $4, NOW())
       ON CONFLICT (organization_id, module_id)
       DO UPDATE SET
         is_enabled = true,
         is_configured = true,
         config = $3,
         sync_status = $4,
         updated_at = NOW()`,
      [organizationId, moduleId, JSON.stringify(config), syncStatus]
    );

    logger.info('Google Workspace module marked enabled + configured', {
      organizationId,
      moduleId
    });
  }

  /**
   * Create authenticated Google Admin SDK client with Domain-Wide Delegation.
   * Scopes come from config/google-scopes.ts; a call outside the default set
   * passes its own from googleScopesForPath().
   */
  private createAdminClient(
    credentials: ServiceAccountCredentials,
    adminEmail: string,
    scopes: string[] = ADMIN_SDK_CLIENT_SCOPES.workspace
  ) {
    const jwtClient = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes,
      subject: adminEmail // This enables Domain-Wide Delegation - impersonate admin user
    });

    return google.admin({ version: 'directory_v1', auth: jwtClient });
  }

  /**
   * Create an authenticated Google Vault (eDiscovery) client via Domain-Wide
   * Delegation. Separate from the admin client because Vault needs the
   * `ediscovery` scope and a Vault-privileged admin subject.
   */
  private createVaultClient(credentials: ServiceAccountCredentials, adminEmail: string) {
    const jwtClient = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: ['https://www.googleapis.com/auth/ediscovery'],
      subject: adminEmail,
    });
    return google.vault({ version: 'v1', auth: jwtClient });
  }

  /**
   * Keep a (departing) user's Mail + Drive with Google Vault.
   * Vault is a Business Plus+ entitlement, so this is GATED: if the org holds no
   * Vault-eligible SKU we return skipped=true with a reason rather than surface a
   * raw Google 403. Creates a matter, then a MAIL hold and a DRIVE hold (Vault
   * allows one corpus per hold) covering the account. Google documents that a
   * hold keeps the data only while the account exists, so an offboarding with a
   * hold deletes nothing. Callers should record the returned matterId/holdIds.
   */
  async preserveUserWithVault(
    organizationId: string,
    userEmail: string,
    opts: { matterName?: string } = {}
  ): Promise<{
    success: boolean;
    skipped?: boolean;
    reason?: string;
    matterId?: string;
    holdIds?: string[];
    error?: string;
  }> {
    try {
      // Tier gate — the org must hold a Vault-eligible license.
      const inv = await this.getLicenseInventory(organizationId);
      if (inv.success && Array.isArray(inv.licenses)) {
        const vaultCapable = inv.licenses.some((l) => skuHasVault(l.skuId));
        // The Vault add-on could not be read: not known, so Google decides below.
        const vaultUnread = (inv.unreadProducts ?? []).includes(GOOGLE_VAULT_PRODUCT);
        if (!vaultCapable && !vaultUnread) {
          return {
            success: false,
            skipped: true,
            reason: 'Vault preservation requires Business Plus or a higher Vault-eligible edition.',
          };
        }
      }

      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace credentials not found.' };
      }
      const credRow = await db.query(
        'SELECT admin_email, domain FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );
      if (credRow.rows.length === 0) {
        return { success: false, error: 'No Google Workspace credentials for this organization.' };
      }
      // The admin saved with the service account; never a guessed address.
      const adminEmail = credRow.rows[0].admin_email;
      if (!adminEmail) {
        return { success: false, error: 'Google Workspace is not configured for this organization.' };
      }
      const vault = this.createVaultClient(credentials, adminEmail);

      const matterName = opts.matterName || `Offboarding hold - ${userEmail}`;
      const matterRes = await vault.matters.create({
        requestBody: {
          name: matterName,
          description: `Retention hold created by Helios during offboarding of ${userEmail}.`,
        },
      });
      const matterId = matterRes.data.matterId;
      if (!matterId) {
        return { success: false, error: 'Vault did not return a matter id.' };
      }

      const holdIds: string[] = [];
      for (const corpus of ['MAIL', 'DRIVE'] as const) {
        const holdRes = await vault.matters.holds.create({
          matterId,
          requestBody: {
            name: `${corpus} hold - ${userEmail}`,
            corpus,
            accounts: [{ email: userEmail }],
          },
        });
        if (holdRes.data.holdId) holdIds.push(holdRes.data.holdId);
      }

      logger.info('Vault preservation holds created', {
        organizationId,
        userEmail,
        matterId,
        holdCount: holdIds.length,
      });
      return { success: true, matterId, holdIds };
    } catch (error: any) {
      logger.error('Vault preservation failed', {
        organizationId,
        userEmail,
        error: error?.message,
      });
      return { success: false, error: error?.message || 'Vault preservation failed' };
    }
  }

  /**
   * Get stored credentials for an organization
   */
  private async getCredentials(organizationId: string): Promise<ServiceAccountCredentials | null> {
    try {
      const result = await db.query(
        'SELECT service_account_key FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (result.rows.length === 0) {
        return null;
      }

      return decodeServiceAccountKey(result.rows[0].service_account_key);
    } catch (error) {
      logger.error('Failed to get credentials', { organizationId, error: errorKind(error) });
      return null;
    }
  }

  /**
   * Test Google Workspace connection using Domain-Wide Delegation
   */
  async testConnection(
    organizationId: string,
    domain: string,
    adminEmail?: string
  ): Promise<ConnectionTestResult> {
    try {
      // Load credentials from database
      const credentials = await this.getCredentials(organizationId);

      if (!credentials) {
        return {
          success: false,
          message: 'Service account credentials not found',
          error: 'No credentials found for this organization. Please upload service account JSON file.'
        };
      }

      // The admin the caller checked (the stored one, or an address in the
      // workspace's domains); never a guessed address.
      const testAdminEmail = adminEmail || (await this.getAdminEmail(organizationId));
      if (!testAdminEmail) {
        return { success: false, message: 'Google Workspace is not configured for this organization.', error: 'not_configured' };
      }

      // Create admin client with Domain-Wide Delegation
      const adminClient = this.createAdminClient(credentials, testAdminEmail);

      // Test basic domain access
      await adminClient.domains.list({ customer: 'my_customer' });

      // Test user access to verify DWD is working. One user is enough to
      // prove access; it is not a count, so none is reported.
      await adminClient.users.list({
        customer: 'my_customer',
        maxResults: 1
      });

      logger.info('Google Workspace DWD connection test successful', {
        organizationId,
        domain,
        projectId: credentials.project_id
      });

      return {
        success: true,
        message: 'Domain-Wide Delegation connection successful',
        details: {
          project_id: credentials.project_id,
          client_email: credentials.client_email,
          domain
        }
      };

    } catch (error: any) {
      logger.error('Google Workspace DWD connection test failed', {
        organizationId,
        domain,
        error: error.message
      });

      let errorMessage = 'Connection test failed';

      if (error.message.includes('domain-wide delegation')) {
        errorMessage = 'Domain-wide delegation not properly configured. Please enable domain-wide delegation for this service account in Google Admin Console.';
      } else if (error.message.includes('insufficient permissions')) {
        errorMessage = 'Insufficient permissions. Please ensure the service account has the required scopes enabled in domain-wide delegation.';
      } else if (error.message.includes('invalid_grant')) {
        errorMessage = 'Invalid service account credentials or domain-wide delegation not properly configured.';
      } else if (error.message.includes('unauthorized_client')) {
        errorMessage = 'Service account not authorized for domain-wide delegation. Please check your Google Admin Console configuration.';
      }

      return {
        success: false,
        message: errorMessage,
        error: error.message
      };
    }
  }

  /**
   * List Google Workspace domains for an organization
   * Used for domain verification against Google Workspace
   */
  async listGoogleWorkspaceDomains(organizationId: string): Promise<{
    success: boolean;
    domains?: any[];
    error?: string;
  }> {
    try {
      const credentials = await this.getCredentials(organizationId);

      if (!credentials) {
        return {
          success: false,
          error: 'Service account credentials not found. Please configure Google Workspace integration.'
        };
      }

      // Get admin email from credentials table
      const credResult = await db.query(
        'SELECT admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (credResult.rows.length === 0) {
        return {
          success: false,
          error: 'No Google Workspace credentials found for this organization.'
        };
      }

      // The admin saved with the service account; never a guessed address.
      const adminEmail = credResult.rows[0].admin_email;
      if (!adminEmail) {
        return { success: false, error: 'Google Workspace is not configured for this organization.' };
      }

      const adminClient = this.createAdminClient(credentials, adminEmail);

      // List all domains in the Google Workspace account
      const response = await adminClient.domains.list({ customer: 'my_customer' });

      return {
        success: true,
        domains: response.data.domains || []
      };

    } catch {
      logger.error('Failed to list Google Workspace domains', { organizationId });

      return {
        success: false,
        error: 'Failed to retrieve Google Workspace domains'
      };
    }
  }

  /**
   * Get Google Workspace users using Domain-Wide Delegation
   */
  async getUsers(
    organizationId: string,
    domain: string,
    adminEmail?: string,
    maxResults: number = 100,
    opts: { allPages?: boolean } = {}
  ): Promise<{ success: boolean; users?: WorkspaceUser[]; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);

      if (!credentials) {
        return {
          success: false,
          error: 'Service account credentials not found. Please configure Domain-Wide Delegation.'
        };
      }

      // Impersonate the admin the workspace was connected with; never a
      // guessed address.
      const testAdminEmail = adminEmail || (await this.getAdminEmail(organizationId));
      if (!testAdminEmail) {
        return { success: false, error: 'Google Workspace is not configured for this organization.' };
      }
      const adminClient = this.createAdminClient(credentials, testAdminEmail);

      // Get users with Domain-Wide Delegation
      // IMPORTANT: Filter out deleted users from Google Workspace
      // Fetch ALL fields including organizations, phones, and relations
      // allPages reads every page (the sync needs the whole directory: reading
      // one page of 500 and treating everyone else as gone marked real people
      // deleted). A page that fails fails the whole call, so a caller never
      // acts on a partial list.
      const raw: any[] = [];
      let pageToken: string | undefined;
      do {
        const response = await adminClient.users.list({
          customer: 'my_customer',
          maxResults: Math.min(Math.max(1, maxResults), 500),
          orderBy: 'email',
          showDeleted: 'false',  // Exclude deleted users (use showDeleted, not query)
          projection: 'full',  // Get all user fields including custom schemas
          ...(pageToken ? { pageToken } : {}),
        });
        raw.push(...(response.data.users || []));
        pageToken = opts.allPages ? (response.data.nextPageToken || undefined) : undefined;
      } while (pageToken);

      const users: WorkspaceUser[] = raw.map((user: any) => ({
        id: user.id || '',
        primaryEmail: user.primaryEmail || '',
        name: {
          givenName: user.name?.givenName || '',
          familyName: user.name?.familyName || '',
          fullName: user.name?.fullName || ''
        },
        isAdmin: user.isAdmin || false,
        isDelegatedAdmin: user.isDelegatedAdmin || false,
        suspended: user.suspended || false,
        orgUnitPath: user.orgUnitPath || '/',
        creationTime: user.creationTime || '',
        lastLoginTime: user.lastLoginTime || undefined,
        // Extended properties
        organizations: user.organizations || [],
        phones: user.phones || [],
        relations: user.relations || [],
        locations: user.locations || [],
        customSchemas: user.customSchemas || {},
        ...googleProfile(user),
        // Carried through so the sync can record a Workspace guest; absent is not a guest.
        isGuestUser: user.isGuestUser === true,
        // Kept with the synced copy: the target rule and the directory sync know the account by them.
        ...(user.aliases?.length ? { aliases: user.aliases } : {}),
        ...(user.nonEditableAliases?.length ? { nonEditableAliases: user.nonEditableAliases } : {}),
      }));

      logger.info('Retrieved Google Workspace users via DWD', {
        organizationId,
        domain,
        userCount: users.length
      });

      return {
        success: true,
        users
      };

    } catch (error: any) {
      logger.error('Failed to retrieve Google Workspace users via DWD', {
        organizationId,
        domain,
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Get Domain-Wide Delegation setup information
   */
  getDomainWideDelegationInfo(): {
    client_id: string | null;
    service_account_email: string | null;
    required_scopes: string[];
    required_scopes_csv: string;
    scope_details: { scope: string; reason: string }[];
    /** The same scopes grouped by the feature that needs them (setup screen). */
    features: PermissionFeature[];
    setup_instructions: string[];
  } {
    // Single source of truth: config/google-scopes.ts. Advertise the FULL
    // delegation set (base + optional, e.g. Vault's ediscovery) so a one-time
    // authorisation covers every current feature — required-now and
    // optional-but-may-be-used-later — and a later release that lights up an
    // optional feature needs no re-authorisation. (The proxy still only *mints*
    // the base REQUIRED_SCOPES, so an un-authorised optional scope never
    // blanket-401s the tenant — that one feature just fails until authorised.)
    const requiredScopes = DELEGATION_SCOPES;

    return {
      client_id: process.env.GOOGLE_CLIENT_ID || null,
      service_account_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || null,
      required_scopes: requiredScopes,
      required_scopes_csv: requiredScopes.join(','),
      scope_details: DELEGATION_SCOPE_DETAILS,
      features: PERMISSION_FEATURES,
      setup_instructions: [
        'Create a service account in Google Cloud Console',
        'Download the service account JSON file',
        'Enable Domain-Wide Delegation for the service account',
        'In Google Admin Console, go to Security > API Controls > Domain-wide delegation',
        'Add the service account client ID with the required scopes',
        'Upload the service account JSON file to this platform'
      ]
    };
  }

  /**
   * Get organizational units from Google Workspace
   */
  async getOrgUnits(organizationId: string): Promise<{ success: boolean; data?: { org_units: OrgUnitReply[] }; error?: string }> {
    try {
      // Get organization info and credentials
      const orgResult = await db.query(
        'SELECT domain FROM organizations WHERE id = $1',
        [organizationId]
      );

      if (orgResult.rows.length === 0) {
        return { success: false, error: 'Organization not found' };
      }

      const domain = orgResult.rows[0].domain;

      // Get stored credentials
      const credResult = await db.query(
        'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (credResult.rows.length === 0) {
        return { success: false, error: 'No credentials found for this organization' };
      }

      const { service_account_key, admin_email } = credResult.rows[0];
      const credentials = decodeServiceAccountKey(service_account_key);

      // Create JWT client with domain-wide delegation
      const authClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.orgunit'],
        subject: admin_email // Impersonate the admin
      });

      // Create Admin SDK client
      const admin = google.admin({ version: 'directory_v1', auth: authClient });

      // Get org units
      const response = await admin.orgunits.list({
        customerId: 'my_customer', // Use 'my_customer' for the customer of the admin user
        type: 'all'
      });

      const orgUnits = (response.data.organizationUnits || []).map(fromGoogleOrgUnit);

      // How many of Helios's synced Google accounts are in each org unit
      const accountCountsResult = await db.query(`
        SELECT org_unit_path, COUNT(*) as platform_account_count
        FROM gw_synced_users
        WHERE organization_id = $1
        GROUP BY org_unit_path
      `, [organizationId]);

      const accountCounts = new Map<string | null | undefined, number>(
        accountCountsResult.rows.map((row: { org_unit_path: string; platform_account_count: string }) => [row.org_unit_path, parseInt(row.platform_account_count)])
      );

      logger.info('Retrieved organizational units', {
        organizationId,
        domain,
        count: orgUnits.length
      });

      return {
        success: true,
        data: {
          org_units: orgUnits.map((unit) => ({
            id: unit.id,
            name: unit.name,
            path: unit.path,
            parent_path: unit.parent_path || null,
            description: unit.description || '',
            block_inheritance: unit.block_inheritance || false,
            platform_account_count: accountCounts.get(unit.path) || 0
          }))
        }
      };

    } catch (error: any) {
      logger.error('Failed to retrieve org units', {
        organizationId,
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Sync organizational units from Google Workspace to database
   */
  async syncOrgUnits(organizationId: string): Promise<{
    success: boolean; message?: string; count?: number; org_units?: OrgUnitReply[]; error?: string;
  }> {
    try {
      // First get the org units from Google
      const fetchResult = await this.getOrgUnits(organizationId);

      if (!fetchResult.success || !fetchResult.data) {
        return { success: false, error: fetchResult.error };
      }

      const orgUnits = fetchResult.data.org_units;

      // Begin transaction
      await db.inTransaction(async () => {
        // Clear existing org units for this organization
        await db.query(
          'DELETE FROM gw_org_units WHERE organization_id = $1',
          [organizationId]
        );

        // Insert new org units
        for (const unit of orgUnits) {
          await db.query(`
            INSERT INTO gw_org_units
            (organization_id, google_id, name, path, parent_id, description, last_sync_at)
            VALUES ($1, $2, $3, $4, $5, $6, NOW())
          `, [
            organizationId,
            unit.id,
            unit.name,
            unit.path,
            unit.parent_path || null,
            unit.description || null
          ]);
        }

        // Get module ID for Google Workspace
        const moduleResult = await db.query(
          `SELECT id FROM modules WHERE slug = 'google-workspace' LIMIT 1`
        );

        if (moduleResult.rows.length > 0) {
          const moduleId = moduleResult.rows[0].id;

          // Update sync timestamp
          await db.query(`
            UPDATE organization_modules
            SET last_sync_at = NOW(),
                config = config || jsonb_build_object('org_units_count', $3::integer)
            WHERE organization_id = $1 AND module_id = $2
          `, [organizationId, moduleId, orgUnits.length]);
        }
      });

      return {
        success: true,
        message: `Successfully synced ${orgUnits.length} organizational units`,
        count: orgUnits.length,
        org_units: orgUnits
      };

    } catch (error: any) {
      logger.error('Failed to sync org units', {
        organizationId,
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Get setup status for Google Workspace integration
   */
  async getSetupStatus(organizationId: string): Promise<{
    isConfigured: boolean;
    config?: {
      domain?: string;
      adminEmail?: string;
    };
  }> {
    try {
      // Check if credentials exist
      const credResult = await db.query(
        `SELECT domain, admin_email FROM gw_credentials
         WHERE organization_id = $1`,
        [organizationId]
      );

      if (credResult.rows.length === 0) {
        return { isConfigured: false };
      }

      const row = credResult.rows[0];
      return {
        isConfigured: true,
        config: {
          domain: row.domain,
          adminEmail: row.admin_email
        }
      };
    } catch (error: any) {
      logger.error('Failed to get setup status', {
        organizationId,
        error: error.message
      });
      return { isConfigured: false };
    }
  }

  /**
   * Get Google Workspace groups
   */
  async getGroups(organizationId: string): Promise<{ success: boolean; data?: { groups: GoogleGroupReply[] }; error?: string }> {
    try {
      // Get organization and credentials
      const credResult = await db.query(
        'SELECT service_account_key, admin_email, domain FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (credResult.rows.length === 0) {
        return { success: false, error: 'No credentials found for this organization' };
      }

      const { service_account_key, admin_email } = credResult.rows[0];
      const credentials = decodeServiceAccountKey(service_account_key);

      // Create admin client
      const adminClient = this.createAdminClient(credentials, admin_email);

      // Every page of groups. A page that fails fails the whole read, so a
      // caller never takes a partial list for the full one.
      const listed: any[] = [];
      let pageToken: string | undefined;
      let pages = 0;
      do {
        const response = await adminClient.groups.list({
          customer: 'my_customer',
          maxResults: 200,
          pageToken,
        });
        listed.push(...(response.data.groups || []));
        pageToken = response.data.nextPageToken || undefined;
        if (++pages > 1000) throw new Error('Google returned more pages of groups than expected');
      } while (pageToken);

      const groups = listed.map(fromGoogleGroup).map((group) => ({
        id: group.id!,
        name: group.name,
        email: group.email,
        description: group.description || '',
        member_count: group.member_count || 0,
        is_admin_created: group.is_admin_created || false
      }));

      logger.info('Retrieved Google Workspace groups', {
        organizationId,
        groupCount: groups.length
      });

      return {
        success: true,
        data: {
          groups
        }
      };

    } catch (error: any) {
      logger.error('Failed to fetch groups', {
        organizationId,
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Add a member to a group
   */
  async addGroupMember(organizationId: string, groupId: string, email: string, role: string = 'MEMBER'): Promise<any> {
    try {
      const credResult = await db.query(
        'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (credResult.rows.length === 0) {
        return { success: false, error: 'No credentials found for this organization' };
      }

      const { service_account_key, admin_email } = credResult.rows[0];
      const credentials = decodeServiceAccountKey(service_account_key);

      const adminClient = this.createAdminClient(credentials, admin_email);

      await adminClient.members.insert({
        groupKey: groupId,
        requestBody: {
          email,
          role
        }
      });

      logger.info('Added member to group', {
        organizationId,
        groupId,
        email,
        role
      });

      return {
        success: true,
        message: `Successfully added ${email} to the group`
      };

    } catch (error: any) {
      logger.error('Failed to add group member', {
        organizationId,
        groupId,
        email,
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Remove a member from a group
   */
  async removeGroupMember(organizationId: string, groupId: string, memberEmail: string): Promise<any> {
    try {
      const credResult = await db.query(
        'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (credResult.rows.length === 0) {
        return { success: false, error: 'No credentials found for this organization' };
      }

      const { service_account_key, admin_email } = credResult.rows[0];
      const credentials = decodeServiceAccountKey(service_account_key);

      const adminClient = this.createAdminClient(credentials, admin_email);

      await adminClient.members.delete({
        groupKey: groupId,
        memberKey: memberEmail
      });

      logger.info('Removed member from group', {
        organizationId,
        groupId,
        memberEmail
      });

      return {
        success: true,
        message: `Successfully removed ${memberEmail} from the group`
      };

    } catch (error: any) {
      logger.error('Failed to remove group member', {
        organizationId,
        groupId,
        memberEmail,
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Create a new group
   */
  /**
   * Whether a group with this address exists. True or false from Google; null
   * when Google could not be asked. Used where "already exists" is ambiguous:
   * right after a rename the old address is still held by the account.
   */
  async groupExists(organizationId: string, email: string): Promise<boolean | null> {
    try {
      const credResult = await db.query(
        'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );
      if (credResult.rows.length === 0) return null;
      const { service_account_key, admin_email } = credResult.rows[0];
      const adminClient = this.createAdminClient(decodeServiceAccountKey(service_account_key), admin_email);
      const res = await adminClient.groups.get({ groupKey: email });
      return String(res.data?.email || '').toLowerCase() === email.toLowerCase();
    } catch (error: any) {
      const status = googleStatusOf(error);
      if (status === 404) return false;
      return null;
    }
  }

  /**
   * The group whose primary address is exactly `email`, with its description:
   * `{ exists: false }` when Google answers not found, null when Google could
   * not be asked or answered something else.
   */
  async readGroup(organizationId: string, email: string): Promise<{ exists: boolean; description?: string } | null> {
    try {
      const credResult = await db.query(
        'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );
      if (credResult.rows.length === 0) return null;
      const { service_account_key, admin_email } = credResult.rows[0];
      const adminClient = this.createAdminClient(decodeServiceAccountKey(service_account_key), admin_email);
      const res = await adminClient.groups.get({ groupKey: email });
      if (String(res.data?.email || '').toLowerCase() !== email.toLowerCase()) return { exists: false };
      return { exists: true, description: String(res.data?.description ?? '') };
    } catch (error: any) {
      if (googleStatusOf(error) === 404) return { exists: false };
      return null;
    }
  }

  /**
   * The group that has this address now, as its main one or an alias:
   * `{ group: null }` when Google answers not found.
   */
  async groupAt(organizationId: string, address: string): Promise<{ ok: true; group: { email: string; name: string | null } | null } | { ok: false; message: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!credentials || !adminEmail) return { ok: false, message: 'Google Workspace is not connected.' };
      const { data } = await this.createAdminClient(credentials, adminEmail).groups.get({ groupKey: address });
      return { ok: true, group: { email: String(data?.email || address), name: data?.name || null } };
    } catch (error: any) {
      if (googleStatusOf(error) === 404) return { ok: true, group: null };
      return { ok: false, message: error?.message || String(error) };
    }
  }

  async createGroup(organizationId: string, email: string, name: string, description: string): Promise<any> {
    try {
      const credResult = await db.query(
        'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (credResult.rows.length === 0) {
        return { success: false, error: 'No credentials found for this organization' };
      }

      const { service_account_key, admin_email } = credResult.rows[0];
      const credentials = decodeServiceAccountKey(service_account_key);

      const adminClient = this.createAdminClient(credentials, admin_email);

      const response = await adminClient.groups.insert({
        requestBody: {
          email,
          name,
          description
        }
      });

      logger.info('Created new group', {
        organizationId,
        groupId: response.data.id,
        email,
        name
      });

      return {
        success: true,
        message: `Successfully created group ${name}`,
        data: {
          group: {
            id: response.data.id,
            email: response.data.email,
            name: response.data.name,
            description: response.data.description
          }
        }
      };

    } catch (error: any) {
      logger.error('Failed to create group', {
        organizationId,
        email,
        name,
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Update group settings
   */
  async updateGroup(organizationId: string, groupId: string, updates: { name?: string; description?: string; email?: string }): Promise<any> {
    try {
      const credResult = await db.query(
        'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (credResult.rows.length === 0) {
        return { success: false, error: 'No credentials found for this organization' };
      }

      const { service_account_key, admin_email } = credResult.rows[0];
      const credentials = decodeServiceAccountKey(service_account_key);

      const adminClient = this.createAdminClient(credentials, admin_email);

      const response = await adminClient.groups.patch({
        groupKey: groupId,
        requestBody: updates
      });

      logger.info('Updated group', {
        organizationId,
        groupId,
        updates
      });

      return {
        success: true,
        message: 'Successfully updated group',
        data: {
          group: {
            id: response.data.id,
            email: response.data.email,
            name: response.data.name,
            description: response.data.description
          }
        }
      };

    } catch (error: any) {
      logger.error('Failed to update group', {
        organizationId,
        groupId,
        updates,
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Get members of a specific group
   */
  async getGroupMembers(organizationId: string, groupId: string): Promise<any> {
    try {
      // Get credentials
      const credResult = await db.query(
        'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (credResult.rows.length === 0) {
        return { success: false, error: 'No credentials found for this organization' };
      }

      const { service_account_key, admin_email } = credResult.rows[0];
      const credentials = decodeServiceAccountKey(service_account_key);

      // Create admin client
      const adminClient = this.createAdminClient(credentials, admin_email);

      // Every page of members; a page that fails fails the whole read.
      const listed: any[] = [];
      let pageToken: string | undefined;
      let pages = 0;
      do {
        const response = await adminClient.members.list({
          groupKey: groupId,
          maxResults: 200,
          pageToken,
        });
        listed.push(...(response.data.members || []));
        pageToken = response.data.nextPageToken || undefined;
        if (++pages > 1000) throw new Error('Google returned more pages of members than expected');
      } while (pageToken);

      const members = listed.map((member: any) => ({
        id: member.id,
        email: member.email,
        role: member.role,
        type: member.type,
        status: member.status
      }));

      logger.info('Retrieved group members', {
        organizationId,
        groupId,
        memberCount: members.length
      });

      return {
        success: true,
        data: {
          members
        }
      };

    } catch (error: any) {
      logger.error('Failed to fetch group members', {
        organizationId,
        groupId,
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Add a group just created in Google to the local group list, from Google's
   * own answer to the create call.
   *
   * Google's groups list can take minutes to include a new group (seen on a
   * real tenant: about 3 minutes), so a sync straight after the create left
   * the group missing. The create answer is consistent, so the group is
   * written from it, keyed on Google's id the same way syncGroups writes it.
   * Returns the Helios id of the group.
   */
  async recordCreatedGroup(
    organizationId: string,
    group: { id?: string | null; email?: string | null; name?: string | null; description?: string | null },
  ): Promise<string | null> {
    if (!group?.id) return null;
    return upsertExternalGroup({
      organizationId,
      source: 'google_workspace',
      externalId: group.id,
      name: group.name || group.email || group.id,
      email: group.email || null,
      description: group.description || '',
      groupType: 'google_group',
      metadata: { member_count: 0, is_admin_created: true } satisfies GoogleGroupMetadata,
    });
  }

  /**
   * Who the listed members are in Helios: by account id, else by address. A
   * list can go on showing an address for a while after it changed.
   */
  private async membersInHelios(organizationId: string, listed: Array<{ id?: string; email?: string; role?: string }>) {
    const byId = await peopleByGoogleId(organizationId, listed.map((m) => m.id || ''));
    const byEmail = await peopleByEmail(organizationId, listed.map((m) => m.email || ''));
    return (members: typeof listed) => members.flatMap((m) => {
      const personId = byId.get(m.id || '') ?? byEmail.get((m.email || '').toLowerCase());
      return personId ? [{ personId, role: googleMemberRole(m.role) }] : [];
    });
  }

  /**
   * Copy one Google group's members into Helios as synced members. Members
   * added in Helios by hand or by a rule are not touched.
   */
  async pullGroupMembers(organizationId: string, groupId: string, externalId: string): Promise<{
    success: boolean; added: number; removed: number; unchanged: number; notInHelios: number; error?: string;
  }> {
    const membersResult = await this.getGroupMembers(organizationId, externalId);
    if (!membersResult?.success || !membersResult.data?.members) {
      return { success: false, added: 0, removed: 0, unchanged: 0, notInHelios: 0,
               error: membersResult?.error || 'Google did not return the group\'s members' };
    }
    const googleMembers: Array<{ id?: string; email?: string; role?: string }> = membersResult.data.members;
    const members = (await this.membersInHelios(organizationId, googleMembers))(googleMembers);
    const counts = await syncGroupMembers({ groupId, members });
    return { success: true, ...counts, notInHelios: googleMembers.length - members.length };
  }

  /**
   * Sync groups from Google Workspace into Helios's groups.
   *
   * Everything is read from Google first (every page; a failed read stops the
   * sync before anything is written), so no audit row is held open across a
   * call to Google; each group is then written in its own transaction. Groups keep their Helios id (keyed on Google's
   * id); a group's synced members become exactly Google's, and members added
   * in Helios by hand or by a rule stay.
   */
  async syncGroups(organizationId: string): Promise<{
    success: boolean; message?: string; count?: number;
    /** Groups missing from Google that were left in place because too many would go at once. */
    removals_held?: number;
    groups?: GoogleGroupReply[]; error?: string;
  }> {
    try {
      const fetchResult = await this.getGroups(organizationId);
      if (!fetchResult.success || !fetchResult.data) {
        return { success: false, error: fetchResult.error };
      }
      const groups = fetchResult.data.groups;

      // Members of every group, read before anything is written. A group whose
      // members could not be read keeps its members as they are.
      const membersByGroup = new Map<string, Array<{ id?: string; email?: string; role?: string }>>();
      for (const group of groups) {
        try {
          const membersResult = await this.getGroupMembers(organizationId, group.id);
          if (membersResult.success && membersResult.data?.members) {
            membersByGroup.set(group.id, membersResult.data.members);
          } else {
            logger.warn('Failed to read members for group', { organizationId, groupId: group.id, groupName: group.name });
          }
        } catch (memberError: any) {
          logger.warn('Failed to read members for group', {
            organizationId, groupId: group.id, groupName: group.name, error: memberError.message,
          });
        }
      }
      const inHelios = await this.membersInHelios(organizationId, [...membersByGroup.values()].flat());

      // gw_groups is the raw copy of Google's list.
      await db.inTransaction(async () => {
        await db.query('DELETE FROM gw_groups WHERE organization_id = $1', [organizationId]);
        for (const group of groups) {
          await db.query(`
            INSERT INTO gw_groups
            (organization_id, google_id, name, email, description, member_count, last_sync_at)
            VALUES ($1, $2, $3, $4, $5, $6, NOW())
          `, [organizationId, group.id, group.name, group.email, group.description, group.member_count || 0]);
        }
      });

      // One transaction per group, so the audit chain is not held for the
      // whole sync.
      const syncedExternalIds: string[] = [];
      for (const group of groups) {
        await db.inTransaction(async () => {
          const helioId = await upsertExternalGroup({
            organizationId,
            source: 'google_workspace',
            externalId: group.id,
            name: group.name,
            email: group.email,
            description: group.description || '',
            groupType: 'google_group',
            metadata: {
              member_count: group.member_count || 0,
              is_admin_created: group.is_admin_created || false,
            } satisfies GoogleGroupMetadata,
          });
          const googleMembers = membersByGroup.get(group.id);
          if (googleMembers) {
            await syncGroupMembers({ groupId: helioId, members: inHelios(googleMembers) });
          }
        });
        syncedExternalIds.push(group.id);
      }

      // Remove only the groups that no longer exist in Google. The list above
      // is complete (every page read, or the sync stopped before this). A
      // group added in the last 10 minutes is kept even when the list leaves
      // it out: Google's groups list can take minutes to include a group just
      // created. When more than half of Helios's Google groups would go at
      // once, nothing is removed and the sync says so.
      const gone = await db.query(
        `SELECT id FROM groups
          WHERE organization_id = $1 AND external_source = 'google_workspace'
            AND NOT (external_id = ANY($2::text[]))
            AND created_at < NOW() - INTERVAL '10 minutes'`,
        [organizationId, syncedExternalIds]
      );
      const held = await db.query(
        `SELECT count(*)::int AS n FROM groups WHERE organization_id = $1 AND external_source = 'google_workspace'`,
        [organizationId]
      );
      const removalsHeld = gone.rows.length > 3 && gone.rows.length * 2 > (held.rows[0]?.n ?? 0);
      if (removalsHeld) {
        logger.warn('Group sync left groups missing from Google in place: too many at once', {
          organizationId, missing: gone.rows.length, held: held.rows[0]?.n,
        });
      } else {
        for (const row of gone.rows) {
          await deleteGroup({
            groupId: row.id,
            actorId: null,
            context: { actorType: 'system', category: 'sync', reason: 'deleted in Google Workspace' },
          });
        }
      }

      const moduleResult = await db.query(
        `SELECT id FROM modules WHERE slug = 'google-workspace' LIMIT 1`
      );
      if (moduleResult.rows.length > 0) {
        await db.query(`
          UPDATE organization_modules
          SET last_sync_at = NOW(),
              config = config || jsonb_build_object('groups_count', $3::integer)
          WHERE organization_id = $1 AND module_id = $2
        `, [organizationId, moduleResult.rows[0].id, groups.length]);
      }

      return {
        success: true,
        message: `Successfully synced ${groups.length} groups`
          + (removalsHeld ? `; ${gone.rows.length} group(s) missing from Google were left in place` : ''),
        count: groups.length,
        removals_held: removalsHeld ? gone.rows.length : 0,
        groups
      };

    } catch (error: any) {
      logger.error('Failed to sync groups', {
        organizationId,
        error: error.message
      });

      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * The account with this id, as Google has it now. With `action`, it is also
   * refused (`protected_admin`) when it is the admin Helios connects with.
   */
  async readAccount(
    organizationId: string, id: GoogleAccountId, action?: string,
  ): Promise<GoogleAccountRead | GoogleAccountNotActedOn> {
    return this.readLiveAccount(organizationId, (directory) => readGoogleAccount(directory, id), action);
  }

  /** The account that has this address now, as `readAccount` answers. */
  async readAccountAt(
    organizationId: string, address: string, action?: string,
  ): Promise<GoogleAccountRead | GoogleAccountNotActedOn> {
    return this.readLiveAccount(organizationId, (directory) => readGoogleAccountAt(directory, address), action);
  }

  private async readLiveAccount(
    organizationId: string, read: (directory: GoogleAccountReader) => Promise<GoogleAccountRead>, action?: string,
  ): Promise<GoogleAccountRead | GoogleAccountNotActedOn> {
    const credentials = await this.getCredentials(organizationId);
    const adminEmail = credentials && (await this.getAdminEmail(organizationId));
    if (!credentials || !adminEmail) {
      return { ok: false, code: 'not_configured', message: 'Google Workspace is not connected.' };
    }
    const directory = this.createAdminClient(credentials, adminEmail);
    const answer = await read(directory);
    if (!answer.ok || !action) return answer;
    try {
      await assertNotProtectedAdmin(directory, answer.account.id, adminEmail, action);
    } catch (error: any) {
      return { ok: false, code: error?.unverified ? 'lookup_failed' : 'protected_admin', message: error.message };
    }
    return answer;
  }

  /**
   * Suspend a user in Google Workspace. `protected_admin`: Helios did not ask
   * Google, because this is, or may be, the admin it connects with.
   */
  async suspendUser(organizationId: string, googleWorkspaceId: string): Promise<{ success: boolean; error?: string; protected_admin?: true }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.user'],
        subject: adminEmail
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      // Self-lockout guard: never suspend the admin Helios impersonates.
      await assertNotProtectedAdmin(admin, googleWorkspaceId, adminEmail, 'suspend');

      // Suspend the user
      await admin.users.update({
        userKey: googleWorkspaceId,
        requestBody: {
          suspended: true
        }
      });

      logger.info('User suspended in Google Workspace', { googleWorkspaceId });

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to suspend user in Google Workspace', {
        googleWorkspaceId,
        error: error.message
      });
      return { success: false, error: error.message, ...(error.code === 'PROTECTED_ADMIN' ? { protected_admin: true as const } : {}) };
    }
  }

  /**
   * Restore (un-suspend) a user in Google Workspace. Mirror of suspendUser.
   */
  async restoreUser(organizationId: string, googleWorkspaceId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }
      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.user'],
        subject: adminEmail
      });
      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });
      await admin.users.update({
        userKey: googleWorkspaceId,
        requestBody: { suspended: false }
      });
      logger.info('User restored in Google Workspace', { googleWorkspaceId });
      return { success: true };
    } catch (error: any) {
      logger.error('Failed to restore user in Google Workspace', { googleWorkspaceId, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Delete a group in Google Workspace (groups.delete). Mirrors updateGroup.
   */
  async deleteGroup(organizationId: string, groupKey: string): Promise<{ success: boolean; error?: string }> {
    try {
      const credResult = await db.query(
        'SELECT service_account_key, admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );
      if (credResult.rows.length === 0) {
        return { success: false, error: 'No credentials found for this organization' };
      }
      const { service_account_key, admin_email } = credResult.rows[0];
      const credentials = decodeServiceAccountKey(service_account_key);
      const adminClient = this.createAdminClient(credentials, admin_email);
      await adminClient.groups.delete({ groupKey });
      logger.info('Deleted group in Google Workspace', { organizationId, groupKey });
      return { success: true };
    } catch (error: any) {
      logger.error('Failed to delete group in Google Workspace', { organizationId, groupKey, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Restore a deleted Google Workspace user (users.undelete). Google keeps a
   * deleted user for 20 days; after that the call fails and the caller must
   * say so instead of pretending.
   *
   * `pastWindow` means Google has no deleted account under this id. That is
   * the answer past the 20 days, and also for an account that was never
   * deleted: the caller tells the two apart with findLiveAccount.
   */
  async undeleteUser(
    organizationId: string,
    googleWorkspaceId: string,
    orgUnitPath: string
  ): Promise<{ success: boolean; error?: string; pastWindow?: boolean }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) return { success: false, error: 'Google Workspace not configured' };
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) return { success: false, error: 'Admin email not configured' };
      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.user'],
        subject: adminEmail
      });
      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });
      await admin.users.undelete({
        userKey: googleWorkspaceId,
        requestBody: { orgUnitPath: orgUnitPath || '/' }
      });
      logger.info('User restored in Google Workspace', { googleWorkspaceId, orgUnitPath });
      return { success: true };
    } catch (error: any) {
      const code = error?.code ?? error?.response?.status;
      const msg = String(error?.message || '');
      logger.error('Failed to restore user in Google Workspace', { googleWorkspaceId, error: msg });
      return { success: false, error: msg, pastWindow: code === 404 || /not found|deleted user/i.test(msg) };
    }
  }

  /**
   * The user record exactly as Google returns it (projection=full), for the
   * pre-change snapshot. Nothing trimmed: emails, locations, externalIds,
   * addresses, customSchemas and recovery fields all matter to a re-create.
   */
  /**
   * Does Google still have this account? 'gone' only on Google's own 404; any
   * other failure is 'unknown', so a caller never treats an outage as a deletion.
   */
  async googleAccountExists(organizationId: string, googleId: string): Promise<GoogleAccountAnswer> {
    try {
      const credentials = await this.getCredentials(organizationId);
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!credentials || !adminEmail) return 'unknown';
      const admin = this.createAdminClient(credentials, adminEmail);
      const res = await admin.users.get({ userKey: googleId, fields: 'id' });
      return res?.data?.id ? 'present' : 'unknown';
    } catch (error: any) {
      return answerFromError(error);
    }
  }

  /**
   * The live (not deleted) Google account for a Helios person. Looked up by
   * the Google id Helios holds, then by the person's address, because an
   * account re-created under the same address has a new id. An address that is
   * only an alias on someone else's account is not this person.
   *
   * 'gone' only when Google itself answers "not found" for every lookup; any
   * other failure is 'unknown', so a caller never treats an outage as an
   * absence.
   */
  async findLiveAccount(organizationId: string, googleId: string | null, email: string): Promise<LiveAccountAnswer> {
    try {
      const credentials = await this.getCredentials(organizationId);
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!credentials || !adminEmail) return { answer: 'unknown' };
      const admin = this.createAdminClient(credentials, adminEmail);
      for (const userKey of [googleId, email]) {
        if (!userKey) continue;
        try {
          const res = await admin.users.get({ userKey, fields: 'id,primaryEmail,suspended' });
          const found = res?.data;
          if (!found?.id) return { answer: 'unknown' };
          const byAddress = userKey !== googleId;
          if (byAddress && String(found.primaryEmail || '').toLowerCase() !== email.toLowerCase()) continue;
          return { answer: 'present', googleId: found.id, suspended: !!found.suspended };
        } catch (error: any) {
          if (answerFromError(error) !== 'gone') return { answer: 'unknown' };
        }
      }
      return { answer: 'gone' };
    } catch {
      return { answer: 'unknown' };
    }
  }

  async getUserRaw(organizationId: string, userKey: string): Promise<{ success: boolean; user?: Record<string, any>; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!credentials || !adminEmail) return { success: false, error: 'Google Workspace not configured' };
      const admin = this.createAdminClient(credentials, adminEmail);
      const res = await admin.users.get({ userKey, projection: 'full' });
      return { success: true, user: res.data as Record<string, any> };
    } catch (error: any) {
      return { success: false, error: error?.message || String(error) };
    }
  }

  /** Orgs whose Helios custom schema is known to exist, so it is checked once per process. */
  private heliosSchemaReady = new Set<string>();

  /**
   * Make sure the Google custom schema that carries Helios attributes exists.
   *
   * Uses its own token with only the userschema scope, minted for this call. Google
   * delegation is all-or-nothing per token, so adding userschema to the shared admin
   * client would break every workspace whose delegation predates it (that happened in
   * August 2026). A workspace without the scope gets a plain "not permitted" here and
   * everything else keeps working.
   */
  async ensureHeliosSchema(organizationId: string): Promise<{ ok: boolean; notPermitted?: boolean; error?: string }> {
    if (this.heliosSchemaReady.has(organizationId)) return { ok: true };
    const credentials = await this.getCredentials(organizationId);
    const adminEmail = await this.getAdminEmail(organizationId);
    if (!credentials || !adminEmail) return { ok: false, notPermitted: false, error: 'Google Workspace not configured' };
    const auth = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      // Optional scope, minted per call from the canonical module (not the
      // default admin client, whose contract scopes do not include it).
      scopes: googleScopesForPath('POST', 'admin/directory/v1/customer/my_customer/schemas').scopes,
      subject: adminEmail,
    });
    const admin = google.admin({ version: 'directory_v1', auth });
    const field = {
      fieldName: ACCOUNT_PURPOSE_FIELD,
      fieldType: 'STRING',
      displayName: 'Account purpose',
      multiValued: false,
      readAccessType: 'ADMINS_AND_SELF',
    };
    try {
      let existing: any = null;
      try {
        existing = (await admin.schemas.get({ customerId: 'my_customer', schemaKey: HELIOS_SCHEMA_NAME })).data;
      } catch (e: any) {
        if (e?.code !== 404 && e?.response?.status !== 404) throw e;
      }
      if (!existing) {
        await admin.schemas.insert({
          customerId: 'my_customer',
          requestBody: { schemaName: HELIOS_SCHEMA_NAME, displayName: 'Helios', fields: [field] } as any,
        });
        logger.info('Created the Helios custom schema in Google', { organizationId });
      } else if (!(existing.fields || []).some((f: any) => f.fieldName === ACCOUNT_PURPOSE_FIELD)) {
        await admin.schemas.patch({
          customerId: 'my_customer',
          schemaKey: HELIOS_SCHEMA_NAME,
          requestBody: { fields: [...(existing.fields || []), field] } as any,
        });
        logger.info('Added AccountPurpose to the Helios custom schema in Google', { organizationId });
      }
      this.heliosSchemaReady.add(organizationId);
      return { ok: true };
    } catch (e: any) {
      const message = e?.message || String(e);
      const status = e?.code ?? e?.response?.status;
      // A scope missing from the delegation fails the token exchange (unauthorized_client).
      const notPermitted = /unauthorized_client|not authorized|insufficient/i.test(message) || status === 401 || status === 403;
      logger.warn('Could not prepare the Helios custom schema in Google', { organizationId, notPermitted, error: message });
      return { ok: false, notPermitted, error: message };
    }
  }

  /**
   * Record an account's purpose on its Google user record (Helios.AccountPurpose).
   * The user write needs only the user scope; the schema must exist first. Other
   * attributes in the Helios schema are kept (read, then merged).
   */
  async setAccountPurpose(organizationId: string, userKey: string, purpose: AccountPurpose): Promise<{ success: boolean; error?: string }> {
    const schema = await this.ensureHeliosSchema(organizationId);
    if (!schema.ok) {
      return {
        success: false,
        error: schema.notPermitted
          ? 'the Google connection is not allowed to create custom attributes, so the purpose was not recorded in Google. Add the admin.directory.userschema scope to the domain-wide delegation to allow it'
          : `Google did not accept the Helios custom attribute (${schema.error})`,
      };
    }
    try {
      const credentials = await this.getCredentials(organizationId);
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!credentials || !adminEmail) return { success: false, error: 'Google Workspace not configured' };
      const admin = this.createAdminClient(credentials, adminEmail);
      const current = await admin.users.get({ userKey, projection: 'custom', customFieldMask: HELIOS_SCHEMA_NAME });
      const helios = { ...((current.data.customSchemas as any)?.[HELIOS_SCHEMA_NAME] || {}), [ACCOUNT_PURPOSE_FIELD]: purpose };
      await admin.users.patch({ userKey, requestBody: { customSchemas: { [HELIOS_SCHEMA_NAME]: helios } } });
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e?.message || String(e) };
    }
  }

  /** Fields Google sets itself; sending them back on users.insert is rejected or meaningless. */
  static readonly USER_RECORD_READ_ONLY_FIELDS = [
    'kind', 'id', 'etag', 'customerId', 'creationTime', 'lastLoginTime', 'deletionTime',
    'agreedToTerms', 'isAdmin', 'isDelegatedAdmin', 'isMailboxSetup', 'isEnrolledIn2Sv', 'isEnforcedIn2Sv',
    'thumbnailPhotoUrl', 'thumbnailPhotoEtag', 'aliases', 'nonEditableAliases', 'suspensionReason',
    'isGuestUser', 'archived', 'suspended', 'hashFunction', 'password',
  ];

  /**
   * Re-create a user from a snapshot of their Google record (users.insert with
   * everything Google accepts back: name, OU, organizations, phones, relations,
   * emails, locations, externalIds, addresses, customSchemas, recovery fields).
   * The account comes back active with a one-time password. Aliases are not
   * re-created here (Google needs the primary to exist first).
   */
  async createUserFromRecord(
    organizationId: string,
    record: Record<string, any>,
    options: { password: string; changePasswordAtNextLogin?: boolean; primaryEmail?: string }
  ): Promise<{ success: boolean; userId?: string; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!credentials || !adminEmail) return { success: false, error: 'Google Workspace not configured' };
      const admin = this.createAdminClient(credentials, adminEmail);
      const requestBody: Record<string, any> = {};
      for (const [k, v] of Object.entries(record || {})) {
        if (GoogleWorkspaceService.USER_RECORD_READ_ONLY_FIELDS.includes(k)) continue;
        if (v === null || v === undefined) continue;
        requestBody[k] = v;
      }
      if (options.primaryEmail) requestBody.primaryEmail = options.primaryEmail;
      if (!requestBody.primaryEmail || !requestBody.name) {
        return { success: false, error: 'Snapshot has no primaryEmail or name' };
      }
      // Alternate emails that equal the primary, or the one the record had, confuse users.insert.
      if (Array.isArray(requestBody.emails)) {
        requestBody.emails = requestBody.emails.filter((e: any) => e?.address && ![requestBody.primaryEmail, record.primaryEmail].includes(e.address));
        if (requestBody.emails.length === 0) delete requestBody.emails;
      }
      requestBody.password = options.password;
      requestBody.changePasswordAtNextLogin = options.changePasswordAtNextLogin !== false;
      const res = await admin.users.insert({ requestBody });
      markGoogleAccountCreated(requestBody.primaryEmail);
      return { success: true, userId: res.data.id || undefined };
    } catch (error: any) {
      const msg = error?.response?.data?.error?.message || error?.message || String(error);
      logger.error('Failed to re-create user from record', { primaryEmail: record?.primaryEmail, error: msg });
      return { success: false, error: msg };
    }
  }

  /** Rename the primary address. Google keeps the old one as an alias. */
  async renameUserPrimaryEmail(organizationId: string, userKey: string, newPrimaryEmail: string): Promise<{ success: boolean; error?: string; status?: number }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!credentials || !adminEmail) return { success: false, error: 'Google Workspace not configured' };
      const admin = this.createAdminClient(credentials, adminEmail);
      await admin.users.update({ userKey, requestBody: { primaryEmail: newPrimaryEmail } });
      logger.info('User primary email renamed', { organizationId, userKey, newPrimaryEmail });
      return { success: true };
    } catch (error: any) {
      const msg = error?.response?.data?.error?.message || error?.message || String(error);
      return { success: false, error: msg, status: googleStatusOf(error) };
    }
  }

  /** Remove an alias from a user (e.g. the old address Google keeps after a rename). */
  async deleteUserAlias(organizationId: string, userKey: string, alias: string): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!credentials || !adminEmail) return { success: false, error: 'Google Workspace not configured' };
      const admin = this.createAdminClient(credentials, adminEmail);
      await admin.users.aliases.delete({ userKey, alias });
      logger.info('User alias removed', { organizationId, userKey, alias });
      return { success: true };
    } catch (error: any) {
      const msg = error?.response?.data?.error?.message || error?.message || String(error);
      return { success: false, error: msg };
    }
  }

  /** Read one user by Google id (suspended / OU); used after an undelete. */
  async getUserByGoogleId(organizationId: string, googleWorkspaceId: string): Promise<{ suspended: boolean; orgUnitPath: string } | null> {
    const credentials = await this.getCredentials(organizationId);
    const adminEmail = await this.getAdminEmail(organizationId);
    if (!credentials || !adminEmail) return null;
    const jwtClient = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: ['https://www.googleapis.com/auth/admin.directory.user'],
      subject: adminEmail
    });
    const admin = google.admin({ version: 'directory_v1', auth: jwtClient });
    const res = await admin.users.get({ userKey: googleWorkspaceId });
    return { suspended: !!res.data.suspended, orgUnitPath: res.data.orgUnitPath || '/' };
  }

  /**
   * Permanently delete a user from Google Workspace
   *
   * WARNING: This permanently deletes the user and frees the license.
   * All user data (Gmail, Drive, Calendar) is scheduled for deletion.
   */
  async deleteUser(organizationId: string, googleWorkspaceId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.user'],
        subject: adminEmail
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      // Self-lockout guard: never delete the admin Helios impersonates.
      await assertNotProtectedAdmin(admin, googleWorkspaceId, adminEmail, 'delete');

      // Permanently delete the user
      await admin.users.delete({
        userKey: googleWorkspaceId
      });

      logger.info('User permanently deleted from Google Workspace', { googleWorkspaceId });
      return { success: true };
    } catch (error: any) {
      logger.error('Failed to delete user from Google Workspace', {
        googleWorkspaceId,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Get groups that a user belongs to
   */
  async getUserGroups(organizationId: string, googleWorkspaceId: string): Promise<any> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        throw new Error('Google Workspace not configured');
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        throw new Error('Admin email not configured');
      }

      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.group'],
        subject: adminEmail
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      // Every group the user is in, all pages. A page that fails fails the
      // read, with no list: a caller must not take part of it, or an empty
      // one, for the whole.
      const groups = await readAllPages(async (pageToken) => {
        const response = await admin.groups.list({ userKey: googleWorkspaceId, maxResults: 200, pageToken });
        return { items: response.data.groups, next: response.data.nextPageToken };
      }, 'groups');

      return {
        success: true,
        data: groups
      };
    } catch (error: any) {
      logger.error('Failed to get user groups', {
        googleWorkspaceId,
        error: error.message
      });
      return {
        success: false,
        error: error.message
      };
    }
  }

  /**
   * Update user in Google Workspace
   * Pushes local changes to Google
   */
  /**
   * D-084 (2): put the password a person chose on the setup link on their
   * Google account too, with no forced change (the admin never saw it). Google
   * applies its own password rules and may refuse; the caller then changes
   * nothing in Helios either.
   */
  async setUserPassword(
    organizationId: string,
    googleWorkspaceId: string,
    password: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) return { success: false, error: 'Google Workspace not configured' };
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) return { success: false, error: 'Admin email not configured' };
      const { scopes } = googleScopesForPath('PUT', `admin/directory/v1/users/${googleWorkspaceId}`);
      const admin = this.createAdminClient(credentials, adminEmail, scopes);
      await admin.users.update({
        userKey: googleWorkspaceId,
        requestBody: { password, changePasswordAtNextLogin: false },
      });
      return { success: true };
    } catch (error: any) {
      const message = error?.response?.data?.error?.message || error?.message || 'Google refused the password';
      logger.warn('Google password not set from the setup link', { googleWorkspaceId, error: message });
      return { success: false, error: String(message).slice(0, 300) };
    }
  }

  async updateUser(
    organizationId: string,
    googleWorkspaceId: string,
    updates: {
      firstName?: string;
      lastName?: string;
      job_title_name?: string;
      department?: string;
      reports_to_id?: string;
      managerEmail?: string;
      organizationalUnit?: string;
      phones?: { type: string; value: string }[];
      /** Free-text location; mapped to Google's locations[] (type desk, area). Empty string clears. */
      location?: string | null;
      /** Helios custom ids -> externalIds[] (customType). Replaces the whole list. */
      externalIds?: { customType: string; value: string }[];
    }
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.user'],
        subject: adminEmail
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      // Build the update request body
      const requestBody: any = {};

      // users.update REPLACES each list or object it is given. Sending a partial one
      // wipes what was left out: a department-only change erased the job title, a
      // first-name-only change sent an empty family name, and a mobile-only change
      // erased the work phone. Read Google's current record once and merge into it,
      // so a change to one field leaves the others as Google has them.
      const touchesMerged =
        updates.firstName !== undefined || updates.lastName !== undefined ||
        updates.job_title_name !== undefined || updates.department !== undefined ||
        (updates.phones !== undefined && updates.phones.length > 0);
      const current: any = touchesMerged
        ? (await admin.users.get({ userKey: googleWorkspaceId, projection: 'full' })).data
        : {};

      if (updates.firstName !== undefined || updates.lastName !== undefined) {
        requestBody.name = {
          givenName: updates.firstName ?? current.name?.givenName,
          familyName: updates.lastName ?? current.name?.familyName,
        };
      }

      if (updates.job_title_name !== undefined || updates.department !== undefined) {
        requestBody.organizations = toGoogleOrganizations(
          { job_title_name: updates.job_title_name, department: updates.department },
          current.organizations,
        );
      }

      // Location: Google keeps a structured locations[] list; we carry the
      // free-text value as the area of a single 'desk' entry (2026-09-08).
      if (updates.location !== undefined) {
        requestBody.locations = updates.location
          ? [{ type: 'desk', area: updates.location }]
          : [];
      }
      if (updates.externalIds !== undefined) {
        requestBody.externalIds = updates.externalIds
          .filter(x => x.value)
          .map(x => ({ type: 'custom', customType: x.customType, value: x.value }));
      }

      // Update manager relationship
      if (updates.managerEmail !== undefined) {
        requestBody.relations = toGoogleManager(updates.managerEmail);
      }

      // Update organizational unit
      if (updates.organizationalUnit) {
        requestBody.orgUnitPath = updates.organizationalUnit;
      }

      // Update phone numbers: replace only the types that were sent, keep the rest.
      if (updates.phones && updates.phones.length > 0) {
        const sentTypes = new Set(updates.phones.map(p => (p.type === 'mobile' ? 'mobile' : 'work')));
        const kept = (Array.isArray(current.phones) ? current.phones : []).filter((p: any) => !sentTypes.has(p.type));
        requestBody.phones = [
          ...kept,
          // An empty value removes that phone type rather than writing an empty number.
          ...updates.phones.filter(phone => phone.value).map(phone => ({
            value: phone.value,
            type: phone.type === 'mobile' ? 'mobile' : 'work',
            primary: phone.type === 'work',
          })),
        ];
      }

      // Update the user in Google Workspace
      await admin.users.update({
        userKey: googleWorkspaceId,
        requestBody
      });

      logger.info('User updated in Google Workspace', { googleWorkspaceId, updates });
      return { success: true };
    } catch (error: any) {
      logger.error('Failed to update user in Google Workspace', {
        googleWorkspaceId,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Add user to group in Google Workspace
   */
  /**
   * Add a person to a Google group. With a role, the person is added with it,
   * or, already in the group, given it, so the role Helios records is the one
   * Google holds. Without one they are added as MEMBER and an existing
   * member's role is left as it is.
   */
  async addUserToGroup(
    organizationId: string,
    userEmail: string,
    groupId: string,
    role?: 'OWNER' | 'MANAGER' | 'MEMBER'
  ): Promise<{ success: boolean; error?: string }> {
    let admin: any = null;
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      admin = this.createAdminClient(credentials, adminEmail, ['https://www.googleapis.com/auth/admin.directory.group.member']);

      await admin.members.insert({
        groupKey: groupId,
        requestBody: {
          email: userEmail,
          role: role ?? 'MEMBER'
        }
      });

      logger.info('User added to group in Google Workspace', { userEmail, groupId, role });
      return { success: true };
    } catch (error: any) {
      // Already a member: set the role asked for.
      if (error.message?.includes('Member already exists')) {
        if (!role || !admin) return { success: true };
        try {
          await admin.members.patch({ groupKey: groupId, memberKey: userEmail, requestBody: { role } });
          return { success: true };
        } catch (patchError: any) {
          logger.error('Failed to set the member role in Google Workspace', { userEmail, groupId, error: patchError.message });
          return { success: false, error: patchError.message };
        }
      }
      logger.error('Failed to add user to group in Google Workspace', {
        userEmail,
        groupId,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Remove user from group in Google Workspace
   */
  async removeUserFromGroup(
    organizationId: string,
    userEmail: string,
    groupId: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const admin = this.createAdminClient(credentials, adminEmail, ['https://www.googleapis.com/auth/admin.directory.group.member']);

      // Remove member from group
      await admin.members.delete({
        groupKey: groupId,
        memberKey: userEmail
      });

      logger.info('User removed from group in Google Workspace', { userEmail, groupId });
      return { success: true };
    } catch (error: any) {
      logger.error('Failed to remove user from group in Google Workspace', {
        userEmail,
        groupId,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Get admin email from credentials
   */
  private async getAdminEmail(organizationId: string): Promise<string | null> {
    try {
      const result = await db.query(
        'SELECT admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );
      return result.rows[0]?.admin_email || null;
    } catch (error) {
      return null;
    }
  }

  /**
   * Get members of a Google Workspace group (emails only for sync)
   */
  async getGroupMemberEmails(
    organizationId: string,
    groupId: string
  ): Promise<{ success: boolean; members?: string[]; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.group.member'],
        subject: adminEmail
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      // Get all members from Google Workspace group
      const members: string[] = [];
      let pageToken: string | undefined;

      do {
        const response = await admin.members.list({
          groupKey: groupId,
          maxResults: 200,
          pageToken
        });

        if (response.data.members) {
          for (const member of response.data.members) {
            if (member.email) {
              members.push(member.email.toLowerCase());
            }
          }
        }

        pageToken = response.data.nextPageToken || undefined;
      } while (pageToken);

      return { success: true, members };
    } catch (error: any) {
      logger.error('Failed to get group members from Google Workspace', {
        groupId,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  // ==========================================
  // USER LIFECYCLE METHODS
  // ==========================================

  /**
   * Create a new user in Google Workspace
   * Used during onboarding to provision new accounts
   */
  async createUser(
    organizationId: string,
    userData: {
      email: string;
      firstName: string;
      lastName: string;
      password: string;
      orgUnitPath?: string;
      job_title_name?: string;
      department?: string;
      managerEmail?: string;
      phones?: { type: string; value: string }[];
      changePasswordAtNextLogin?: boolean;
      /** Free-text location -> locations[{type:'desk', area}] */
      location?: string;
      /** Alternate addresses -> emails[] (type 'work'); the primary is implied */
      secondaryEmails?: string[];
      /** Helios custom ids (GitHub, Slack, JumpCloud, Associate) -> externalIds[] with customType */
      externalIds?: { customType: string; value: string }[];
    }
  ): Promise<{ success: boolean; userId?: string; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.user'],
        subject: adminEmail
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      // Build request body
      const requestBody: any = {
        primaryEmail: userData.email,
        name: {
          givenName: userData.firstName,
          familyName: userData.lastName
        },
        password: userData.password,
        changePasswordAtNextLogin: userData.changePasswordAtNextLogin !== false // Default to true
      };

      // Set org unit path
      if (userData.orgUnitPath) {
        requestBody.orgUnitPath = userData.orgUnitPath;
      }

      // Set organization info
      if (userData.job_title_name || userData.department) {
        requestBody.organizations = toGoogleOrganizations({
          job_title_name: userData.job_title_name || '',
          department: userData.department || '',
        });
      }

      // Set manager relationship
      if (userData.managerEmail) {
        requestBody.relations = toGoogleManager(userData.managerEmail);
      }

      // Location, alternate emails, custom ids (2026-09-08: the form collected
      // them and Helios stored them, but none reached Google at create).
      if (userData.location) {
        requestBody.locations = [{ type: 'desk', area: userData.location }];
      }
      if (userData.secondaryEmails && userData.secondaryEmails.length > 0) {
        requestBody.emails = userData.secondaryEmails
          .filter(e => e && e.toLowerCase() !== userData.email.toLowerCase())
          .map(e => ({ address: e, type: 'work' }));
      }
      if (userData.externalIds && userData.externalIds.length > 0) {
        requestBody.externalIds = userData.externalIds
          .filter(x => x.value)
          .map(x => ({ type: 'custom', customType: x.customType, value: x.value }));
      }

      // Set phone numbers
      if (userData.phones && userData.phones.length > 0) {
        requestBody.phones = userData.phones.map(phone => ({
          value: phone.value,
          type: phone.type === 'mobile' ? 'mobile' : 'work',
          primary: phone.type === 'work'
        }));
      }

      // Create the user
      const response = await admin.users.insert({
        requestBody
      });
      markGoogleAccountCreated(userData.email);

      logger.info('User created in Google Workspace', {
        organizationId,
        email: userData.email,
        userId: response.data.id
      });

      return {
        success: true,
        userId: response.data.id || undefined
      };
    } catch (error: any) {
      logger.error('Failed to create user in Google Workspace', {
        organizationId,
        email: userData.email,
        error: error.message
      });

      // Provide helpful error messages
      let errorMessage = error.message;
      if (error.message?.includes('Entity already exists')) {
        errorMessage = 'A user with this email already exists in Google Workspace';
      } else if (error.message?.includes('Invalid Ou')) {
        errorMessage = 'Invalid organizational unit path';
      } else if (error.message?.includes('Invalid Input')) {
        errorMessage = 'Invalid user data provided';
      }

      return { success: false, error: errorMessage };
    }
  }

  /**
   * Set or change a user's organizational unit
   */
  async setOrgUnit(
    organizationId: string,
    googleWorkspaceId: string,
    orgUnitPath: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.user'],
        subject: adminEmail
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      await admin.users.update({
        userKey: googleWorkspaceId,
        requestBody: {
          orgUnitPath
        }
      });

      logger.info('User org unit updated in Google Workspace', {
        googleWorkspaceId,
        orgUnitPath
      });

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to set org unit in Google Workspace', {
        googleWorkspaceId,
        orgUnitPath,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Sign out user from all devices and revoke application tokens
   * Used during offboarding to ensure immediate access revocation
   */
  async signOutAllDevices(
    organizationId: string,
    googleWorkspaceId: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.user.security'],
        subject: adminEmail
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      // Sign out from all web and device sessions
      await admin.users.signOut({
        userKey: googleWorkspaceId
      });

      logger.info('User signed out from all devices', { googleWorkspaceId });

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to sign out user from all devices', {
        googleWorkspaceId,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Revoke all OAuth tokens for a user
   * This revokes all third-party app access
   */
  async revokeOAuthTokens(
    organizationId: string,
    userEmail: string
  ): Promise<{ success: boolean; revokedCount?: number; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.user.security'],
        subject: adminEmail
      });

      const admin = google.admin({ version: 'directory_v1', auth: jwtClient });

      // Get list of tokens
      const tokensResponse = await admin.tokens.list({
        userKey: userEmail
      });

      const tokens = tokensResponse.data.items || [];
      let revokedCount = 0;

      // Revoke each token
      for (const token of tokens) {
        if (token.clientId) {
          try {
            await admin.tokens.delete({
              userKey: userEmail,
              clientId: token.clientId
            });
            revokedCount++;
          } catch (tokenError: any) {
            logger.warn('Failed to revoke individual token', {
              userEmail,
              clientId: token.clientId,
              error: tokenError.message
            });
          }
        }
      }

      logger.info('OAuth tokens revoked', {
        userEmail,
        revokedCount,
        totalTokens: tokens.length
      });

      return { success: true, revokedCount };
    } catch (error: any) {
      logger.error('Failed to revoke OAuth tokens', {
        userEmail,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Set up email auto-forwarding for a user
   * Used during offboarding to forward emails to manager or replacement
   */
  async setupEmailForwarding(
    organizationId: string,
    userEmail: GooglePrimaryAddress,
    forwardToEmail: string,
    disposition: 'leaveInInbox' | 'archive' | 'trash' | 'markRead' = 'leaveInInbox'
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      // For email forwarding, we need to impersonate the user being forwarded
      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/gmail.settings.sharing']);

      const gmail = google.gmail({ version: 'v1', auth: jwtClient });

      // First, create the forwarding address
      try {
        await gmail.users.settings.forwardingAddresses.create({
          userId: 'me',
          requestBody: {
            forwardingEmail: forwardToEmail
          }
        });
      } catch (createError: any) {
        // Address might already exist, which is fine
        if (!createError.message?.includes('already exists')) {
          throw createError;
        }
      }

      // Enable forwarding with disposition to keep in inbox
      await gmail.users.settings.updateAutoForwarding({
        userId: 'me',
        requestBody: {
          enabled: true,
          emailAddress: forwardToEmail,
          disposition // caller's choice; default keeps the original in the inbox
        }
      });

      logger.info('Email forwarding configured', {
        userEmail,
        forwardToEmail
      });

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to set up email forwarding', {
        userEmail,
        forwardToEmail,
        error: error.message
      });

      // Provide helpful error message
      let errorMessage = error.message;
      if (error.message?.includes('Delegation denied')) {
        errorMessage = 'Cannot set up forwarding - user may be suspended or delegation is not enabled';
      }

      return { success: false, error: errorMessage };
    }
  }

  /**
   * Set vacation/out-of-office auto-reply message
   * Used during offboarding to notify senders the employee has left
   */
  async setVacationResponder(
    organizationId: string,
    userEmail: GooglePrimaryAddress,
    message: {
      subject: string;
      body: string;
      htmlBody?: string;
      restrictToContacts?: boolean;
      restrictToDomain?: boolean;
    }
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      // Impersonate the user to set their vacation responder
      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/gmail.settings.basic']);

      const gmail = google.gmail({ version: 'v1', auth: jwtClient });

      await gmail.users.settings.updateVacation({
        userId: 'me',
        requestBody: {
          enableAutoReply: true,
          responseSubject: message.subject,
          responseBodyPlainText: message.body,
          responseBodyHtml: message.htmlBody || message.body.replace(/\n/g, '<br>'),
          restrictToContacts: message.restrictToContacts || false,
          restrictToDomain: message.restrictToDomain || false
          // Note: Not setting startTime/endTime means it stays active indefinitely
        }
      });

      logger.info('Vacation responder configured', {
        userEmail,
        subject: message.subject
      });

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to set vacation responder', {
        userEmail,
        error: error.message
      });

      let errorMessage = error.message;
      if (error.message?.includes('Delegation denied')) {
        errorMessage = 'Cannot set vacation responder - user may be suspended';
      }

      return { success: false, error: errorMessage };
    }
  }

  /**
   * Add a Gmail delegate for a user
   * Delegates can read, send, and delete messages on behalf of the user
   * Note: Google has a limit of 25 delegates per user
   */
  async addGmailDelegate(
    organizationId: string,
    userEmail: GooglePrimaryAddress,
    delegateEmail: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      // Impersonate the user to add delegate
      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/gmail.settings.sharing']);

      const gmail = google.gmail({ version: 'v1', auth: jwtClient });

      await gmail.users.settings.delegates.create({
        userId: 'me',
        requestBody: {
          delegateEmail: delegateEmail
        }
      });

      logger.info('Gmail delegate added', {
        userEmail,
        delegateEmail
      });

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to add Gmail delegate', { organizationId });

      let errorMessage = error.message;
      if (error.message?.includes('quota')) {
        errorMessage = 'Cannot add delegate - user has reached the maximum limit of 25 delegates';
      } else if (error.message?.includes('already exists')) {
        errorMessage = 'This user is already a delegate';
      } else if (error.message?.includes('Delegation denied')) {
        errorMessage = 'Cannot add delegate - user may be suspended or delegation is not enabled';
      }

      return { success: false, error: errorMessage };
    }
  }

  /**
   * Remove a Gmail delegate from a user
   */
  async removeGmailDelegate(
    organizationId: string,
    userEmail: GooglePrimaryAddress,
    delegateEmail: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/gmail.settings.sharing']);

      const gmail = google.gmail({ version: 'v1', auth: jwtClient });

      await gmail.users.settings.delegates.delete({
        userId: 'me',
        delegateEmail: delegateEmail
      });

      logger.info('Gmail delegate removed', {
        userEmail,
        delegateEmail
      });

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to remove Gmail delegate', { organizationId });

      let errorMessage = error.message;
      if (error.message?.includes('not found')) {
        errorMessage = 'Delegate not found';
      }

      return { success: false, error: errorMessage };
    }
  }

  /**
   * List Gmail delegates for a user
   */
  async listGmailDelegates(
    organizationId: string,
    userEmail: GooglePrimaryAddress
  ): Promise<{ success: boolean; delegates?: Array<{ email: string; verification_status: string }>; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/gmail.settings.basic']);

      const gmail = google.gmail({ version: 'v1', auth: jwtClient });

      const response = await gmail.users.settings.delegates.list({
        userId: 'me'
      });

      const delegates = (response.data.delegates || []).map((d: any) => ({
        email: d.delegateEmail,
        verification_status: d.verificationStatus
      }));

      return { success: true, delegates };
    } catch (error: any) {
      logger.error('Failed to list Gmail delegates', {
        userEmail,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Get current email settings (forwarding, vacation, delegates) for a user
   */
  async getEmailSettings(
    organizationId: string,
    userEmail: GooglePrimaryAddress
  ): Promise<{
    success: boolean;
    settings?: {
      forwarding: { enabled: boolean; email_address?: string; disposition?: string };
      vacation: { enabled: boolean; subject?: string; message?: string };
      delegate_count: number;
    };
    error?: string;
  }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/gmail.settings.basic']);

      const gmail = google.gmail({ version: 'v1', auth: jwtClient });

      // Get forwarding settings
      const forwardingResponse = await gmail.users.settings.getAutoForwarding({
        userId: 'me'
      });

      // Get vacation settings
      const vacationResponse = await gmail.users.settings.getVacation({
        userId: 'me'
      });

      // Get delegates count
      const delegatesResponse = await gmail.users.settings.delegates.list({
        userId: 'me'
      });

      return {
        success: true,
        settings: {
          forwarding: {
            enabled: forwardingResponse.data.enabled || false,
            email_address: forwardingResponse.data.emailAddress || undefined,
            disposition: forwardingResponse.data.disposition || undefined
          },
          vacation: {
            enabled: vacationResponse.data.enableAutoReply || false,
            subject: vacationResponse.data.responseSubject || undefined,
            message: vacationResponse.data.responseBodyPlainText || undefined
          },
          delegate_count: (delegatesResponse.data.delegates || []).length
        }
      };
    } catch (error: any) {
      logger.error('Failed to get email settings', {
        userEmail,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Disable email forwarding for a user
   */
  async disableEmailForwarding(
    organizationId: string,
    userEmail: GooglePrimaryAddress
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/gmail.settings.sharing']);

      const gmail = google.gmail({ version: 'v1', auth: jwtClient });

      await gmail.users.settings.updateAutoForwarding({
        userId: 'me',
        requestBody: {
          enabled: false
        }
      });

      logger.info('Email forwarding disabled', { userEmail });
      return { success: true };
    } catch (error: any) {
      logger.error('Failed to disable email forwarding', {
        userEmail,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Disable vacation responder for a user
   */
  async disableVacationResponder(
    organizationId: string,
    userEmail: GooglePrimaryAddress
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/gmail.settings.basic']);

      const gmail = google.gmail({ version: 'v1', auth: jwtClient });

      await gmail.users.settings.updateVacation({
        userId: 'me',
        requestBody: {
          enableAutoReply: false
        }
      });

      logger.info('Vacation responder disabled', { userEmail });
      return { success: true };
    } catch (error: any) {
      logger.error('Failed to disable vacation responder', {
        userEmail,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Transfer Drive file ownership to another user
   * Note: This requires the Data Transfer API which has limitations
   * For now, this will transfer specific files, not bulk transfer
   */
  async transferDriveOwnership(
    organizationId: string,
    fromUserEmail: string,
    toUserEmail: string,
    fileIds?: string[]
  ): Promise<{ success: boolean; transferredCount?: number; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      // If no specific files provided, use the Admin SDK Data Transfer API
      // for bulk transfer (requires admin.datatransfer scope)
      if (!fileIds || fileIds.length === 0) {
        const jwtClient = new JWT({
          email: credentials.client_email,
          key: credentials.private_key,
          scopes: ['https://www.googleapis.com/auth/admin.datatransfer'],
          subject: adminEmail
        });

        const datatransfer = google.admin({ version: 'datatransfer_v1', auth: jwtClient });

        // Get user IDs
        const adminClient = this.createAdminClient(credentials, adminEmail);

        const fromUserResponse = await adminClient.users.get({ userKey: fromUserEmail });
        const toUserResponse = await adminClient.users.get({ userKey: toUserEmail });

        if (!fromUserResponse.data.id || !toUserResponse.data.id) {
          return { success: false, error: 'Could not find user IDs' };
        }

        // Create data transfer request for Drive
        const transferResponse = await datatransfer.transfers.insert({
          requestBody: {
            oldOwnerUserId: fromUserResponse.data.id,
            newOwnerUserId: toUserResponse.data.id,
            applicationDataTransfers: [{
              applicationId: '55656082996', // Google Drive application ID
              applicationTransferParams: [{
                key: 'PRIVACY_LEVEL',
                value: ['PRIVATE', 'SHARED'] // Transfer both private and shared files
              }]
            }]
          }
        });

        logger.info('Drive data transfer initiated', {
          fromUserEmail,
          toUserEmail,
          transferId: transferResponse.data.id
        });

        return {
          success: true,
          transferredCount: -1 // Unknown count for bulk transfer
        };
      }

      // For specific files, use Drive API with user impersonation
      const jwtClient = await userClient(organizationId, credentials, fromUserEmail, ['https://www.googleapis.com/auth/drive']);

      const drive = google.drive({ version: 'v3', auth: jwtClient });

      let transferredCount = 0;
      for (const fileId of fileIds) {
        try {
          // Create permission for new owner
          await drive.permissions.create({
            fileId,
            transferOwnership: true,
            requestBody: {
              type: 'user',
              role: 'owner',
              emailAddress: toUserEmail
            }
          });
          transferredCount++;
        } catch (fileError: any) {
          logger.warn('Failed to transfer file ownership', {
            fileId,
            fromUserEmail,
            toUserEmail,
            error: fileError.message
          });
        }
      }

      logger.info('Drive files transferred', {
        fromUserEmail,
        toUserEmail,
        transferredCount,
        totalFiles: fileIds.length
      });

      return {
        success: transferredCount > 0,
        transferredCount
      };
    } catch (error: any) {
      logger.error('Failed to transfer Drive ownership', {
        fromUserEmail,
        toUserEmail,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Get data transfer status
   */
  async getDataTransferStatus(
    organizationId: string,
    transferId: string
  ): Promise<{ success: boolean; status?: string; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const jwtClient = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.datatransfer'],
        subject: adminEmail
      });

      const datatransfer = google.admin({ version: 'datatransfer_v1', auth: jwtClient });

      const response = await datatransfer.transfers.get({
        dataTransferId: transferId
      });

      return {
        success: true,
        status: response.data.overallTransferStatusCode || 'unknown'
      };
    } catch (error: any) {
      logger.error('Failed to get data transfer status', {
        transferId,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  /**
   * Get a single user from Google Workspace by email or ID
   */
  async getUser(
    organizationId: string,
    userKey: string
  ): Promise<{ success: boolean; user?: WorkspaceUser; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'Admin email not configured' };
      }

      const adminClient = this.createAdminClient(credentials, adminEmail);

      const response = await adminClient.users.get({
        userKey,
        projection: 'full'
      });

      const user = response.data;

      return {
        success: true,
        user: {
          id: user.id || '',
          primaryEmail: user.primaryEmail || '',
          name: {
            givenName: user.name?.givenName || '',
            familyName: user.name?.familyName || '',
            fullName: user.name?.fullName || ''
          },
          isAdmin: user.isAdmin || false,
          isDelegatedAdmin: user.isDelegatedAdmin || false,
          suspended: user.suspended || false,
          orgUnitPath: user.orgUnitPath || '/',
          creationTime: user.creationTime || '',
          lastLoginTime: user.lastLoginTime || undefined,
          organizations: user.organizations || [],
          phones: user.phones || [],
          relations: user.relations || [],
          ...googleProfile(user)
        }
      };
    } catch (error: any) {
      logger.error('Failed to get user from Google Workspace', {
        userKey,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }

  // =====================================================
  // EMAIL SIGNATURE MANAGEMENT
  // =====================================================

  /**
   * Get a user's current email signature from Gmail
   */
  async getUserSignature(
    organizationId: string,
    userEmail: GooglePrimaryAddress
  ): Promise<{ success: boolean; signature?: string; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace credentials not configured' };
      }

      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/gmail.settings.basic']);

      const gmail = google.gmail({ version: 'v1', auth: jwtClient });

      // Get the user's primary sendAs address
      const sendAsResponse = await gmail.users.settings.sendAs.list({
        userId: 'me',
      });

      const primarySendAs = sendAsResponse.data.sendAs?.find(
        (sa) => sa.isPrimary === true
      );

      if (!primarySendAs) {
        return { success: false, error: 'Primary email address not found' };
      }

      return {
        success: true,
        signature: primarySendAs.signature || '',
      };
    } catch (error: any) {
      logger.error('Failed to get user signature', {
        organizationId,
        userEmail,
        error: error.message,
      });
      return {
        success: false,
        error: error.message || 'Failed to get signature',
      };
    }
  }

  /**
   * Set a user's email signature in Gmail
   */
  async setUserSignature(
    organizationId: string,
    userEmail: GooglePrimaryAddress,
    signatureHtml: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace credentials not configured' };
      }

      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/gmail.settings.basic']);

      const gmail = google.gmail({ version: 'v1', auth: jwtClient });

      // Update the user's primary sendAs signature
      await gmail.users.settings.sendAs.update({
        userId: 'me',
        sendAsEmail: userEmail,
        requestBody: {
          signature: signatureHtml,
        },
      });

      logger.info('User signature updated in Gmail', {
        organizationId,
        userEmail,
        signatureLength: signatureHtml.length,
      });

      return { success: true };
    } catch {
      // What Gmail said stays out of the log and the result (callers store and show it).
      logger.error('A Gmail signature was not set', { organizationId });
      return {
        success: false,
        error: 'Gmail did not accept the signature.',
      };
    }
  }

  /**
   * Set signatures for multiple users in batch
   * Uses Promise.allSettled to handle individual failures
   */
  async setUserSignaturesBatch(
    organizationId: string,
    signatures: { userEmail: GooglePrimaryAddress; signatureHtml: string }[],
    options: { concurrency?: number } = {}
  ): Promise<{
    success: boolean;
    results: { userEmail: string; success: boolean; error?: string }[];
    successCount: number;
    failureCount: number;
  }> {
    const { concurrency = 5 } = options;
    const results: { userEmail: string; success: boolean; error?: string }[] = [];

    // Process in batches for rate limiting
    for (let i = 0; i < signatures.length; i += concurrency) {
      const batch = signatures.slice(i, i + concurrency);

      const batchResults = await Promise.allSettled(
        batch.map(async ({ userEmail, signatureHtml }) => {
          const result = await this.setUserSignature(organizationId, userEmail, signatureHtml);
          return { userEmail, ...result };
        })
      );

      for (const result of batchResults) {
        if (result.status === 'fulfilled') {
          results.push(result.value);
        } else {
          // Extract userEmail from the batch
          const idx = batchResults.indexOf(result);
          results.push({
            userEmail: batch[idx].userEmail,
            success: false,
            error: result.reason?.message || 'Unknown error',
          });
        }
      }

      // Small delay between batches to avoid rate limiting
      if (i + concurrency < signatures.length) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    const successCount = results.filter((r) => r.success).length;
    const failureCount = results.filter((r) => !r.success).length;

    logger.info('Batch signature update completed', {
      organizationId,
      total: signatures.length,
      successCount,
      failureCount,
    });

    return {
      success: failureCount === 0,
      results,
      successCount,
      failureCount,
    };
  }

  /**
   * Get signatures for multiple users
   */
  async getUserSignaturesBatch(
    organizationId: string,
    userEmails: GooglePrimaryAddress[]
  ): Promise<{
    success: boolean;
    results: { userEmail: string; signature?: string; error?: string }[];
  }> {
    const results: { userEmail: string; signature?: string; error?: string }[] = [];

    // Process in batches of 5 for rate limiting
    const batchSize = 5;
    for (let i = 0; i < userEmails.length; i += batchSize) {
      const batch = userEmails.slice(i, i + batchSize);

      const batchResults = await Promise.allSettled(
        batch.map(async (userEmail) => {
          const result = await this.getUserSignature(organizationId, userEmail);
          return { userEmail, ...result };
        })
      );

      for (const result of batchResults) {
        if (result.status === 'fulfilled') {
          results.push(result.value);
        } else {
          const idx = batchResults.indexOf(result);
          results.push({
            userEmail: batch[idx],
            error: result.reason?.message || 'Unknown error',
          });
        }
      }

      // Small delay between batches
      if (i + batchSize < userEmails.length) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    return {
      success: results.every((r) => !r.error),
      results,
    };
  }

  /**
   * Create authenticated Google Reports API client with Domain-Wide Delegation
   */
  private createReportsClient(credentials: ServiceAccountCredentials, adminEmail: string) {
    const jwtClient = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: [
        'https://www.googleapis.com/auth/admin.reports.audit.readonly'
      ],
      subject: adminEmail
    });

    return google.admin({ version: 'reports_v1', auth: jwtClient });
  }

  /**
   * The workspace's org units: the top level's name and every other unit's name.
   * Google's list never includes the top level; its id is the parent id of the
   * units directly under it, and looking that id up returns its name. Never throws.
   */
  async getOrgUnitTree(organizationId: string): Promise<{
    success: boolean;
    rootName: string | null;
    childNames: string[];
    /** The top level's id, without Google's `id:` prefix. */
    rootId?: string | null;
    /** Every unit's id (no `id:` prefix) to its name, the top level included. */
    namesById?: Record<string, string>;
    error?: string;
  }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) return { success: false, rootName: null, childNames: [], error: 'No credentials found' };
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) return { success: false, rootName: null, childNames: [], error: 'No admin email configured' };
      const auth = new JWT({
        email: credentials.client_email,
        key: credentials.private_key,
        scopes: ['https://www.googleapis.com/auth/admin.directory.orgunit'],
        subject: adminEmail,
      });
      const admin = google.admin({ version: 'directory_v1', auth });
      const list = await admin.orgunits.list({ customerId: 'my_customer', type: 'all' });
      const units: any[] = list.data.organizationUnits || [];
      const childNames = units.map((u) => u.name).filter(Boolean);
      const rootId = units.find((u) => u.parentOrgUnitPath === '/')?.parentOrgUnitId;
      let rootName: string | null = null;
      if (rootId) {
        const root = await admin.orgunits.get({ customerId: 'my_customer', orgUnitPath: rootId });
        rootName = root.data.name || null;
      }
      const bare = (id: string | null | undefined) => (id ? String(id).replace(/^id:/, '') : null);
      const namesById: Record<string, string> = {};
      for (const u of units) {
        const id = bare(u.orgUnitId);
        if (id && u.name) namesById[id] = u.name;
      }
      if (rootId && rootName) namesById[bare(rootId) as string] = rootName;
      return { success: true, rootName, childNames, rootId: bare(rootId), namesById };
    } catch (error: any) {
      return { success: false, rootName: null, childNames: [], error: error.message };
    }
  }

  /**
   * Read policies from the Cloud Identity Policy API (read-only), filtered by
   * `filter`, all pages up to `maxPages`. Mints only the optional
   * `cloud-identity.policies.readonly` scope, so a workspace that has not
   * authorised it loses this read and nothing else. Never throws.
   *
   * `errorKind` lets the register tell the admin what to fix:
   *   scope_missing  the scope is not in the domain-wide delegation list
   *   api_disabled   the Cloud Identity API is off in the service account's project
   *   not_connected  Google Workspace is not connected
   *   error          anything else (message in `error`)
   */
  async listPolicies(
    organizationId: string,
    filter: string,
    maxPages = 10
  ): Promise<{ success: boolean; policies: any[]; truncated: boolean; error?: string; errorKind?: 'scope_missing' | 'api_disabled' | 'not_connected' | 'error' }> {
    const { scopes } = googleScopesForPath('GET', 'v1/policies');
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) return { success: false, policies: [], truncated: false, error: 'No credentials found', errorKind: 'not_connected' };
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) return { success: false, policies: [], truncated: false, error: 'No admin email configured', errorKind: 'not_connected' };
      const auth = new JWT({ email: credentials.client_email, key: credentials.private_key, scopes, subject: adminEmail });
      const policies: any[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < maxPages; page++) {
        const params = new URLSearchParams({ filter, pageSize: '100' });
        if (pageToken) params.set('pageToken', pageToken);
        const res = await auth.request<{ policies?: any[]; nextPageToken?: string }>({
          url: `https://cloudidentity.googleapis.com/v1/policies?${params.toString()}`,
          method: 'GET',
        });
        policies.push(...(res.data?.policies || []));
        pageToken = res.data?.nextPageToken || undefined;
        if (!pageToken) return { success: true, policies, truncated: false };
      }
      return { success: true, policies, truncated: true };
    } catch (error: any) {
      const message = String(error?.response?.data?.error?.message || error?.message || error);
      const reason = JSON.stringify(error?.response?.data ?? '') + ' ' + message;
      let errorKind: 'scope_missing' | 'api_disabled' | 'error' = 'error';
      if (/unauthorized_client/i.test(reason)) errorKind = 'scope_missing';
      else if (/SERVICE_DISABLED|has not been used in project|is disabled/i.test(reason)) errorKind = 'api_disabled';
      return { success: false, policies: [], truncated: false, error: message, errorKind };
    }
  }

  /**
   * Fetch one event type from a Reports API application (e.g. `token` /
   * `request`, `admin` / `CHANGE_APP_ACCESS`) over a window, all pages up to
   * `maxPages`. Returns the raw report items. Never throws.
   */
  async fetchReportActivities(
    organizationId: string,
    applicationName: string,
    eventName: string,
    window: { startTime: Date; endTime: Date },
    maxPages = 20
  ): Promise<{ success: boolean; items: any[]; truncated: boolean; error?: string }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) return { success: false, items: [], truncated: false, error: 'No credentials found' };
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) return { success: false, items: [], truncated: false, error: 'No admin email configured' };

      const reportsClient = this.createReportsClient(credentials, adminEmail);
      const items: any[] = [];
      let pageToken: string | undefined;
      let pages = 0;
      do {
        const response = await reportsClient.activities.list({
          userKey: 'all',
          applicationName,
          eventName,
          startTime: window.startTime.toISOString(),
          endTime: window.endTime.toISOString(),
          maxResults: 1000,
          ...(pageToken ? { pageToken } : {})
        });
        items.push(...(response.data.items || []));
        pageToken = response.data.nextPageToken || undefined;
        pages++;
      } while (pageToken && pages < maxPages);

      return { success: true, items, truncated: !!pageToken };
    } catch (error: any) {
      return { success: false, items: [], truncated: false, error: error.message };
    }
  }

  /**
   * Fetch login activity from Google Workspace Reports API
   * Returns login events from the last 24 hours by default, all pages up to
   * LOGIN_ACTIVITY_MAX_PAGES.
   *
   * Google returns the newest events first, so a pull stopped at the page limit
   * has read [coveredFrom, endTime] and not the older part of the window
   * [startTime, coveredFrom). `truncated` says so; the caller reads that part
   * on a later pull (login-activity-sync.service).
   */
  async fetchLoginActivity(
    organizationId: string,
    options: {
      startTime?: Date;
      endTime?: Date;
      maxResults?: number;
      maxPages?: number;
    } = {}
  ): Promise<{ success: boolean; events: any[]; truncated?: boolean; coveredFrom?: Date; error?: string }> {
    try {
      // Get credentials and admin email
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, events: [], error: 'No credentials found' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, events: [], error: 'No admin email configured' };
      }

      // Default to last 24 hours
      const endTime = options.endTime || new Date();
      const startTime = options.startTime || new Date(endTime.getTime() - 24 * 60 * 60 * 1000);
      const maxResults = options.maxResults || 1000;

      // Create Reports API client
      const reportsClient = this.createReportsClient(credentials, adminEmail);

      // Fetch login events, following nextPageToken across the window. One page
      // holds at most 1,000 events, so a busy workspace's 7-day first pull was
      // cut short. Bounded so one pull cannot run away; hitting the bound warns.
      const maxPages = options.maxPages || LOGIN_ACTIVITY_MAX_PAGES;
      const items: any[] = [];
      let pageToken: string | undefined;
      let pages = 0;
      do {
        const response = await reportsClient.activities.list({
          userKey: 'all',
          applicationName: 'login',
          startTime: startTime.toISOString(),
          endTime: endTime.toISOString(),
          maxResults,
          ...(pageToken ? { pageToken } : {})
        });
        items.push(...(response.data.items || []));
        pageToken = response.data.nextPageToken || undefined;
        pages++;
      } while (pageToken && pages < maxPages);

      const truncated = !!pageToken;
      let coveredFrom = startTime;
      if (truncated) {
        const times = items.map((i: any) => new Date(i?.id?.time).getTime()).filter((t: number) => !Number.isNaN(t));
        // Nothing dated was read: none of the window counts as covered.
        coveredFrom = times.length > 0 ? new Date(Math.min(...times)) : endTime;
        logger.warn('Login activity pull stopped at the page limit; older events in this window were not read', {
          organizationId,
          pages,
          eventCount: items.length,
          startTime: startTime.toISOString(),
          endTime: endTime.toISOString(),
          coveredFrom: coveredFrom.toISOString()
        });
      }

      const events = items.map((item: any) => ({
        eventId: item.id?.uniqueQualifier,
        userEmail: item.actor?.email,
        userId: item.actor?.profileId,
        timestamp: item.id?.time,
        ipAddress: item.ipAddress,
        loginType: this.extractLoginType(item.events),
        isSuccessful: this.isLoginSuccessful(item.events),
        isSuspicious: this.isLoginSuspicious(item.events),
        failureReason: this.extractFailureReason(item.events),
        rawEvent: item
      }));

      logger.info('Fetched login activity from Google Workspace', {
        organizationId,
        eventCount: events.length,
        startTime: startTime.toISOString(),
        endTime: endTime.toISOString()
      });

      return { success: true, events, truncated, coveredFrom };
    } catch (error: any) {
      // The caller (login-activity-sync.service) reports the failure: at warn
      // level, and only once per backend start when the scope is missing.
      logger.debug('Failed to fetch login activity', {
        organizationId,
        error: error.message
      });
      return { success: false, events: [], error: error.message };
    }
  }

  /**
   * Fetch DATA MIGRATION activity from the Google Reports API (applicationName
   * 'data_migration'). This is how migration progress is TRACKED read-only:
   * Google's cross-cloud Data Migration is console-triggered (no start API), but
   * it emits setup events (CREATE_CONNECTION, START_MIGRATION) and per-object
   * MIGRATION events (CREATE_GMAIL_MESSAGE, CREATE_CALENDAR_EVENT, CREATE_CONTACT,
   * CREATE_FILE, plus CRAWL_FAILURE) with EXECUTION_ID/SOURCE/TARGET/status.
   * Uses the admin.reports.audit.readonly scope Helios already holds.
   *
   * ACCURATE TOTALS: the Reports API caps a single page at `maxResults` (≤1000),
   * so a large migration (e.g. 6,198 mail objects) would only surface the most
   * recent page. We PAGE THROUGH `nextPageToken` and aggregate counts across every
   * page so the summary reflects the true totals, bounded by `maxPages` to keep
   * quota/latency in check. If the cap is hit, `summary.truncated` is set and the
   * counts become a lower bound (logged, never silently dropped).
   *
   * Returns, alongside the light summary (counts by event name + failure count):
   *   - `events`   — a bounded, most-recent SAMPLE (raw event dropped to slim the
   *                  payload); the full stream is aggregated, not returned.
   *   - `failures` — per-item detail for every CRAWL_FAILURE (user/source/target/
   *                  reason) so an admin can see WHAT failed, not just how many.
   *   - `by_user`  — a per-migrated-user breakdown (grouped by the derived mailbox
   *                  owner email) with counts and failure totals, so the UI can
   *                  show status per user.
   */
  async fetchDataMigrationActivity(
    organizationId: string,
    options: { startTime?: Date; endTime?: Date; maxResults?: number; maxPages?: number } = {}
  ): Promise<{
    success: boolean;
    events: any[];
    failures: MigrationFailureDetail[];
    by_user: MigrationUserProgress[];
    summary?: {
      total: number;
      failures: number;
      by_name: Record<string, number>;
      window_start: string;
      window_end: string;
      pages_fetched: number;
      truncated: boolean;
    };
    error?: string;
  }> {
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, events: [], failures: [], by_user: [], error: 'No credentials found' };
      }
      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, events: [], failures: [], by_user: [], error: 'No admin email configured' };
      }

      // Default to the last 7 days (migrations run over hours/days).
      const endTime = options.endTime || new Date();
      const startTime = options.startTime || new Date(endTime.getTime() - 7 * 24 * 60 * 60 * 1000);
      // Reports API hard-caps a page at 1000; page count is what bounds cost.
      const perPage = Math.min(options.maxResults || 1000, 1000);
      const maxPages = Math.min(Math.max(options.maxPages || 30, 1), 100);

      // Retention bounds — aggregate across every page, but never hold the full
      // stream in memory or ship it to the client.
      const SAMPLE_LIMIT = 100; // most-recent events kept for the activity feed
      const FAILURE_LIMIT = 500; // failed-item detail kept for display
      const GROUP_LIMIT = 2000; // distinct target/execution groups kept

      const reportsClient = this.createReportsClient(credentials, adminEmail);

      const byName: Record<string, number> = {};
      const byUserMap = new Map<string, MigrationUserProgress>();
      const sample: any[] = [];
      const failures: MigrationFailureDetail[] = [];
      let total = 0;
      let failureCount = 0;
      let pagesFetched = 0;
      let truncated = false;
      let groupsTruncated = false;
      let pageToken: string | undefined = undefined;

      do {
        const response = await reportsClient.activities.list({
          userKey: 'all',
          applicationName: 'data_migration',
          startTime: startTime.toISOString(),
          endTime: endTime.toISOString(),
          maxResults: perPage,
          pageToken,
        });

        const items = response.data.items || [];
        for (const item of items) {
          const ev = (item.events && item.events[0]) || {};
          const params: Record<string, any> = {};
          for (const p of ev.parameters || []) {
            params[p.name] = p.value ?? p.boolValue ?? p.intValue ?? (p.multiValue ? p.multiValue.join(',') : undefined);
          }
          const timestamp: string | undefined = item.id?.time;
          const name: string | undefined = ev.name;
          const source = params.SOURCE_IDENTIFIER || params.SOURCE_URI;
          const target = params.TARGET_IDENTIFIER || params.TARGET_URI;
          const status = params.EVENT_STATUS || params.STATUS;
          const executionId = params.EXECUTION_ID;
          const isFailure = name === 'CRAWL_FAILURE';
          // The mailbox owner email — the natural per-user grouping key.
          const user = this.deriveMigrationUser(params);

          // ---- accurate totals: count every event across every page ----
          total++;
          if (name) byName[name] = (byName[name] || 0) + 1;
          if (isFailure) failureCount++;

          // ---- bounded, most-recent activity sample (rawEvent dropped) ----
          if (sample.length < SAMPLE_LIMIT) {
            sample.push({ timestamp, actor: item.actor?.email, name, type: ev.type, execution_id: executionId, source, target, status, params });
          }

          // ---- per-item failure detail ----
          if (isFailure && failures.length < FAILURE_LIMIT) {
            failures.push({
              timestamp,
              execution_id: executionId,
              user,
              source,
              target,
              // DMS failures carry the reason in MIGRATION_ERROR_TITLE/_CODE; other
              // event families use different names. Fall through the likely ones and
              // keep the raw params so nothing is lost.
              reason:
                params.MIGRATION_ERROR_TITLE ||
                params.MIGRATION_ERROR_CODE ||
                params.FAILURE_REASON ||
                params.ERROR_MESSAGE ||
                params.MESSAGE ||
                params.STATUS_DETAIL ||
                params.REASON ||
                status ||
                undefined,
              params,
            });
          }

          // ---- per-migrated-user breakdown (keyed by mailbox owner email) ----
          if (user) {
            let group = byUserMap.get(user);
            if (!group) {
              if (byUserMap.size >= GROUP_LIMIT) {
                groupsTruncated = true;
              } else {
                group = { user, execution_id: executionId || null, total: 0, failures: 0, by_name: {}, first_activity: timestamp, last_activity: timestamp };
                byUserMap.set(user, group);
              }
            }
            if (group) {
              group.total++;
              if (isFailure) group.failures++;
              if (name) group.by_name[name] = (group.by_name[name] || 0) + 1;
              if (executionId && !group.execution_id) group.execution_id = executionId;
              // Reports API returns newest-first, so first-seen is the latest.
              if (timestamp) {
                if (!group.last_activity || timestamp > group.last_activity) group.last_activity = timestamp;
                if (!group.first_activity || timestamp < group.first_activity) group.first_activity = timestamp;
              }
            }
          }
        }

        pagesFetched++;
        pageToken = response.data.nextPageToken || undefined;
        if (pageToken && pagesFetched >= maxPages) {
          truncated = true;
          break;
        }
      } while (pageToken);

      if (truncated) {
        logger.warn('Data migration activity capped at maxPages — counts are a lower bound', {
          organizationId,
          pagesFetched,
          maxPages,
          countedEvents: total,
        });
      }
      if (groupsTruncated) {
        logger.warn('Data migration per-user breakdown capped at GROUP_LIMIT groups', {
          organizationId,
          groupLimit: GROUP_LIMIT,
        });
      }

      const byUser = Array.from(byUserMap.values()).sort((a, b) => b.total - a.total);

      logger.info('Fetched data migration activity from Google Workspace', {
        organizationId,
        eventCount: total,
        pagesFetched,
        failures: failureCount,
        users: byUser.length,
        truncated,
      });

      return {
        success: true,
        events: sample,
        failures,
        by_user: byUser,
        summary: {
          total,
          failures: failureCount,
          by_name: byName,
          window_start: startTime.toISOString(),
          window_end: endTime.toISOString(),
          pages_fetched: pagesFetched,
          truncated,
        },
      };
    } catch (error: any) {
      logger.error('Failed to fetch data migration activity', {
        organizationId,
        error: error.message,
      });
      return { success: false, events: [], failures: [], by_user: [], error: error.message };
    }
  }

  /**
   * Derive the migrated user's email (the mailbox owner) from a `data_migration`
   * event's parameters, for per-user grouping. DMS tags per-object events with
   * SOURCE_NAME (already the email) and embeds the email in the resource-path
   * identifiers (`users/<email>/messages/<id>`, `mailboxes/<email>/…`,
   * `drives/<email>`). Message-ID URIs (SOURCE_URI/TARGET_URI) also contain an `@`
   * but are NOT user emails, so they are deliberately excluded. Setup events
   * (CREATE_CONNECTION, etc.) resolve to no user and are left out of the per-user
   * rollup (they are still counted in the global summary).
   */
  private deriveMigrationUser(params: Record<string, any>): string | undefined {
    const name = params.SOURCE_NAME;
    if (typeof name === 'string' && /^[^@\s]+@[^@\s]+$/.test(name)) {
      return name.toLowerCase();
    }
    const emailRe = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
    for (const path of [params.TARGET_IDENTIFIER, params.SOURCE_IDENTIFIER]) {
      if (typeof path === 'string') {
        const m = path.match(emailRe);
        if (m) return m[0].toLowerCase();
      }
    }
    return undefined;
  }

  /**
   * Extract login type from event parameters
   */
  private extractLoginType(events: any[]): string {
    if (!events || events.length === 0) return 'unknown';
    const event = events[0];
    const params = event.parameters || [];
    const loginType = params.find((p: any) => p.name === 'login_type');
    return loginType?.value || 'web';
  }

  /**
   * Check if login was successful
   */
  private isLoginSuccessful(events: any[]): boolean {
    if (!events || events.length === 0) return true;
    const event = events[0];
    // 'login_failure' type means failed, 'login_success' means succeeded
    return event.type !== 'login_failure';
  }

  /**
   * Check if login was marked as suspicious by Google
   */
  private isLoginSuspicious(events: any[]): boolean {
    if (!events || events.length === 0) return false;
    const event = events[0];
    const params = event.parameters || [];
    const suspicious = params.find((p: any) => p.name === 'is_suspicious');
    return suspicious?.boolValue === true;
  }

  /**
   * Extract failure reason if login failed
   */
  private extractFailureReason(events: any[]): string | null {
    if (!events || events.length === 0) return null;
    const event = events[0];
    if (event.type !== 'login_failure') return null;
    const params = event.parameters || [];
    const reason = params.find((p: any) => p.name === 'login_failure_type');
    return reason?.value || 'unknown';
  }

  /**
   * Store login events in the database
   */
  async storeLoginEvents(
    organizationId: string,
    events: any[]
  ): Promise<{ stored: number; errors: number }> {
    let stored = 0;
    let errors = 0;

    for (const event of events) {
      try {
        // Skip if no IP address (can't geolocate)
        if (!event.ipAddress) {
          continue;
        }

        // Check for duplicate (same user, timestamp, IP)
        const existing = await db.query(
          `SELECT id FROM login_activity
           WHERE organization_id = $1
           AND user_email = $2
           AND login_timestamp = $3
           AND ip_address = $4`,
          [organizationId, event.userEmail, event.timestamp, event.ipAddress]
        );

        if (existing.rows.length > 0) {
          continue; // Skip duplicate
        }

        await db.query(
          `INSERT INTO login_activity (
            organization_id, user_email, user_id, login_timestamp,
            login_type, ip_address, is_suspicious, is_successful,
            failure_reason, source, raw_event
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            organizationId,
            event.userEmail,
            event.userId,
            event.timestamp,
            event.loginType,
            event.ipAddress,
            event.isSuspicious,
            event.isSuccessful,
            event.failureReason,
            'google',
            JSON.stringify(event.rawEvent)
          ]
        );
        stored++;
      } catch (error: any) {
        logger.error('Failed to store login event', {
          organizationId,
          event,
          error: error.message
        });
        errors++;
      }
    }

    return { stored, errors };
  }

  /**
   * Sync login activity - fetch from Google and store in database
   */
  async syncLoginActivity(
    organizationId: string,
    options: { startTime?: Date; endTime?: Date } = {}
  ): Promise<{ success: boolean; fetched: number; stored: number; errors: number; truncated?: boolean; coveredFrom?: Date; error?: string }> {
    // Fetch login events
    const fetchResult = await this.fetchLoginActivity(organizationId, options);
    if (!fetchResult.success) {
      return { success: false, fetched: 0, stored: 0, errors: 1, error: fetchResult.error };
    }

    // Store events
    const storeResult = await this.storeLoginEvents(organizationId, fetchResult.events);

    logger.info('Synced login activity', {
      organizationId,
      fetched: fetchResult.events.length,
      stored: storeResult.stored,
      errors: storeResult.errors
    });

    return {
      success: true,
      fetched: fetchResult.events.length,
      stored: storeResult.stored,
      errors: storeResult.errors,
      truncated: !!fetchResult.truncated,
      coveredFrom: fetchResult.coveredFrom
    };
  }

  // ============================================================
  // BUILDINGS AND CALENDAR RESOURCES
  // ============================================================

  /**
   * List all buildings in Google Workspace
   */
  async listBuildings(organizationId: string): Promise<{
    success: boolean;
    buildings?: Array<ReturnType<typeof fromGoogleBuilding>>;
    error?: string;
  }> {
    const { scopes } = googleScopesForPath('GET', 'admin/directory/v1/customer/my_customer/resources/buildings');
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'No credentials found' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'No admin email configured' };
      }

      const admin = this.createAdminClient(credentials, adminEmail, scopes);

      const listed = await readAllPages(async (pageToken) => {
        const response = await admin.resources.buildings.list({ customer: 'my_customer', maxResults: 500, pageToken });
        return { items: response.data.buildings, next: response.data.nextPageToken };
      }, 'buildings');

      const buildings = listed.map(fromGoogleBuilding);

      logger.info('Listed buildings', { organizationId, count: buildings.length });
      return { success: true, buildings };
    } catch (error: any) {
      logger.error('Failed to list buildings', { organizationId, error: error.message });
      return { success: false, error: optionalScopeError(error, 'Listing buildings', scopes) };
    }
  }

  /**
   * List calendar resources (rooms, equipment)
   */
  async listCalendarResources(
    organizationId: string,
    options: { buildingId?: string; resourceType?: string } = {}
  ): Promise<{
    success: boolean;
    resources?: Array<ReturnType<typeof fromGoogleCalendarResource>>;
    error?: string;
  }> {
    // The default admin client's contract scopes do not cover calendar
    // resources; mint only the optional scope this call needs.
    const { scopes } = googleScopesForPath('GET', 'admin/directory/v1/customer/my_customer/resources/calendars');
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'No credentials found' };
      }

      const adminEmail = await this.getAdminEmail(organizationId);
      if (!adminEmail) {
        return { success: false, error: 'No admin email configured' };
      }

      const admin = this.createAdminClient(credentials, adminEmail, scopes);

      // Build query filter
      let query = '';
      if (options.buildingId) {
        query = `buildingId=${options.buildingId}`;
      }

      // Every page first; the type filter below applies to the whole list.
      const listed = await readAllPages(async (pageToken) => {
        const response = await admin.resources.calendars.list({
          customer: 'my_customer',
          query: query || undefined,
          maxResults: 500,
          pageToken
        });
        return { items: response.data.items, next: response.data.nextPageToken };
      }, 'calendar resources');

      let resources = listed.map(fromGoogleCalendarResource);

      // Filter by resource type if specified
      if (options.resourceType) {
        const typeFilter = options.resourceType.toLowerCase();
        resources = resources.filter((r) =>
          (r.resource_type || '').toLowerCase().includes(typeFilter) ||
          (r.resource_category || '').toLowerCase().includes(typeFilter)
        );
      }

      logger.info('Listed calendar resources', { organizationId, count: resources.length });
      return { success: true, resources };
    } catch (error: any) {
      logger.error('Failed to list calendar resources', { organizationId, error: error.message });
      return { success: false, error: optionalScopeError(error, 'Listing rooms and equipment', scopes) };
    }
  }

  // ============================================================
  // LICENSING API
  // ============================================================

  /**
   * Create a Licensing API client
   */
  private async createLicensingClient(organizationId: string) {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) return null;

    const adminEmail = await this.getAdminEmail(organizationId);
    if (!adminEmail) return null;

    const jwtClient = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: ['https://www.googleapis.com/auth/apps.licensing'],
      subject: adminEmail
    });

    return google.licensing({ version: 'v1', auth: jwtClient });
  }

  /**
   * Google licences held by one user, across the catalogue's products
   * (config/google-license-skus.ts). Read live from Google. As in
   * getLicenseInventory, the Workspace product must be read, and an add-on
   * product Google did not answer for is named in `unreadProducts`.
   */
  async getUserGoogleLicenses(
    organizationId: string,
    userEmail: string
  ): Promise<{
    success: boolean;
    licenses?: Array<{ product_id: string; sku_id: string; sku_name: string }>;
    unreadProducts?: string[];
    refusal?: GoogleRefusal | null;
    error?: string;
  }> {
    const found: Array<{ product_id: string; sku_id: string; sku_name: string }> = [];
    const unreadProducts: string[] = [];
    const wanted = userEmail.toLowerCase();
    for (const { productId } of GOOGLE_LICENSE_PRODUCTS) {
      const r = await this.listLicenseAssignments(organizationId, productId);
      if (!r.success) {
        if (productId === GOOGLE_WORKSPACE_PRODUCT) return { success: false, refusal: r.refusal, error: r.error };
        unreadProducts.push(productId);
        continue;
      }
      for (const a of r.assignments || []) {
        if (String(a.userId || '').toLowerCase() === wanted) {
          found.push({ product_id: a.productId || productId, sku_id: a.skuId, sku_name: skuName(a.skuId, a.skuName) });
        }
      }
    }
    return { success: true, licenses: found, unreadProducts };
  }

  /** Assign (or switch to) a SKU for a user. Same-product switch uses licenseAssignments.update. */
  async assignGoogleLicense(
    organizationId: string,
    userEmail: string,
    skuId: string,
    productId = productOfSku(skuId) ?? GOOGLE_WORKSPACE_PRODUCT
  ): Promise<{ success: boolean; error?: string; googleStatus?: number; action?: 'assigned' | 'switched' | 'unchanged' }> {
    try {
      const licensing = await this.createLicensingClient(organizationId);
      if (!licensing) return { success: false, error: 'Failed to create Licensing client' };
      const current = await this.getUserGoogleLicenses(organizationId, userEmail);
      if (!current.success) return { success: false, error: current.error };
      const inProduct = (current.licenses || []).find(l => l.product_id === productId);
      if (inProduct && inProduct.sku_id === skuId) return { success: true, action: 'unchanged' };
      if (inProduct) {
        await licensing.licenseAssignments.update({
          productId,
          skuId: inProduct.sku_id,
          userId: userEmail,
          requestBody: { skuId }
        });
        logger.info('Google licence switched', { userEmail, from: inProduct.sku_id, to: skuId });
        return { success: true, action: 'switched' };
      }
      await licensing.licenseAssignments.insert({ productId, skuId, requestBody: { userId: userEmail } });
      logger.info('Google licence assigned', { userEmail, skuId });
      return { success: true, action: 'assigned' };
    } catch (error: any) {
      if (isAlreadyLicensed(error?.message)) {
        // Automatic licensing assigned it between our check and the insert.
        logger.info('Google licence already held', { userEmail, skuId });
        return { success: true, action: 'unchanged' };
      }
      logger.error('Failed to assign Google licence', { userEmail, skuId, error: error.message });
      return { success: false, error: error.message, googleStatus: googleStatusOf(error) };
    }
  }

  async removeGoogleLicense(
    organizationId: string,
    userEmail: string,
    skuId: string,
    productId = productOfSku(skuId) ?? GOOGLE_WORKSPACE_PRODUCT
  ): Promise<{ success: boolean; error?: string; googleStatus?: number }> {
    try {
      const licensing = await this.createLicensingClient(organizationId);
      if (!licensing) return { success: false, error: 'Failed to create Licensing client' };
      await licensing.licenseAssignments.delete({ productId, skuId, userId: userEmail });
      logger.info('Google licence removed', { userEmail, skuId });
      return { success: true };
    } catch (error: any) {
      logger.error('Failed to remove Google licence', { userEmail, skuId, error: error.message });
      return { success: false, error: error.message, googleStatus: googleStatusOf(error) };
    }
  }

  /**
   * List all license assignments for a product
   * Returns actual usage counts
   */
  async listLicenseAssignments(
    organizationId: string,
    productId: string,
    skuId?: string
  ): Promise<{
    success: boolean;
    assignments?: any[];
    totalCount?: number;
    error?: string;
    /** Why Google refused, when it refused rather than failed. */
    refusal?: GoogleRefusal | null;
  }> {
    try {
      const licensing = await this.createLicensingClient(organizationId);
      if (!licensing) {
        return { success: false, error: 'Failed to create Licensing client' };
      }

      // Get domain from credentials
      const domainResult = await db.query(
        'SELECT domain FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );
      const domain = domainResult.rows[0]?.domain;
      if (!domain) {
        return { success: false, error: 'No domain configured' };
      }

      let allAssignments: any[] = [];
      let pageToken: string | undefined;

      // Paginate through all assignments
      do {
        const params: any = {
          productId,
          customerId: domain,
          maxResults: 1000,
          pageToken
        };
        if (skuId) params.skuId = skuId;

        const response = skuId
          ? await licensing.licenseAssignments.listForProductAndSku(params)
          : await licensing.licenseAssignments.listForProduct(params);

        if (response.data.items) {
          allAssignments = allAssignments.concat(response.data.items);
        }
        pageToken = response.data.nextPageToken || undefined;
      } while (pageToken);

      return {
        success: true,
        assignments: allAssignments,
        totalCount: allAssignments.length
      };
    } catch (error: any) {
      // Every error is a failed read, a 404 included. A product the workspace
      // does not have is not an error: Google answers it with an empty list.
      const refusal = googleRefusalOf(error);
      logger.error('Failed to list license assignments', { organizationId, productId, refusal, error: error.message });
      return {
        success: false,
        refusal,
        error: refusal === 'permission' ? 'Licensing API access denied. Ensure apps.licensing scope is delegated.' : error.message,
      };
    }
  }

  /**
   * Assignments per SKU from the Licensing API, one read per product in the
   * catalogue. The Workspace product must be read, or the whole answer is a
   * failure; an add-on product Google did not answer for is named in
   * `unreadProducts`, so the caller never takes "not read" for "none".
   */
  async getLicenseInventory(organizationId: string): Promise<{
    success: boolean;
    licenses?: GoogleLicenseCount[];
    unreadProducts?: string[];
    refusal?: GoogleRefusal | null;
    error?: string;
  }> {
    const licenses: GoogleLicenseCount[] = [];
    const unreadProducts: string[] = [];
    for (const { productId } of GOOGLE_LICENSE_PRODUCTS) {
      const result = await this.listLicenseAssignments(organizationId, productId);
      if (!result.success) {
        if (productId === GOOGLE_WORKSPACE_PRODUCT) {
          return { success: false, refusal: result.refusal, error: result.error };
        }
        unreadProducts.push(productId);
        continue;
      }
      const bySku = new Map<string, GoogleLicenseCount>();
      for (const a of result.assignments ?? []) {
        if (!a?.skuId) continue;
        const row = bySku.get(a.skuId)
          ?? { productId, skuId: a.skuId, skuName: skuName(a.skuId, a.skuName), assignedCount: 0 };
        row.assignedCount += 1;
        bySku.set(a.skuId, row);
      }
      licenses.push(...bySku.values());
    }
    logger.info('Retrieved license inventory', { organizationId, licenseCount: licenses.length, unreadProducts });
    return { success: true, licenses, unreadProducts };
  }

  /**
   * Seat totals per SKU from the customer usage report (Reports API), with the
   * day the report is for. The report runs days behind and Google refuses a
   * day it does not have yet, so this asks for the newest day that can exist
   * and steps back until a report answers. Only totals the report holds are
   * returned; the optional "Usage reports" permission covers the call.
   */
  async getLicenseSeatTotals(organizationId: string, now: Date = new Date()): Promise<{
    success: boolean;
    /** YYYY-MM-DD, the report's own date; null when no recent day has a report. */
    reportedOn: string | null;
    totals: Array<{ productId: string; skuId: string; seats: number }>;
    refusal?: GoogleRefusal | null;
    error?: string;
  }> {
    const none = { reportedOn: null as string | null, totals: [] as Array<{ productId: string; skuId: string; seats: number }> };
    try {
      const credentials = await this.getCredentials(organizationId);
      const adminEmail = credentials && await this.getAdminEmail(organizationId);
      if (!credentials || !adminEmail) return { success: false, ...none, error: 'Google Workspace is not configured' };

      const today = pacificDate(now);
      const reports = google.admin({
        version: 'reports_v1',
        auth: new JWT({
          email: credentials.client_email,
          key: credentials.private_key,
          scopes: googleScopesForPath('GET', `admin/reports/v1/usage/dates/${today}`).scopes,
          subject: adminEmail,
        }),
      });

      // num_users is in every report that has account data: with it present, a
      // missing total is one Google does not report, not a report still being built.
      const parameters = ['num_users', ...new Set(SEAT_TOTAL_SKUS.map((s) => s.parameter))]
        .map((p) => `accounts:${p}`).join(',');

      let dates = newestReportDates(today);
      while (dates.length > 0) {
        const [date, ...older] = dates;
        dates = older;
        try {
          const { data } = await reports.customerUsageReports.get({ date, parameters });
          const report = seatTotalsFrom(data);
          if (!report) continue; // no account data for that day yet
          return {
            success: true,
            reportedOn: report.date,
            totals: SEAT_TOTAL_SKUS.flatMap(({ productId, skuId, parameter }) => {
              const seats = report.values.get(parameter);
              return seats === undefined ? [] : [{ productId, skuId, seats }];
            }),
          };
        } catch (error: any) {
          if (googleStatusOf(error) !== 400) throw error;
          // "Data for dates later than <day> is not yet available": skip to that day.
          const newest = notYetAvailableAfter(error);
          if (newest) dates = dates.filter((d) => d <= newest);
        }
      }
      return { success: true, ...none };
    } catch (error: any) {
      logger.warn('Google usage report not read', { organizationId, status: googleStatusOf(error), error: errorKind(error) });
      return { success: false, ...none, refusal: googleRefusalOf(error), error: String(error?.message || error) };
    }
  }

  /**
   * The addresses of everyone who holds one licence.
   */
  async getLicenseUsers(
    organizationId: string,
    productId: string,
    skuId: string
  ): Promise<{
    success: boolean;
    users?: Array<{ email: string }>;
    error?: string;
  }> {
    try {
      const result = await this.listLicenseAssignments(organizationId, productId, skuId);

      if (!result.success) {
        return { success: false, error: result.error };
      }

      const users = (result.assignments || []).map(fromGoogleLicenseAssignment);

      return { success: true, users };
    } catch (error: any) {
      logger.error('Failed to get license users', { organizationId, productId, skuId, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Cancel/decline a user's FUTURE calendar events during offboarding.
   *
   * Impersonates the user (domain-wide delegation `subject = userEmail`) and pages
   * through their primary calendar's upcoming events (`timeMin = now`,
   * `singleEvents=true` so recurring series expand into individual instances,
   * `maxResults=250`, following `nextPageToken`). For each event:
   *   - the user is the ORGANIZER   → DELETE the event (cancels it for everyone),
   *   - the user is only an ATTENDEE → PATCH their own attendee entry to
   *     `responseStatus='declined'` (frees their calendar without cancelling the
   *     event for the other attendees).
   *
   * One event that fails does not stop the rest; the result is then a failure
   * that says how many were left as they are. Requires the `https://www.googleapis.com/auth/calendar` scope
   * (present in REQUIRED_SCOPES). This is the offboarding primitive the console
   * path had but the audited orchestrator was missing.
   */
  async cancelFutureEvents(
    organizationId: string,
    userEmail: string,
    options: { timeBudgetMs?: number; skipOrganized?: boolean } = {}
  ): Promise<{ success: boolean; cancelledCount?: number; declinedCount?: number; skippedOrganized?: number; failed?: number; partial?: boolean; remaining?: number; noCalendar?: boolean; error?: string }> {
    // Observed 2026-09-10 on a migrated mailbox: 263 future instances, all from
    // a handful of recurring series, deleted one by one with Google throttling
    // the deletes: the step ran silently for 20+ minutes. Two changes:
    //   - list recurring series as ONE event (singleEvents: false), so a series
    //     is one delete/decline instead of every instance;
    //   - a time budget (default 2 min): past it the step returns what it did,
    //     marked partial with the count left, and the offboarding continues.
    const timeBudgetMs = options.timeBudgetMs ?? 120000;
    const startedAt = Date.now();
    try {
      const credentials = await this.getCredentials(organizationId);
      if (!credentials) {
        return { success: false, error: 'Google Workspace not configured' };
      }

      // Calendar events live in the departing user's own calendar, so impersonate
      // that user directly (not the admin).
      const jwtClient = await userClient(organizationId, credentials, userEmail, ['https://www.googleapis.com/auth/calendar']);

      const calendar = google.calendar({ version: 'v3', auth: jwtClient });

      const nowISO = new Date().toISOString();
      const targetEmail = userEmail.toLowerCase();
      let cancelledCount = 0;
      let declinedCount = 0;
      let pageToken: string | undefined = undefined;

      let processed = 0;
      let remaining = 0;
      let partial = false;
      let skippedOrganized = 0;
      let failed = 0;

      do {
        const listResp = await calendar.events.list({
          calendarId: userEmail,
          timeMin: nowISO,
          // Recurring series come back once (the master), not per instance.
          singleEvents: false,
          maxResults: 250,
          pageToken
        });

        const events = listResp.data.items || [];

        for (let i = 0; i < events.length; i++) {
          const event = events[i];
          if (Date.now() - startedAt > timeBudgetMs) {
            partial = true;
            remaining += events.length - i;
            break;
          }
          const eventId = event.id;
          if (!eventId) continue;
          // Already-cancelled instances need no action.
          if (event.status === 'cancelled') continue;
          processed++;
          if (processed % 25 === 0) {
            logger.info('Cancelling future calendar events: progress', { userEmail, processed, cancelledCount, declinedCount });
          }

          const isOrganizer =
            event.organizer?.self === true ||
            (event.organizer?.email || '').toLowerCase() === targetEmail;

          try {
            if (isOrganizer && options.skipOrganized) {
              // Ownership is being transferred to someone who can manage these
              // meetings; cancelling them here would destroy what the transfer
              // is meant to hand over.
              skippedOrganized++;
              continue;
            }
            if (isOrganizer) {
              // The user owns the event → delete it (cancels for all attendees).
              await calendar.events.delete({ calendarId: userEmail, eventId });
              cancelledCount++;
            } else {
              // The user is (at most) an attendee → decline their own invite.
              const attendees = event.attendees || [];
              const self = attendees.find(
                (a: any) => a.self === true || (a.email || '').toLowerCase() === targetEmail
              );
              if (!self) {
                // Not an attendee (e.g. a subscribed/public calendar entry) →
                // nothing to decline.
                continue;
              }
              const updatedAttendees = attendees.map((a: any) =>
                a === self ? { ...a, responseStatus: 'declined' } : a
              );
              await calendar.events.patch({
                calendarId: userEmail,
                eventId,
                requestBody: { attendees: updatedAttendees }
              });
              declinedCount++;
            }
          } catch (eventError: any) {
            // Removed since it was listed: nothing left to cancel or decline.
            if ([404, 410].includes(eventError?.code ?? eventError?.response?.status)) continue;
            failed++;
            logger.error('Failed to cancel/decline a calendar event during offboarding', {
              userEmail,
              eventId,
              error: eventError.message
            });
          }
        }

        pageToken = partial ? undefined : (listResp.data.nextPageToken || undefined);
      } while (pageToken);

      logger[partial ? 'warn' : 'info'](
        partial
          ? 'Cancelled/declined future calendar events: time budget reached, continuing the offboarding'
          : 'Cancelled/declined future calendar events during offboarding',
        { userEmail, cancelledCount, declinedCount, skippedOrganized, failed, partial, remaining, elapsedMs: Date.now() - startedAt }
      );

      if (failed > 0) {
        return {
          success: false, cancelledCount, declinedCount, skippedOrganized, failed, partial, remaining,
          error: `Cancelled ${cancelledCount} and declined ${declinedCount} events; ${failed} could not be changed${partial ? ` and at least ${remaining} were not reached in time` : ''}`,
        };
      }
      return { success: true, cancelledCount, declinedCount, skippedOrganized, partial, remaining };
    } catch (error: any) {
      if (isNoCalendarError(error)) {
        // No calendar yet (a new account), so no events to cancel.
        logger.info('No Google Calendar for this account: nothing to cancel', { userEmail });
        return { success: true, cancelledCount: 0, declinedCount: 0, noCalendar: true };
      }
      logger.error('Failed to cancel future calendar events', {
        userEmail,
        error: error.message
      });
      return { success: false, error: error.message };
    }
  }
}

export const googleWorkspaceService = new GoogleWorkspaceService();