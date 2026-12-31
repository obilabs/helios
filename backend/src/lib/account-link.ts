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
 *   5. when the account is not plainly this person's (another address, or an
 *      address someone else has in Helios), or is suspended at the vendor, the
 *      caller confirms it by naming its address;
 *   6. a link is corrected the same way: when the person has another account
 *      there, or someone else is linked to this one, the target rule is asked
 *      about them and about everyone the account that is let go names, and the
 *      caller always confirms, naming what is let go.
 *
 * `checkAccountLink` asks and decides; `storeAccountLink` writes, and only
 * while the links are still what the caller confirmed. The link a person
 * already has is not checked again.
 */
import { db } from '../database/connection.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { microsoftGraphService } from '../services/microsoft-graph.service.js';
import { askedOf, decideTarget, peopleNamed, type TargetFacts } from './account-guard.js';
import { requeueSignature, type PlatformSource, type Queryable } from './person-store.js';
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
  /** The account's own address at the vendor. */
  readonly email: string;
  /** The account the person was linked to until now; let go with this link. */
  readonly replaces: string | null;
  /** The people linked to this account until now; let go with this link. */
  readonly takenFrom: string[];
  /** The account is suspended at the vendor, and the person with it in Helios. */
  readonly suspends: boolean;
}

export interface LinkRefusal {
  ok: false;
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/** `link` is null when it is the one the person already has: there is nothing to store. */
export type LinkAnswer = { ok: true; link: CheckedAccount | null } | LinkRefusal;

export interface LinkRequest {
  organizationId: string;
  actorAccountId: string;
  source: PlatformSource;
  value: unknown;
  /** The person the account is for; null while they are being created. */
  personId: string | null;
  personEmail: string | null;
  /** The same request links a Google Workspace account to the person. */
  withGoogle?: boolean;
  /** Helios found this account itself, in place of the person's own that is gone: it is never taken from someone else. */
  inPlaceOfGone?: boolean;
  /** The account's address, as the caller confirmed it. */
  confirmedEmail?: unknown;
  /** The links that are let go, as the caller confirmed them (`confirm_link_changes`). */
  confirmedChanges?: unknown;
}

const refusal = (status: number, code: string, message: string, details?: Record<string, unknown>): LinkRefusal =>
  ({ ok: false, status, code, message, ...(details ? { details } : {}) });

/** The account at the vendor, or why there is none. With `action`, the Google admin Helios connects with is refused. */
async function lookUp(source: PlatformSource, organizationId: string, externalId: string, action?: 'link') {
  if (source === 'google_workspace') {
    return googleWorkspaceService.readAccount(organizationId, asGoogleAccountId(externalId)!, action);
  }
  if (!(await microsoftGraphService.initialize(organizationId))) {
    return { ok: false as const, code: 'not_configured' as const, message: 'Microsoft 365 is not connected.' };
  }
  return readMicrosoftAccount((id) => microsoftGraphService.readAccount(id), asMicrosoftAccountId(externalId)!);
}

const nothingSaved = 'Nothing was saved.';

interface LinkHolder { id: string; name: string; email: string | null; deleted_at: string | null }

/** Everyone else linked to this account, in whatever state their link is. */
async function holdersOf(organizationId: string, source: PlatformSource, externalId: string, personId: string | null): Promise<LinkHolder[]> {
  const r = await db.query(
    `SELECT DISTINCT p.id, trim(concat_ws(' ', p.first_name, p.last_name)) AS name, p.email, p.deleted_at
       FROM platform_accounts pa JOIN people p ON p.id = pa.person_id
      WHERE pa.organization_id = $1 AND pa.source = $2 AND lower(pa.external_id) = lower($3)
        AND pa.person_id IS DISTINCT FROM $4::uuid
      ORDER BY p.id`,
    [organizationId, source, externalId, personId],
  );
  return r.rows.map((h: LinkHolder) => ({ ...h, deleted_at: h.deleted_at ? new Date(h.deleted_at).toISOString() : null }));
}

/** The account the person is linked to now, as the vendor has it, or as Helios has it when the vendor has none. */
async function accountLetGo(organizationId: string, source: PlatformSource, held: { external_id: string; email: string | null }) {
  const onRecord = { externalId: held.external_id, email: held.email, displayName: null as string | null, names: [held.external_id, held.email ?? ''] };
  // What is no account id is named as it is on record.
  if (!PLATFORMS[source].asId(held.external_id)) return { ...onRecord, email: null };
  const answer = await lookUp(source, organizationId, held.external_id);
  if (answer.ok === false) return answer.code === 'account_gone' ? onRecord : null;
  return { externalId: held.external_id, email: answer.addresses[0]!, displayName: answer.displayName, names: [...onRecord.names, ...answer.addresses] };
}

/**
 * What an account that is suspended at the vendor does to the person in Helios,
 * as a directory sync would file it: a disabled Microsoft account suspends only
 * a person Microsoft alone holds, and the only active owner keeps their access.
 */
async function suspensionOf({ organizationId, source, personId, withGoogle }: LinkRequest): Promise<{ applies: boolean; said: string }> {
  const suspended = `It is suspended in ${PLATFORMS[source].name}`;
  const now = personId ? (await db.query(
    `SELECT a.status, helios_is_last_active_owner(a.id) AS only_owner,
            EXISTS (SELECT 1 FROM platform_accounts g
                     WHERE g.organization_id = $2 AND g.person_id = $1::uuid AND g.source = 'google_workspace' AND g.platform_state <> 'deleted') AS has_google
       FROM people p LEFT JOIN accounts a ON a.person_id = p.id
      WHERE p.id = $1::uuid`,
    [personId, organizationId],
  )).rows[0] : { status: 'active' };
  if (source === 'microsoft_365' && (withGoogle || now?.has_google)) {
    return { applies: false, said: `${suspended}. This person also has a Google Workspace account, so nothing changes for them in Helios.` };
  }
  if (now?.only_owner) return { applies: true, said: `${suspended}. This person is the only active owner, so they stay active in Helios.` };
  const active = !!now?.status && now.status !== 'suspended';
  return { applies: true, said: `${suspended}${active ? ', so this person will be suspended in Helios too' : ''}.` };
}

export async function checkAccountLink(request: LinkRequest): Promise<LinkAnswer> {
  const { organizationId, actorAccountId, source, personId } = request;
  const platform = PLATFORMS[source];

  const held = personId
    ? (await db.query(
      `SELECT external_id, email FROM platform_accounts
        WHERE organization_id = $1 AND person_id = $2 AND source = $3 AND platform_state <> 'deleted'`,
      [organizationId, personId, source],
    )).rows[0] as { external_id: string; email: string | null } | undefined
    : undefined;
  if (held && held.external_id.toLowerCase() === String(request.value).trim().toLowerCase()) return { ok: true, link: null };

  const externalId = platform.asId(request.value);
  if (!externalId) {
    return refusal(400, 'invalid_request', `${platform.field} must be the ${platform.name} account id (${platform.idIs}), not an address.`);
  }

  // Everyone else this account's id or one of its addresses names, under the target rule.
  const others = new Map<string, TargetFacts>();
  const refusedByName = async (names: string[]): Promise<LinkRefusal | null> => {
    for (const facts of await peopleNamed(actorAccountId, names)) {
      if (facts.personId !== personId) others.set(facts.personId, facts);
    }
    if (others.has(actorAccountId)) {
      return refusal(403, 'own_account', 'This is your own account. It cannot be linked to someone else.');
    }
    const decision = others.size > 0 ? decideTarget([...others.values()]) : { ok: true };
    return decision.ok ? null
      : refusal(decision.status!, decision.code!, `This ${platform.name} account belongs to someone whose account you cannot change. ${askedOf(decision.code)}`);
  };

  // What Helios knows already needs no vendor.
  const known = await refusedByName([externalId]);
  if (known) return known;
  const holders = await holdersOf(organizationId, source, externalId, personId);
  if (holders.length && request.inPlaceOfGone) return refusal(409, 'account_linked_elsewhere', linkedElsewhere(source));

  const answer = await lookUp(source, organizationId, externalId, 'link');
  if (answer.ok === false) {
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

  const suspension = answer.suspended ? await suspensionOf(request) : null;
  const link: CheckedAccount = {
    source, externalId, email, replaces: held?.external_id ?? null, takenFrom: holders.map((h) => h.id),
    suspends: suspension?.applies ?? false,
  };

  // The account that is let go: the people it names are asked about too.
  const correcting = !!held && !request.inPlaceOfGone;
  const old = correcting ? await accountLetGo(organizationId, source, held) : null;
  if (correcting && !old) {
    return refusal(502, 'upstream_error', `Helios could not look up the ${platform.name} account this person is linked to now. ${nothingSaved} Try again.`);
  }
  const alsoTheirs = (await peopleNamed(actorAccountId, old?.names ?? [])).filter((facts) => facts.personId !== personId);
  const mayLetGo = alsoTheirs.length > 0 ? decideTarget(alsoTheirs) : { ok: true };
  if (!mayLetGo.ok) {
    return refusal(mayLetGo.status!, mayLetGo.code!, `The ${platform.name} account this person is linked to now also belongs to someone whose account you cannot change. ${askedOf(mayLetGo.code)} ${nothingSaved}`);
  }

  const said = (address: string, name: string | null) => (name ? `${address} (${name})` : address);
  const sameAddress = !!request.personEmail && email === request.personEmail.trim().toLowerCase();
  const alsoNamed = [...others.keys()].some((id) => !link.takenFrom.includes(id));
  const letGo = [...(old ? [old.externalId] : []), ...link.takenFrom];
  const confirmedChanges = new Set((Array.isArray(request.confirmedChanges) ? request.confirmedChanges : []).map(String));
  const confirmed = String(request.confirmedEmail ?? '').trim().toLowerCase() === email && letGo.every((id) => confirmedChanges.has(id));
  if (!confirmed && (!sameAddress || others.size > 0 || letGo.length > 0 || suspension)) {
    const otherAddresses = answer.addresses.slice(1);
    return refusal(409, 'account_confirmation_required', [
      `This is the ${platform.name} account ${said(email, answer.displayName)}${sameAddress ? '' : `, not ${request.personEmail || 'an address of this person'}`}.`,
      otherAddresses.length ? `It also has the ${otherAddresses.length === 1 ? 'address' : 'addresses'} ${otherAddresses.join(', ')}.` : '',
      alsoNamed ? 'One of its addresses is another person\'s in Helios.' : '',
      ...holders.map((h) => `${said(h.name || h.email || 'Someone', h.deleted_at ? 'deleted in Helios' : h.name ? h.email : null)} is linked to it now, and will no longer be.`),
      old ? `This person is linked to ${said(old.email || old.externalId, old.displayName)} now, and will no longer be.` : '',
      suspension?.said ?? '',
      source === 'google_workspace' ? 'Whoever signs in with this Google account opens this person\'s Helios account.' : '',
      'Confirm that it is this person\'s.',
    ].filter(Boolean).join(' '), {
      source, external_id: externalId, email, display_name: answer.displayName,
      other_addresses: otherAddresses, confirm_field: platform.confirmField, account_suspended: !!suspension,
      ...(old ? { replaces: { external_id: old.externalId, email: old.email, display_name: old.displayName } } : {}),
      ...(holders.length ? { taken_from: holders } : {}),
      ...(letGo.length ? { confirm_link_changes: letGo } : {}),
    });
  }
  return { ok: true, link };
}

const linkedElsewhere = (source: PlatformSource) =>
  `Someone else is linked to this ${PLATFORMS[source].name} account. ${nothingSaved}`;

const linkedMeanwhile = (source: PlatformSource) =>
  `This person was linked to another ${PLATFORMS[source].name} account meanwhile. ${nothingSaved}`;

/** Thrown by `storeAccountLink` when the links are no longer what was checked; routes answer 409. */
export class AccountLinkTakenError extends Error {
  constructor(readonly linkCode: 'account_linked_elsewhere' | 'already_linked', message: string) {
    super(message);
    this.name = 'AccountLinkTakenError';
  }
}

/**
 * Files a checked account as the person's, and lets go of the links it was
 * checked against, in one statement: it writes only while the person's link and
 * the account's holders are still those, so nobody ends with two accounts and no
 * account with two people. A record of an account the person had and that is
 * gone is let go too, so nothing is left to come back beside this one. The
 * account's state is the one the vendor just answered, and a suspended account
 * suspends the person with it (database trigger platform_accounts_follow). Call
 * it in a transaction.
 */
export async function storeAccountLink(
  organizationId: string, personId: string, link: CheckedAccount, q: Queryable = db,
): Promise<void> {
  const { source, externalId, replaces } = link;
  // One link is written at a time, so two that swap accounts do not wait for each other.
  await q.query(`SELECT pg_advisory_xact_lock(hashtext('helios.account_link:' || $1))`, [organizationId]);
  const stored = await q.query(
    `WITH known AS (
       SELECT id, person_id, external_id, platform_state FROM platform_accounts
        WHERE organization_id = $1 AND source = $2 AND (person_id = $4::uuid OR lower(external_id) = lower($3))
          FOR UPDATE),
     unchanged AS (
       SELECT 1 WHERE NOT EXISTS (
         SELECT 1 FROM known
          WHERE (person_id = $4::uuid AND platform_state <> 'deleted' AND external_id <> $3 AND external_id IS DISTINCT FROM $6::text)
             OR (person_id <> $4::uuid AND NOT person_id = ANY($7::uuid[])))),
     let_go AS (
       UPDATE platform_accounts SET person_id = NULL
        WHERE EXISTS (SELECT 1 FROM unchanged)
          AND id IN (SELECT id FROM known
                      WHERE external_id <> $3 AND person_id IS NOT NULL)
       RETURNING id)
     INSERT INTO platform_accounts (organization_id, source, external_id, person_id, email, platform_state, state_changed_at, last_synced_at)
     SELECT $1, $2, $3, $4::uuid, $5, $8, now(), now() FROM unchanged WHERE (SELECT count(*) FROM let_go) >= 0
     ON CONFLICT (organization_id, source, external_id) DO UPDATE SET
       person_id = EXCLUDED.person_id,
       email = COALESCE(EXCLUDED.email, platform_accounts.email),
       platform_state = EXCLUDED.platform_state,
       state_changed_at = CASE WHEN platform_accounts.platform_state <> EXCLUDED.platform_state THEN now() ELSE platform_accounts.state_changed_at END,
       last_synced_at = EXCLUDED.last_synced_at
     WHERE platform_accounts.person_id IS NULL OR platform_accounts.person_id = EXCLUDED.person_id
        OR platform_accounts.person_id = ANY($7::uuid[])
     RETURNING id`,
    [organizationId, source, externalId, personId, link.email, replaces, link.takenFrom, link.suspends ? 'suspended' : 'active'],
  ).catch((error: any) => {
    if (error?.code !== '23505') throw error;
    throw new AccountLinkTakenError('already_linked', linkedMeanwhile(source));
  });
  if (stored.rows.length) {
    // A person's signature is made for the mailbox of the account they have.
    for (const id of new Set([personId, ...link.takenFrom])) await requeueSignature(q, id);
    return;
  }
  const own = await q.query(
    `SELECT 1 FROM platform_accounts
      WHERE person_id = $1 AND source = $2 AND platform_state <> 'deleted' AND external_id <> $3 AND external_id IS DISTINCT FROM $4::text`,
    [personId, source, externalId, replaces],
  );
  if (own.rows.length) throw new AccountLinkTakenError('already_linked', linkedMeanwhile(source));
  throw new AccountLinkTakenError('account_linked_elsewhere', linkedElsewhere(source));
}
