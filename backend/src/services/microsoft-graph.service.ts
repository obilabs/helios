import {
  Client,
  AuthenticationHandler,
  HTTPMessageHandler,
} from '@microsoft/microsoft-graph-client';
import { ClientSecretCredential } from '@azure/identity';
import { TokenCredentialAuthenticationProvider } from '@microsoft/microsoft-graph-client/authProviders/azureTokenCredentials/index.js';
import { logger } from '../utils/logger.js';
import { db } from '../database/connection.js';
import { encryptionService } from './encryption.service.js';
import { MICROSOFT_RESTORE_PERMISSION } from '../config/microsoft-permissions.js';
import type { MicrosoftAccountId } from '../lib/vendor-account.js';
// Fetch-level record/replay seam for the Graph SDK path. INERT in production
// (OFF mode is a straight passthrough); tests opt in via useGraphReplay() and
// HELIOS_GRAPH_RECORD=1 captures sanitized fixtures. See testing/graph-replay.ts.
import { GraphRecordReplayHandler } from '../testing/graph-replay.js';
// Graph's own field names for a user, a group and a licence live in the mapper only.
import {
  GRAPH_ACCOUNT_NAMES_SELECT,
  GRAPH_GROUP_SELECT,
  GRAPH_USER_SELECT,
  fromGraphAccountNames,
  fromGraphOrganization,
  graphAddressFilter,
  toGraphGroupChanges,
  toGraphNewGroup,
  toGraphNewUser,
  toGraphUserChanges,
  type MicrosoftAccountNames,
  type MicrosoftAddressHolder,
  type GraphGroup,
  type GraphLicense,
  type GraphUser,
  type MicrosoftGroupChanges,
  type MicrosoftUserChanges,
  type NewMicrosoftGroup,
  type NewMicrosoftUser,
} from '../lib/microsoft-graph-user.js';

/**
 * Microsoft 365 credentials structure
 */
export interface MicrosoftCredentials {
  /** Microsoft's Directory (tenant) ID. */
  microsoftTenantId: string;
  clientId: string;
  clientSecret: string;
}

/**
 * Connection test result
 */
export interface ConnectionTestResult {
  success: boolean;
  message: string;
  details?: {
    microsoft_tenant_id: string;
    display_name?: string;
    /** The optional permissions this app was not given. Left out when Helios cannot tell. */
    missing_permissions?: string[];
  };
  error?: string;
}

/**
 * SKU friendly name mapping
 */
const SKU_FRIENDLY_NAMES: Record<string, string> = {
  'ENTERPRISEPREMIUM': 'Microsoft 365 E5',
  'ENTERPRISEPACK': 'Microsoft 365 E3',
  'SPE_E5': 'Microsoft 365 E5',
  'SPE_E3': 'Microsoft 365 E3',
  'BUSINESS_PREMIUM': 'Microsoft 365 Business Premium',
  'BUSINESS_BASIC': 'Microsoft 365 Business Basic',
  'EXCHANGESTANDARD': 'Exchange Online (Plan 1)',
  'EXCHANGEENTERPRISE': 'Exchange Online (Plan 2)',
  'POWER_BI_PRO': 'Power BI Pro',
  'POWER_BI_STANDARD': 'Power BI (free)',
  'TEAMS_EXPLORATORY': 'Microsoft Teams Exploratory',
  'FLOW_FREE': 'Power Automate Free',
  'POWERAPPS_VIRAL': 'PowerApps (free)',
  'AAD_PREMIUM': 'Azure AD Premium P1',
  'AAD_PREMIUM_P2': 'Azure AD Premium P2',
  'EMS': 'Enterprise Mobility + Security E3',
  'EMSPREMIUM': 'Enterprise Mobility + Security E5',
  'PROJECTPREMIUM': 'Project Plan 5',
  'VISIOCLIENT': 'Visio Plan 2',
  'WINDOWS_STORE': 'Windows Store for Business',
  'DEFENDER_ENDPOINT_P1': 'Microsoft Defender for Endpoint P1',
  'DEFENDER_ENDPOINT_P2': 'Microsoft Defender for Endpoint P2',
};

