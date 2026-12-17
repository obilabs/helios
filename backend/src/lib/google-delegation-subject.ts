/**
 * Who Helios acts as in Google Workspace (the domain-wide delegation subject).
 *
 * The subject comes from the organization's stored settings: the admin email
 * saved with the service account (`gw_credentials.admin_email`). A route that
 * lets the caller name an address (the proxy's `X-Impersonate-User`, the
 * connection test's `adminEmail`) may use it only when the address is in one
 * of this workspace's verified domains. Every Google route that builds a
 * token outside the proxy takes its subject from `delegationSubject` below.
 */
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';

/**
 * Allowed impersonation domains per org, cached briefly.
 *
 * The cross-domain guard must permit EVERY verified domain of the bound
 * workspace — not just the single primary stored in gw_credentials.domain — so
 * that a user on a SECONDARY/alias domain (e.g. a workspace whose primary is
 * foo.com but which also owns example.org) can be impersonated. It must still
 * REFUSE any address outside the tenant.
 *
 * The cache key includes the primary domain, so a rebind that changes the bound
 * workspace (new primary) uses a fresh key automatically — no stale allow-list
 * survives a rebind. On any live-lookup failure we fall back to the known-good
 * set (primary + Helios-tracked verified domains): fail-CLOSED, never fail-open.
 */
const impersonationDomainCache = new Map<string, { domains: Set<string>; expires: number }>();
const IMPERSONATION_DOMAIN_TTL_MS = 10 * 60 * 1000;

export async function getAllowedImpersonationDomains(
  organizationId: string,
  primaryDomain: string
): Promise<Set<string>> {
  const primary = (primaryDomain || '').toLowerCase();
  const cacheKey = `${organizationId}::${primary}`;
  const now = Date.now();
  const cached = impersonationDomainCache.get(cacheKey);
  if (cached && cached.expires > now) return cached.domains;

  const domains = new Set<string>();
  if (primary) domains.add(primary);

  // 1) Domains Helios already tracks as verified (DB-only, fast).
  try {
    const r = await db.query(
      `SELECT LOWER(domain) AS domain FROM organization_domains
        WHERE organization_id = $1 AND verification_status = 'verified'`,
      [organizationId]
    );
    for (const row of r.rows) if (row.domain) domains.add(row.domain);
  } catch {
    // organization_domains is optional/may be empty — ignore and rely on 2.
  }

  // 2) Authoritative live tenant domain list (covers secondary/alias domains
  //    not yet mirrored into organization_domains). Every domain it returns is
  //    inside this customer's tenant, so allowing them is correct + secure.
  try {
    const live = await googleWorkspaceService.listGoogleWorkspaceDomains(organizationId);
    if (live?.success && Array.isArray(live.domains)) {
      for (const d of live.domains as Array<{ domainName?: string; verified?: boolean }>) {
        const name = (d?.domainName || '').toLowerCase();
        // Google marks unverified domains verified:false — do not trust those.
        if (name && d?.verified !== false) domains.add(name);
      }
    }
  } catch (e) {
    logger.warn('Impersonation-domain live lookup failed; using tracked domains only', {
      organizationId,
      errorType: (e as Error)?.name ?? 'unknown',
    });
  }

  impersonationDomainCache.set(cacheKey, { domains, expires: now + IMPERSONATION_DOMAIN_TTL_MS });
  return domains;
}

/** Test-only: clear the impersonation-domain allow-list cache between cases. */
export function __resetImpersonationDomainCache(): void {
  impersonationDomainCache.clear();
}

/**
 * Whether `address` belongs to one of this workspace's verified domains. A
 * malformed address (no domain) or an empty allow-list is a no.
 */
export async function inWorkspaceDomains(
  organizationId: string | undefined,
  primaryDomain: string,
  address: string
): Promise<boolean> {
  const domain = address.includes('@') ? address.split('@').pop()!.toLowerCase() : null;
  if (!domain) return false;
  const allowed = organizationId
    ? await getAllowedImpersonationDomains(organizationId, primaryDomain || '')
    : new Set<string>([(primaryDomain || '').toLowerCase()].filter(Boolean));
  return allowed.size > 0 && allowed.has(domain);
}

/** The admin email and domain saved with the organization's service account. */
export async function storedDelegationSettings(
  organizationId: string
): Promise<{ adminEmail: string | null; domain: string | null } | null> {
  const r = await db.query(
    'SELECT admin_email, domain FROM gw_credentials WHERE organization_id = $1',
    [organizationId]
  );
  const row = r.rows[0];
  if (!row) return null;
  return { adminEmail: row.admin_email || null, domain: row.domain || null };
}

export interface SubjectRefusal {
  status: 403 | 409;
  code: 'impersonation_refused' | 'not_configured';
  message: string;
}

/** Either the subject (and the workspace's primary domain) or why there is none. */
export type SubjectDecision =
  | { subject: string; domain: string; refusal?: undefined }
  | { refusal: SubjectRefusal; subject?: undefined; domain?: undefined };

/**
 * The subject to mint a token as. With no `requested` address it is the stored
 * admin email (or `admin@<stored domain>` when none was saved). A `requested`
 * address other than the stored one is used only when it is in one of this
 * workspace's verified domains; otherwise the answer is a refusal and no token
 * should be minted.
 */
export async function delegationSubject(
  organizationId: string,
  requested?: string | null
): Promise<SubjectDecision> {
  const stored = await storedDelegationSettings(organizationId);
  if (!stored || (!stored.adminEmail && !stored.domain)) {
    return { refusal: { status: 409, code: 'not_configured', message: 'Google Workspace is not configured for this organization.' } };
  }
  const domain = stored.domain || stored.adminEmail!.split('@').pop()!;
  const configured = stored.adminEmail || `admin@${domain}`;
  const asked = typeof requested === 'string' ? requested.trim() : '';
  if (!asked || asked.toLowerCase() === configured.toLowerCase()) {
    return { subject: configured, domain };
  }
  if (!(await inWorkspaceDomains(organizationId, domain, asked))) {
    logger.warn('Delegation subject outside the workspace refused', { organizationId });
    return {
      refusal: {
        status: 403,
        code: 'impersonation_refused',
        message: 'The address must belong to one of this organization\'s verified Workspace domains.',
      },
    };
  }
  return { subject: asked, domain };
}
