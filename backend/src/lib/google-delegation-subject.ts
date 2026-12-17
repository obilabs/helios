/**
 * Who Helios acts as in Google Workspace (the domain-wide delegation subject).
 *
 * The subject comes from the organization's stored settings: the admin email
 * saved with the service account (`gw_credentials.admin_email`). A route that
 * lets the caller name an address (the proxy's `X-Impersonate-User`, the
 * connection test's `adminEmail`, the mailbox of a mail delegation) may use it
 * only when the address is in one of this workspace's verified domains.
 *
 * The admin-subject routes outside the proxy take their subject from
 * `delegationSubject` below. Routes that act as one person (email settings,
 * signatures, offboarding, Drive transfer, mail search) take the address from
 * Helios' own rows for the organization, not from the request.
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
 * The list is the stored primary plus the domains Google reports as verified
 * for the bound workspace, read with that workspace's own credentials. Nothing
 * else is a source, so a rebind to another workspace cannot inherit the old
 * one's domains: the live list comes from the new binding, and the cache entry
 * is dropped when the binding is saved or removed
 * (`forgetAllowedImpersonationDomains`). On a live-lookup failure only the
 * primary is allowed: fail-CLOSED, never fail-open.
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

  // The live tenant domain list: every domain it returns is inside this
  // customer's tenant. Google marks a domain that is added but not yet
  // verified with verified:false; only verified ones count.
  try {
    const live = await googleWorkspaceService.listGoogleWorkspaceDomains(organizationId);
    if (live?.success && Array.isArray(live.domains)) {
      for (const d of live.domains as Array<{ domainName?: string; verified?: boolean }>) {
        const name = (d?.domainName || '').toLowerCase();
        if (name && d?.verified === true) domains.add(name);
      }
    }
  } catch {
    logger.warn('Impersonation-domain live lookup failed; using the primary domain only', {
      organizationId,
    });
  }

  impersonationDomainCache.set(cacheKey, { domains, expires: now + IMPERSONATION_DOMAIN_TTL_MS });
  return domains;
}

/** Drop an organization's cached allow-list (its Google binding was saved or removed). */
export function forgetAllowedImpersonationDomains(organizationId: string): void {
  for (const key of impersonationDomainCache.keys()) {
    if (key.startsWith(`${organizationId}::`)) impersonationDomainCache.delete(key);
  }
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
 * admin email. A `requested` address other than the stored one is used only
 * when it is in one of this workspace's verified domains; otherwise the answer
 * is a refusal and no token should be minted. Setup always stores both the
 * admin email and the domain, so a row missing either is not configured.
 */
export async function delegationSubject(
  organizationId: string,
  requested?: string | null
): Promise<SubjectDecision> {
  const stored = await storedDelegationSettings(organizationId);
  if (!stored || !stored.adminEmail || !stored.domain) {
    return { refusal: { status: 409, code: 'not_configured', message: 'Google Workspace is not configured for this organization.' } };
  }
  const { adminEmail: configured, domain } = stored;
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