/**
 * Microsoft Graph API Service
 * Handles all interactions with Microsoft Graph API for Entra ID integration
 */
/** A tenant domain as reported by GET /organization?$select=verifiedDomains. */
export interface VerifiedDomain {
  name: string;
  isDefault: boolean;
  isVerified: boolean;
  authenticationType: 'Managed' | 'Federated';
}

/**
 * Pick the domain for a NEW cloud user's userPrincipalName.
 *   1. the email's own domain, if it is verified AND managed;
 *   2. otherwise the tenant default domain, if managed;
 *   3. otherwise the first managed domain;
 *   4. otherwise the email's own domain (Graph will reject; the error surfaces).
 * Returns the reason when the email domain was NOT used so callers can tell the admin.
 */
export function chooseUpnDomain(
  emailDomain: string,
  domains: VerifiedDomain[],
): { domain: string; reason: string | null } {
  const wanted = (emailDomain || '').toLowerCase();
  const verified = domains.filter((d) => d.isVerified);
  const own = verified.find((d) => d.name === wanted);
  if (own && own.authenticationType === 'Managed') return { domain: wanted, reason: null };
  const managed = verified.filter((d) => d.authenticationType === 'Managed');
  const fallback = managed.find((d) => d.isDefault) || managed[0];
  if (fallback) {
    const reason = own
      ? `${wanted} is a federated domain (cloud users need a SourceAnchor); created on ${fallback.name} instead`
      : `${wanted} is not a verified domain of this tenant; created on ${fallback.name} instead`;
    return { domain: fallback.name, reason };
  }
  return { domain: wanted, reason: null };
}

export interface ReplicationRetryOptions {
  /** Attempts in total (default 6). */
  attempts?: number;
  /** Delay between attempts in ms (default 3000). */
  delayMs?: number;
}

/** Graph's message when a just-patched usageLocation has not replicated yet. */
export const USAGE_LOCATION_REPLICATION_RE = /invalid usage location/i;

/**
 * Retry `fn` while its error matches `retryOn` — Entra replication lag makes a
 * freshly written property (or a freshly created object) invisible for a few
 * seconds. Any other error is rethrown immediately.
 */
export async function withReplicationRetry<T>(
  fn: () => Promise<T>,
  retryOn: RegExp,
  opts: ReplicationRetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 6);
  const delayMs = opts.delayMs ?? 3000;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message ?? err?.body ?? err ?? '');
      if (!retryOn.test(msg) || attempt === attempts) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

export class MicrosoftGraphService {
  private graphClient: Client | null = null;
  private credentials: MicrosoftCredentials | null = null;

  /**
   * Create a Graph client with the provided credentials
   */
  private createClient(credentials: MicrosoftCredentials): Client {
    const credential = new ClientSecretCredential(
      credentials.microsoftTenantId,
      credentials.clientId,
      credentials.clientSecret
    );

    const authProvider = new TokenCredentialAuthenticationProvider(credential, {
      scopes: ['https://graph.microsoft.com/.default'],
    });

    // Build the middleware chain EXPLICITLY so the record/replay handler sits
    // between auth and the terminal HTTP handler. In production this is a
    // passthrough (GraphRecordReplayHandler is OFF), so behavior is unchanged.
    return Client.initWithMiddleware({
      middleware: [
        new AuthenticationHandler(authProvider),
        new GraphRecordReplayHandler(),
        new HTTPMessageHandler(),
      ],
    });
  }

