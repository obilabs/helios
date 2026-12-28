/**
 * The names the Google Workspace, Microsoft 365, module and licence fields had
 * before they became snake_case (old -> new). A request that uses one is
 * refused (`lib/retired-names.ts`). A saved migration plan written by an
 * earlier build is found by the same lists (`retiredPlanName`), so it is never
 * read as a plan with its choices left out.
 */
import { retiredName } from './retired-names.js';

type Names = Readonly<Record<string, string>>;

/** The body and query of every /google-workspace route. */
export const GOOGLE_WORKSPACE_NAMES: Names = {
  organizationId: 'organization_id',
  organizationName: 'organization_name',
  adminEmail: 'admin_email',
  serviceAccount: 'service_account',
  clearCredentials: 'clear_credentials',
  heliosUserId: 'person_id',
  firstName: 'first_name',
  lastName: 'last_name',
  orgUnitPath: 'org_unit_path',
  buildingId: 'building_id',
  resourceType: 'resource_type',
};

/** The body of POST /modules/google-workspace/test and /configure. */
export const MODULE_CREDENTIAL_NAMES: Names = {
  serviceAccount: 'service_account',
  adminEmail: 'admin_email',
};

/** The settings Helios keeps for the Google Workspace module (`organization_modules.config`), sent as `config` to POST /modules/:module_slug/enable. */
export const MODULE_CONFIG_NAMES: Names = {
  adminEmail: 'admin_email',
  projectId: 'project_id',
  clientEmail: 'client_email',
};

/** The body of POST /microsoft/connect and /microsoft/test. */
export const MICROSOFT_CREDENTIAL_NAMES: Names = {
  tenantId: 'microsoft_tenant_id', // vocabulary-allow: a retired name, quoted to refuse it
  tenant_id: 'microsoft_tenant_id', // vocabulary-allow: a retired name, quoted to refuse it
  clientId: 'client_id',
  clientSecret: 'client_secret',
};

/** The body of POST /microsoft/groups and PATCH /microsoft/groups/:id. */
export const MICROSOFT_GROUP_NAMES: Names = {
  displayName: 'display_name',
  mailNickname: 'mail_nickname',
  mailEnabled: 'mail_enabled',
  securityEnabled: 'security_enabled',
  groupTypes: 'group_types',
  isAssignableToRole: 'is_assignable_to_role',
};

/** The body of POST /microsoft/groups/:id/members. */
export const MICROSOFT_MEMBER_NAMES: Names = { userId: 'microsoft_account_id' };

/** The body of POST /microsoft/users/:id/licenses. */
export const MICROSOFT_LICENSE_NAMES: Names = { skuIds: 'sku_ids' };

/** The query of GET /microsoft/migration/status. */
export const MIGRATION_STATUS_NAMES: Names = { maxPages: 'max_pages' };

/** A migration plan (`plan` in PUT /microsoft/migration/plan, and the saved one). */
export const MIGRATION_PLAN_NAMES: Names = { organizationId: 'organization_id', generatedAt: 'generated_at' };

/** One entry of a migration plan's `targets`. */
export const MIGRATION_TARGET_NAMES: Names = {
  sourceMs365Id: 'source_microsoft_365_id',
  sourceUpn: 'source_upn',
  sourceEmail: 'source_email',
  sourceName: 'source_name',
  targetGoogleEmail: 'target_google_email',
  targetExists: 'target_exists',
  destinationType: 'destination_type',
  sourceMailboxPurpose: 'source_mailbox_purpose',
};

/** The first old name in a migration plan or its targets, or null. */
export function retiredPlanName(plan: unknown): string | null {
  const name = retiredName(plan, MIGRATION_PLAN_NAMES);
  if (name !== null) return name;
  const targets = (plan as { targets?: unknown } | null | undefined)?.targets;
  if (!Array.isArray(targets)) return null;
  return targets.map((t) => retiredName(t, MIGRATION_TARGET_NAMES)).find((n) => n !== null) ?? null;
}
