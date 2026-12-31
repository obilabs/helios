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
 * `delegationSubject` below. Every client that acts as one person (email
 * settings, delegates, signatures, offboarding, Drive transfer and audit, mail
 * search, calendar clean-up) is built by `userClient` below, which applies
 * the same domain check before any token is minted. The address may come from
 * a Helios row an editor can change, so the row alone is not trusted.
 */
import { JWT } from 'google-auth-library';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';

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
const impersonationDomainCache = new Map<string, WorkspaceDomains & { expires: number }>();
const IMPERSONATION_DOMAIN_TTL_MS = 10 * 60 * 1000;
/** A failed live lookup is kept only briefly, so one Google error does not refuse secondary domains for long. */
const IMPERSONATION_DOMAIN_FAILURE_TTL_MS = 30 * 1000;
/**
 * Bumped by `forgetAllowedImpersonationDomains`. A lookup that started before
 * the binding changed does not write its (old workspace's) list to the cache.
 */
const bindingGeneration = new Map<string, number>();

export async function getAllowedImpersonationDomains(
  organizationId: string,
  primaryDomain: string
): Promise<Set<string>> {
  return (await workspaceDomains(organizationId, primaryDomain)).domains;
}

interface WorkspaceDomains {
  /** The allow-list: the stored primary and the verified domains. */
  domains: Set<string>;
  /** Every domain Google lists for the workspace, unverified ones and domain aliases too; null when it did not answer. */
  listed: Set<string> | null;
}

async function workspaceDomains(organizationId: string, primaryDomain: string): Promise<WorkspaceDomains> {
  const primary = (primaryDomain || '').toLowerCase();
  const cacheKey = `${organizationId}::${primary}`;
  const now = Date.now();
  const cached = impersonationDomainCache.get(cacheKey);
  if (cached && cached.expires > now) return cached;
  const generation = bindingGeneration.get(organizationId) ?? 0;

  // The stored primary is always allowed: only admin:full writes it, and that
  // person can rebind the organization to any workspace anyway.
  const domains = new Set<string>();
  if (primary) domains.add(primary);

  // The live tenant domain list: every domain it returns is inside this
  // customer's tenant. Google marks a domain that is added but not yet
  // verified with verified:false; only verified ones count.
  let liveOk = false;
  const listed = new Set<string>();
  try {
    // Loaded here, not at the top: the Google service builds its per-person
    // clients with `userClient` below, so a top-level import would be a cycle.
    const { googleWorkspaceService } = await import('../services/google-workspace.service.js');
    const live = await googleWorkspaceService.listGoogleWorkspaceDomains(organizationId);
    if (live?.success && Array.isArray(live.domains)) {
      liveOk = true;
      for (const d of live.domains as Array<{ domainName?: string; verified?: boolean; domainAliases?: Array<{ domainAliasName?: string }> }>) {
        const name = (d?.domainName || '').toLowerCase();
        if (name && d?.verified === true) domains.add(name);
        for (const each of [name, ...(d?.domainAliases ?? []).map((alias) => (alias?.domainAliasName || '').toLowerCase())]) if (each) listed.add(each);
      }
    }
  } catch {
    liveOk = false;
  }
  if (!liveOk) {
    logger.warn('Workspace domain lookup failed; allowing the primary domain only for now', { organizationId });
  }

  if ((bindingGeneration.get(organizationId) ?? 0) === generation) {
    const ttl = liveOk ? IMPERSONATION_DOMAIN_TTL_MS : IMPERSONATION_DOMAIN_FAILURE_TTL_MS;
    impersonationDomainCache.set(cacheKey, { domains, listed: liveOk ? listed : null, expires: now + ttl });
  }
  return { domains, listed: liveOk ? listed : null };
}

/** Drop an organization's cached allow-list (its Google binding was saved or removed). */
export function forgetAllowedImpersonationDomains(organizationId: string): void {
  bindingGeneration.set(organizationId, (bindingGeneration.get(organizationId) ?? 0) + 1);
  for (const key of impersonationDomainCache.keys()) {
    if (key.startsWith(`${organizationId}::`)) impersonationDomainCache.delete(key);
  }
}

/** Test-only: clear the impersonation-domain allow-list cache between cases. */
export function __resetImpersonationDomainCache(): void {
  impersonationDomainCache.clear();
  bindingGeneration.clear();
}

/** The domain of an address with exactly one `@` and something on each side; otherwise null. */
function addressDomain(address: string): string | null {
  const parts = String(address ?? '').trim().split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return parts[1].toLowerCase();
}

/**
 * Whether `address` belongs to one of this workspace's verified domains. A
 * malformed address (no domain, or more than one `@`) or an empty allow-list
 * is a no.
 */
export async function inWorkspaceDomains(
  organizationId: string | undefined,
  primaryDomain: string,
  address: string
): Promise<boolean> {
  const domain = addressDomain(address);
  if (!domain) return false;
  const allowed = organizationId
    ? await getAllowedImpersonationDomains(organizationId, primaryDomain || '')
    : new Set<string>([(primaryDomain || '').toLowerCase()].filter(Boolean));
  return allowed.size > 0 && allowed.has(domain);
}

/**
 * Whether `address` is certainly someone else's: Google gave this workspace's
 * domains and the address is in none of them. False when that is not known,
 * and for the test domain every workspace has.
 */
export async function isOutsideWorkspace(organizationId: string | undefined, primaryDomain: string, address: string): Promise<boolean> {
  const domain = addressDomain(address);
  if (!domain || !organizationId || domain.endsWith('.test-google-a.com')) return false;
  const { domains, listed } = await workspaceDomains(organizationId, primaryDomain || '');
  return listed !== null && !listed.has(domain) && !domains.has(domain);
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

const OUTSIDE_WORKSPACE = 'The address must belong to one of this organization\'s verified Workspace domains.';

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
        message: OUTSIDE_WORKSPACE,
      },
    };
  }
  return { subject: asked, domain };
}

/**
 * The subject for acting as one person: `delegationSubject` for that address,
 * except that an empty or malformed address is refused instead of meaning
 * "the stored admin".
 */
export async function personSubject(organizationId: string, address: string | null | undefined): Promise<SubjectDecision> {
  if (!addressDomain(address ?? '')) {
    return { refusal: { status: 403, code: 'impersonation_refused', message: OUTSIDE_WORKSPACE } };
  }
  return delegationSubject(organizationId, address);
}

/** Raised by `userClient` instead of building a client; nothing was sent to Google. */
export class GoogleSubjectRefused extends Error {
  readonly status: 403 | 409;
  readonly code: SubjectRefusal['code'];
  constructor(refusal: SubjectRefusal) {
    super(refusal.message);
    this.name = 'GoogleSubjectRefused';
    this.status = refusal.status;
    this.code = refusal.code;
  }
}

/**
 * A domain-wide delegation client that acts as `userEmail`, for the given
 * scopes. The address must be in one of this workspace's verified domains
 * (or be the stored admin); otherwise this throws `GoogleSubjectRefused`
 * and no token is minted. Every per-person Google client is built here.
 */
export async function userClient(
  organizationId: string,
  credentials: { client_email: string; private_key: string },
  userEmail: string,
  scopes: string[]
): Promise<JWT> {
  const who = await personSubject(organizationId, userEmail);
  if (who.refusal) throw new GoogleSubjectRefused(who.refusal);
  return new JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes,
    subject: who.subject,
  });
}