  /**
   * Initialize service with credentials from database
   */
  async initialize(organizationId: string): Promise<boolean> {
    try {
      const result = await db.query(
        `SELECT microsoft_tenant_id, client_id, client_secret_encrypted
         FROM ms_credentials
         WHERE organization_id = $1 AND is_active = true`,
        [organizationId]
      );

      if (result.rows.length === 0) {
        logger.warn('No Microsoft credentials found for organization', { organizationId });
        return false;
      }

      const row = result.rows[0];
      const clientSecret = await encryptionService.decrypt(row.client_secret_encrypted);

      this.credentials = {
        microsoftTenantId: row.microsoft_tenant_id,
        clientId: row.client_id,
        clientSecret,
      };

      this.graphClient = this.createClient(this.credentials);
      return true;
    } catch (error: any) {
      logger.error('Failed to initialize Microsoft Graph service', { error: error.message });
      return false;
    }
  }

  /**
   * Test connection with provided credentials
   */
  async testConnection(credentials: MicrosoftCredentials): Promise<ConnectionTestResult> {
    try {
      const client = this.createClient(credentials);

      // Test by fetching organization info
      const org = await client.api('/organization').select('id,displayName').get();

      // Read one user and one group to verify permissions. These are probes,
      // not counts, so no count is reported.
      await client.api('/users').top(1).select('id').get();
      await client.api('/groups').top(1).select('id').get();

      const granted = await this.grantedPermissions(credentials);
      return {
        success: true,
        message: 'Successfully connected to Microsoft 365',
        details: {
          microsoft_tenant_id: credentials.microsoftTenantId,
          display_name: fromGraphOrganization(org.value?.[0]).display_name || 'Unknown',
          ...(granted && { missing_permissions: [MICROSOFT_RESTORE_PERMISSION].filter((permission) => !granted.includes(permission)) }),
        },
      };
    } catch (error: any) {
      logger.error('Microsoft connection test failed', { error: error.message });

      let errorMessage = 'Failed to connect to Microsoft 365';
      if (error.message?.includes('invalid_client')) {
        errorMessage = 'Invalid client credentials. Please verify your Client ID and Client Secret.';
      } else if (error.message?.includes('tenant')) {
        errorMessage = 'Invalid Tenant ID. Please verify your Azure AD tenant.';
      } else if (error.message?.includes('unauthorized') || error.message?.includes('403')) {
        errorMessage = 'Insufficient permissions. Please ensure the app has User.Read.All and Group.Read.All permissions with admin consent.';
      } else if (error.message?.includes('AADSTS')) {
        errorMessage = `Azure AD error: ${error.message}`;
      }

      return {
        success: false,
        message: errorMessage,
        error: error.message,
      };
    }
  }

  /** The application permissions in the token Microsoft gives this app; null when they cannot be read. */
  private async grantedPermissions(credentials: MicrosoftCredentials): Promise<string[] | null> {
    try {
      const { token } = await new ClientSecretCredential(credentials.microsoftTenantId, credentials.clientId, credentials.clientSecret)
        .getToken('https://graph.microsoft.com/.default');
      const { roles } = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
      return Array.isArray(roles) ? roles.map(String) : null;
    } catch {
      return null;
    }
  }

  /**
   * Store Microsoft credentials for an organization
   */
  async storeCredentials(
    organizationId: string,
    credentials: MicrosoftCredentials,
    userId?: string
  ): Promise<{ success: boolean; message: string }> {
    try {
      // Encrypt the client secret
      const encryptedSecret = await encryptionService.encrypt(credentials.clientSecret);

      // Upsert credentials
      await db.query(
        `INSERT INTO ms_credentials (organization_id, microsoft_tenant_id, client_id, client_secret_encrypted, created_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (organization_id)
         DO UPDATE SET
           microsoft_tenant_id = $2,
           client_id = $3,
           client_secret_encrypted = $4,
           is_active = true,
           updated_at = NOW()`,
        [organizationId, credentials.microsoftTenantId, credentials.clientId, encryptedSecret, userId]
      );

      // Initialize the client
      this.credentials = credentials;
      this.graphClient = this.createClient(credentials);

      return { success: true, message: 'Microsoft 365 credentials saved successfully' };
    } catch (error: any) {
      logger.error('Failed to store Microsoft credentials', { error: error.message });
      return { success: false, message: 'Failed to save credentials: ' + error.message };
    }
  }

