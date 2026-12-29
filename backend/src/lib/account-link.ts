/**
 * Setting which Google Workspace or Microsoft 365 account is a person's.
 *
 * The link decides whose account Helios changes for the person, and whose
 * Helios account a Google sign-in opens, so a new one is looked up at the
 * vendor before it is stored:
 *
 *   1. the value is the vendor's id for an account, not an address;
 *   2. the vendor has an account with that id;
 *   3. it is not the Google admin Helios connects with;
 *   4. the target rule allows every person the account's id or addresses name;
 *   5. nobody else is linked to it, and this person has no other account there;
 *   6. when the account is not plainly this person's (another address, or an
 *      address someone else has in Helios), the caller confirms it by naming
 *      its address.
 *
 * `checkAccountLink` asks and decides; `storeAccountLink` writes, and only an
 * account that is still free. The link a person already has is not checked
 * again.
 */
import { db } from '../database/connection.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { microsoftGraphService } from '../services/microsoft-graph.service.js';
import { decideTarget, targetFacts, type TargetFacts } from './account-guard.js';
import { unlinkPlatformAccount, type PlatformSource, type Queryable } from './person-store.js';
import { asGoogleAccountId, asMicrosoftAccountId, readMicrosoftAccount } from './vendor-account.js';

/** Per platform: its name, what its id looks like, and the request field that confirms an account. */
const PLATFORMS = {
  google_workspace: {
    name: 'Google Workspace', asId: asGoogleAccountId, idIs: 'a string of digits, as Google shows it for the user',
    field: 'google_workspace_id', confirmField: 'confirm_google_workspace_email',
  },
  microsoft_365: {
    name: 'Microsoft 365', asId: asMicrosoftAccountId, idIs: 'the object id Microsoft shows for the user',
    field: 'microsoft_365_id', confirmField: 'confirm_microsoft_365_email',
  },
} as const;

/** An account that passed every check: what `storeAccountLink` writes. */
export interface CheckedAccount {
  readonly source: PlatformSource;
  readonly externalId: string;
  /** The account's own address at the vendor; undefined for the link the person already has. */
  readonly email?: string;
  /** The person's present link on this platform is let go first. */
  readonly replacesLink?: boolean;
}