  /**
   * Remove Microsoft credentials
   */
  async removeCredentials(organizationId: string): Promise<{ success: boolean; message: string }> {
    try {
      await db.query(
        `UPDATE ms_credentials SET is_active = false, updated_at = NOW() WHERE organization_id = $1`,
        [organizationId]
      );

      this.graphClient = null;
      this.credentials = null;

      return { success: true, message: 'Microsoft 365 disconnected successfully' };
    } catch (error: any) {
      logger.error('Failed to remove Microsoft credentials', { error: error.message });
      return { success: false, message: 'Failed to disconnect: ' + error.message };
    }
  }

  /**
   * Get all users from Entra ID
   */
  async listUsers(): Promise<GraphUser[]> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    const users: GraphUser[] = [];
    let nextLink: string | undefined = undefined;

    do {
      const response = nextLink
        ? await this.graphClient.api(nextLink).get()
        : await this.graphClient
            .api('/users')
            .select(GRAPH_USER_SELECT)
            .top(100)
            .get();

      users.push(...(response.value || []));
      nextLink = response['@odata.nextLink'];
    } while (nextLink);

    return users;
  }

  /**
   * What a user's mailbox is for (user, shared, room, equipment, ...), from
   * mailboxSettings.userPurpose. Needs the MailboxSettings.Read application permission,
   * which is optional: without it Graph answers 403 and the caller stops asking.
   * An account with no mailbox answers 404; that is "no answer", not an error.
   */
  async getMailboxPurpose(userId: string): Promise<{ purpose: string | null; notPermitted: boolean }> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }
    try {
      const res = await this.graphClient.api(`/users/${userId}/mailboxSettings/userPurpose`).get();
      return { purpose: typeof res?.value === 'string' ? res.value : null, notPermitted: false };
    } catch (error: any) {
      if (error.statusCode === 403 || error.statusCode === 401) return { purpose: null, notPermitted: true };
      return { purpose: null, notPermitted: false };
    }
  }

  /**
   * The names of the account with this id: its sign-in name, mail and proxy
   * addresses. Null when Microsoft has no such account.
   */
  async readAccount(id: MicrosoftAccountId): Promise<MicrosoftAccountNames | null> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }
    try {
      return fromGraphAccountNames(await this.graphClient
        .api(`/users/${id}`)
        .select(GRAPH_ACCOUNT_NAMES_SELECT)
        .get());
    } catch (error: any) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  /**
   * When the account with this id was deleted, for as long as Microsoft keeps it
   * (30 days). Null when it has no deleted account with this id.
   */
  async readDeletedAccount(id: MicrosoftAccountId): Promise<{ deleted_at: string | null } | null> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }
    try {
      const found = await this.graphClient.api(`/directory/deletedItems/${id}`).get();
      return { deleted_at: found?.deletedDateTime ?? null };
    } catch (error: any) {
      if (error.statusCode === 404) return null;
      throw error;
    }
  }

  /** Brings back a deleted account under its own id. Needs MICROSOFT_RESTORE_PERMISSION. */
  async restoreDeletedAccount(id: MicrosoftAccountId): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }
    await this.graphClient.api(`/directory/deletedItems/${id}/restore`).post({});
  }

  /** Every account and group of the tenant that has this address now, as a sign-in name, its mail or another address. */
  async addressHolders(address: string): Promise<MicrosoftAddressHolder[]> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }
    const holders: MicrosoftAddressHolder[] = [];
    for (const kind of ['user', 'group'] as const) {
      const found = await this.graphClient.api(`/${kind}s`).filter(graphAddressFilter(kind, address)).select('id,displayName').get();
      for (const item of (found?.value ?? []) as Array<{ id: string; displayName?: string | null }>) {
        holders.push({ kind, id: item.id, display_name: item.displayName ?? null });
      }
    }
    return holders;
  }

  /**
   * Create a new user in Entra ID
   */
  async createUser(user: NewMicrosoftUser): Promise<GraphUser> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    return await this.graphClient.api('/users').post(toGraphNewUser(user));
  }

  /**
   * List the tenant's verified domains (with the default flagged) — needed to
   * build a valid userPrincipalName when creating an M365 user.
   */
  async getVerifiedDomains(): Promise<VerifiedDomain[]> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }
    const res = await this.graphClient.api('/organization').select('verifiedDomains').get();
    const org = res?.value?.[0];
    const domains = org?.verifiedDomains || [];
    return domains.map((d: any) => ({
      name: String(d.name || '').toLowerCase(),
      isDefault: !!d.isDefault,
      isVerified: d.isVerified !== false,
      // Graph reports 'Managed' or 'Federated'. A FEDERATED domain cannot take a
      // cloud-created user ("SourceAnchor is a required property for creation of
      // a federated user") — recorded live 2026-09-07.
      authenticationType: d.authenticationType === 'Federated' ? 'Federated' : 'Managed',
    }));
  }

  /**
   * The tenant's ISO country code (countryLetterCode), used to set a user's
   * usageLocation — a prerequisite for assignLicense (Graph rejects license
   * assignment for a user with no usageLocation). Returns null if unavailable.
   */
  async getTenantCountry(): Promise<string | null> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }
    const res = await this.graphClient.api('/organization').select('countryLetterCode').get();
    return res?.value?.[0]?.countryLetterCode || null;
  }

  /**
   * Update a user in Entra ID
   */
  async updateUser(userId: string, changes: MicrosoftUserChanges): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/users/${userId}`).patch(toGraphUserChanges(changes));
  }

  /**
   * Upsert a user's custom properties into a stable OPEN EXTENSION. Graph has no
   * native fields for pronouns / certifications / professional designations, so
   * Helios stores them under a reverse-DNS open extension. POST creates it; if it
   * already exists (409) fall back to PATCH the same extension.
   */
  async upsertUserOpenExtension(
    userId: string,
    props: Record<string, unknown>,
    extensionName = 'com.obilabs.helios',
  ): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }
    try {
      await this.graphClient.api(`/users/${userId}/extensions`).post({
        '@odata.type': 'microsoft.graph.openTypeExtension',
        extensionName,
        ...props,
      });
    } catch (err: any) {
      const status = err?.statusCode ?? err?.status;
      if (status === 409 || /exist/i.test(err?.message || '')) {
        // Already present — PATCH the existing extension (no @odata.type needed).
        await this.graphClient.api(`/users/${userId}/extensions/${extensionName}`).patch({ ...props });
      } else {
        throw err;
      }
    }
  }

  /**
   * Disable a user account
   */
  async disableUser(userId: string): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/users/${userId}`).patch({
      accountEnabled: false,
    });
  }

  /**
   * Enable a user account
   */
  async enableUser(userId: string): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/users/${userId}`).patch({
      accountEnabled: true,
    });
  }

  /**
   * Delete a user from Entra ID
   */
  async deleteUser(userId: string): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/users/${userId}`).delete();
  }

  /**
   * Get all groups
   */
  async listGroups(): Promise<GraphGroup[]> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    const groups: GraphGroup[] = [];
    let nextLink: string | undefined = undefined;

    do {
      const response = nextLink
        ? await this.graphClient.api(nextLink).get()
        : await this.graphClient
            .api('/groups')
            .select(GRAPH_GROUP_SELECT)
            .top(100)
            .get();

      groups.push(...(response.value || []));
      nextLink = response['@odata.nextLink'];
    } while (nextLink);

    return groups;
  }

  /**
   * Get a single group by ID
   */
  async getGroup(groupId: string): Promise<GraphGroup | null> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    try {
      return await this.graphClient
        .api(`/groups/${groupId}`)
        .select(GRAPH_GROUP_SELECT)
        .get();
    } catch (error: any) {
      if (error.statusCode === 404) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Get group members
   */
  async getGroupMembers(groupId: string): Promise<GraphUser[]> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    const members: GraphUser[] = [];
    let nextLink: string | undefined = undefined;

    do {
      const response = nextLink
        ? await this.graphClient.api(nextLink).get()
        : await this.graphClient
            .api(`/groups/${groupId}/members`)
            .select('id,userPrincipalName,displayName,mail')
            .top(100)
            .get();

      // Filter to only users (not nested groups)
      const userMembers = (response.value || []).filter(
        (m: any) => m['@odata.type'] === '#microsoft.graph.user'
      );
      members.push(...userMembers);
      nextLink = response['@odata.nextLink'];
    } while (nextLink);

    return members;
  }

  /**
   * Create a security group
   */
  async createGroup(group: NewMicrosoftGroup): Promise<GraphGroup> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    return await this.graphClient.api('/groups').post(toGraphNewGroup(group));
  }

  /**
   * Update a group's name, description or mail nickname.
   * PATCH /groups/{id} returns 204 No Content.
   */
  async updateGroup(
    groupId: string,
    changes: MicrosoftGroupChanges,
  ): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/groups/${groupId}`).patch(toGraphGroupChanges(changes));
  }

  /**
   * Delete a group
   */
  async deleteGroup(groupId: string): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/groups/${groupId}`).delete();
  }

  /**
   * Add a member to a group
   */
  async addGroupMember(groupId: string, userId: string): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/groups/${groupId}/members/$ref`).post({
      '@odata.id': `https://graph.microsoft.com/v1.0/directoryObjects/${userId}`,
    });
  }

  /**
   * Remove a member from a group
   */
  async removeGroupMember(groupId: string, userId: string): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/groups/${groupId}/members/${userId}/$ref`).delete();
  }

  /**
   * Get available licenses (subscribed SKUs)
   */
  async getSubscribedSkus(): Promise<GraphLicense[]> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    const response = await this.graphClient.api('/subscribedSkus').get();
    return response.value || [];
  }

  /**
   * Get friendly name for a SKU
   */
  getSkuFriendlyName(skuPartNumber: string): string {
    return SKU_FRIENDLY_NAMES[skuPartNumber] || skuPartNumber;
  }

  /**
   * Get user's assigned licenses
   */
  async getUserLicenses(userId: string): Promise<any[]> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    const response = await this.graphClient.api(`/users/${userId}/licenseDetails`).get();
    return response.value || [];
  }

  /**
   * Assign licenses to a user
   */
  async assignLicense(userId: string, skuIds: string[], retry: ReplicationRetryOptions = {}): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }
    // A usageLocation PATCH issued moments earlier may not have replicated yet;
    // Graph then rejects with "invalid usage location" (recorded live 2026-09-07).
    await withReplicationRetry(
      () => this.graphClient!.api(`/users/${userId}/assignLicense`).post({
        addLicenses: skuIds.map((skuId) => ({ skuId })),
        removeLicenses: [],
      }),
      USAGE_LOCATION_REPLICATION_RE,
      retry,
    );
  }

  /**
   * Remove licenses from a user
   */
  async removeLicense(userId: string, skuIds: string[]): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/users/${userId}/assignLicense`).post({
      addLicenses: [],
      removeLicenses: skuIds,
    });
  }

  /**
   * Get user's manager
   */
  async getUserManager(userId: string): Promise<GraphUser | null> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    try {
      return await this.graphClient.api(`/users/${userId}/manager`).get();
    } catch (error: any) {
      if (error.statusCode === 404) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Set user's manager
   */
  async setUserManager(userId: string, managerMicrosoftId: string): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/users/${userId}/manager/$ref`).put({
      '@odata.id': `https://graph.microsoft.com/v1.0/users/${managerMicrosoftId}`,
    });
  }

  /**
   * Clear a user's manager (DELETE /users/{id}/manager/$ref).
   */
  async removeUserManager(userId: string): Promise<void> {
    if (!this.graphClient) {
      throw new Error('Microsoft Graph client not initialized');
    }

    await this.graphClient.api(`/users/${userId}/manager/$ref`).delete();
  }

}

// Export singleton instance
export const microsoftGraphService = new MicrosoftGraphService();