export interface LinkRefusal {
  ok: false;
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type LinkAnswer = { ok: true; link: CheckedAccount } | LinkRefusal;

export interface LinkRequest {
  organizationId: string;
  actorAccountId: string;
  source: PlatformSource;
  value: unknown;
  /** The person the account is for; null while they are being created. */
  personId: string | null;
  personEmail: string | null;
  /** The person's account at the vendor is gone and this one takes its place. */
  replacesLink?: boolean;
  /** The account's address, as the caller confirmed it. */
  confirmedEmail?: unknown;
}

const refusal = (status: number, code: string, message: string, details?: Record<string, unknown>): LinkRefusal =>
  ({ ok: false, status, code, message, ...(details ? { details } : {}) });

/** The account at the vendor, or why there is none to link. */
async function lookUp(source: PlatformSource, organizationId: string, externalId: string) {
  if (source === 'google_workspace') {
    return googleWorkspaceService.readAccount(organizationId, asGoogleAccountId(externalId)!, 'link');
  }
  if (!(await microsoftGraphService.initialize(organizationId))) {
    return { ok: false as const, code: 'not_configured' as const, message: 'Microsoft 365 is not connected.' };
  }
  return readMicrosoftAccount((id) => microsoftGraphService.readAccount(id), asMicrosoftAccountId(externalId)!);
}

export async function checkAccountLink(request: LinkRequest): Promise<LinkAnswer> {
  const { organizationId, actorAccountId, source, personId } = request;
  const platform = PLATFORMS[source];

  const held = personId
    ? (await db.query(
      `SELECT external_id FROM platform_accounts
        WHERE organization_id = $1 AND person_id = $2 AND source = $3 AND platform_state <> 'deleted'`,
      [organizationId, personId, source],
    )).rows[0]?.external_id as string | undefined
    : undefined;
  if (held && held.toLowerCase() === String(request.value).trim().toLowerCase()) {
    return { ok: true, link: { source, externalId: held } };
  }

  const externalId = platform.asId(request.value);
  if (!externalId) {
    return refusal(400, 'invalid_request', `${platform.field} must be the ${platform.name} account id (${platform.idIs}), not an address.`);
  }
  // A link on record that is not an account id names no account, so it can be replaced.
  const replacesLink = !!held && (request.replacesLink === true || !platform.asId(held));
  if (held && !replacesLink) return refusal(409, 'already_linked', alreadyLinked(source));

  // Everyone else this account's id or one of its addresses names, under the target rule.
  const others = new Map<string, TargetFacts>();
  const refusedByName = async (names: string[]): Promise<LinkRefusal | null> => {
    for (const name of names) {
      for (const facts of await targetFacts(actorAccountId, name)) {
        if (facts.personId !== personId) others.set(facts.personId, facts);
      }
    }
    if (others.has(actorAccountId)) {
      return refusal(403, 'own_account', 'This is your own account. It cannot be linked to someone else.');
    }
    const decision = others.size > 0 ? decideTarget([...others.values()]) : { ok: true };
    return decision.ok ? null
      : refusal(decision.status!, decision.code!, `This ${platform.name} account belongs to someone whose account you cannot change.`);
  };

  // What Helios knows already needs no vendor.
  const known = await refusedByName([externalId]);
  if (known) return known;
  const holder = await db.query(
    `SELECT 1 FROM platform_accounts
      WHERE organization_id = $1 AND source = $2 AND lower(external_id) = lower($3)
        AND person_id IS NOT NULL AND person_id IS DISTINCT FROM $4::uuid AND platform_state <> 'deleted'`,
    [organizationId, source, externalId, personId],
  );
  if (holder.rows.length) return refusal(409, 'account_linked_elsewhere', linkedElsewhere(source));

  const answer = await lookUp(source, organizationId, externalId);
  if (answer.ok === false) {
    const nothingSaved = 'Nothing was saved.';
    switch (answer.code) {
      case 'account_gone':
        return refusal(404, 'account_not_found', `${platform.name} has no account with this id. ${nothingSaved}`);
      case 'not_configured':
        return refusal(409, 'not_configured', `${platform.name} is not connected, so Helios cannot look this account up. ${nothingSaved}`);
      case 'protected_admin':
        return refusal(409, 'protected_admin', `This is the ${platform.name} admin account Helios connects with, so it cannot be linked to a person here. ${nothingSaved}`);
      default:
        return refusal(502, 'upstream_error', `Helios could not look this account up in ${platform.name}. ${nothingSaved} Try again.`);
    }
  }
  const email = answer.addresses[0]!;

  const named = await refusedByName(answer.addresses);
  if (named) return named;

  const sameAddress = !!request.personEmail && email === request.personEmail.trim().toLowerCase();
  const confirmed = String(request.confirmedEmail ?? '').trim().toLowerCase() === email;
  if ((!sameAddress || others.size > 0) && !confirmed) {
    const account = answer.displayName ? `${email} (${answer.displayName})` : email;
    return refusal(409, 'account_confirmation_required',
      sameAddress
        ? `The ${platform.name} account ${account} also has an address of another person in Helios. Confirm that it is this person's.`
        : `This is the ${platform.name} account ${account}, not ${request.personEmail || 'an address of this person'}. Confirm that it is this person's.`,
      {
        source, external_id: externalId, email, display_name: answer.displayName,
        other_addresses: answer.addresses.slice(1), confirm_field: platform.confirmField,
      });
  }
  return { ok: true, link: { source, externalId, email, replacesLink } };
}

const linkedElsewhere = (source: PlatformSource) =>
  `Someone else is linked to this ${PLATFORMS[source].name} account. Nothing was saved.`;

const alreadyLinked = (source: PlatformSource) =>
  `This person is already linked to another ${PLATFORMS[source].name} account. Nothing was saved.`;

/** Thrown by `storeAccountLink` when the account, or the person, was linked meanwhile; routes answer 409. */
export class AccountLinkTakenError extends Error {
  constructor(readonly linkCode: 'account_linked_elsewhere' | 'already_linked', message: string) {
    super(message);
    this.name = 'AccountLinkTakenError';
  }
}

/**
 * Files a checked account as the person's. The state of an account Helios had
 * marked deleted becomes active: the vendor has just answered for it.
 */
export async function storeAccountLink(
  organizationId: string, personId: string, link: CheckedAccount, q: Queryable = db,
): Promise<void> {
  if (link.replacesLink) await unlinkPlatformAccount(personId, link.source, q);
  const stored = await q.query(
    `INSERT INTO platform_accounts (organization_id, source, external_id, person_id, email, state_changed_at, last_synced_at)
     VALUES ($1, $2, $3, $4, $5, now(), now())
     ON CONFLICT (organization_id, source, external_id) DO UPDATE SET
       person_id = EXCLUDED.person_id,
       email = COALESCE(EXCLUDED.email, platform_accounts.email),
       platform_state = CASE WHEN platform_accounts.platform_state = 'deleted' THEN 'active' ELSE platform_accounts.platform_state END,
       state_changed_at = CASE WHEN platform_accounts.platform_state = 'deleted' THEN now() ELSE platform_accounts.state_changed_at END,
       last_synced_at = EXCLUDED.last_synced_at
     WHERE platform_accounts.person_id IS NULL OR platform_accounts.person_id = EXCLUDED.person_id
        OR platform_accounts.platform_state = 'deleted'
     RETURNING id`,
    [organizationId, link.source, link.externalId, personId, link.email ?? null],
  ).catch((error: any) => {
    if (error?.code !== '23505') throw error;
    throw new AccountLinkTakenError('already_linked', alreadyLinked(link.source));
  });
  if (!stored.rows.length) throw new AccountLinkTakenError('account_linked_elsewhere', linkedElsewhere(link.source));
}
