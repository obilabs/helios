/**
 * How a Google Workspace or Microsoft 365 directory sync files one account
 * into Helios: a person (core `people`) and their platform account
 * (`platform_accounts`). A sync never makes a Helios account: accounts are
 * made at first Google sign-in or by an administrator.
 *
 * Matching, in order:
 *   1. the platform account (source + external id) already names a person;
 *   2. otherwise a live person with the same email who has no live account on
 *      that platform yet (a person made in Helios before the platform knew
 *      them, or the other platform's person for a dual-source directory);
 *   3. otherwise a new person.
 *
 * An account whose addresses name more than one such person (its primary
 * address is one's, an alias another's) is not filed under either: the result
 * says so, and an administrator links it.
 *
 * A deleted person is brought back only through step 1 (their platform id
 * matches) and only when the sync or a disconnect deleted them
 * (RESTORABLE_REASONS); never by email, never when an administrator did.
 *
 * A listing that still shows the address Helios changed a short while ago is
 * read as the new one (lib/account-address.ts), so a sync that began before the
 * change, or a vendor that is behind, does not take it back.
 *
 * Whether the vendor reports the account as a guest is written on the
 * platform account, and the person is then filed staff or contact from all
 * their live platform accounts (filePersonByPlatformAccounts): a person whose
 * only accounts are guest accounts is a contact.
 *
 * The platform account's state (active / suspended / deleted) is written here;
 * the platform_accounts_follow trigger suspends or reinstates the person's
 * Helios account and core ends their sessions. This only drops the cached
 * request answer so the change applies on the next request.
 */
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import {
  createPerson, deletePerson, filePersonByPlatformAccounts, restorePerson, updatePerson, upsertPlatformAccount,
  type PersonFields, type PlatformSource, type PlatformState, type Queryable,
} from './person-store.js';
import { namesAfterChange, storeAccountNames, type AccountNamesNow } from './account-address.js';
import { forgetRequestAccess } from './session-gate.js';
import { ABSENT_FROM_GOOGLE } from './sync-absence.js';

export const GOOGLE_DISCONNECTED = 'Google Workspace disconnected';
export const MICROSOFT_DISCONNECTED = 'Microsoft 365 disconnected';

/** Deletion reasons a sync may undo when the platform lists the same account again. */
export const RESTORABLE_REASONS: Record<PlatformSource, readonly string[]> = {
  google_workspace: [ABSENT_FROM_GOOGLE, GOOGLE_DISCONNECTED],
  microsoft_365: [MICROSOFT_DISCONNECTED],
};

export interface DirectoryAccount {
  organizationId: string;
  source: PlatformSource;
  /** Google user id / Microsoft object id. */
  externalId: string;
  email: string;
  /** Every other address the account answers to (aliases, sign-in name). */
  otherAddresses?: Array<string | null | undefined>;
  /** The address recorded on the platform account, when not `email` (Microsoft's UPN). */
  platformEmail?: string | null;
  /** Whether a different address on the platform renames the person (default: yes). */
  renames?: (person: MatchedPerson) => boolean;
  /** Written on create and on every sync. */
  fields?: PersonFields;
  /** Written only when the person is made here. */
  createFields?: PersonFields;
  /** Written on create, and on an existing person only when this returns them. */
  updateFields?: (person: MatchedPerson) => PersonFields | null;
  /**
   * The platform account's state. A function decides from the matched person
   * (null for a new one); undefined keeps the recorded state (active when new).
   */
  platformState?: PlatformState | ((person: MatchedPerson | null) => PlatformState | undefined);
  /** Null/undefined leaves the recorded purpose as it is. */
  accountPurpose?: string | null;
  /**
   * The vendor reports this account as a guest. Given on every sync (true or
   * false), it is written on the platform account and the person is re-filed;
   * undefined leaves both as they are.
   */
  isGuestAccount?: boolean;
  syncStatus?: string;
}

export interface MatchedPerson {
  id: string;
  email: string | null;
  deleted_at: Date | string | null;
  deleted_reason: string | null;
  has_google: boolean;
}

export interface LinkResult {
  personId: string | null;
  created: boolean;
  restored: boolean;
  stateChanged: boolean;
  /** Why nothing was written (personId null). `several_people`: its addresses name more than one person. */
  skipped?: 'email_held' | 'several_people' | 'person_has_another';
}

function isUniqueViolation(e: any): boolean {
  return e?.code === '23505';
}

/** A live person (other than `exceptId`) who holds this address. */
export async function liveHolderOfEmail(
  organizationId: string, email: string, exceptId: string | null, q: Queryable = db,
): Promise<string | null> {
  const r = await q.query(
    `SELECT id FROM person_directory
      WHERE organization_id = $1 AND lower(email) = lower($2) AND deleted_at IS NULL
        AND ($3::uuid IS NULL OR id <> $3::uuid)
      LIMIT 1`,
    [organizationId, email, exceptId],
  );
  return r.rows[0]?.id ?? null;
}

/** Files one platform account into Helios (see the file comment). */
export async function linkDirectoryAccount(input: DirectoryAccount, q: Queryable = db): Promise<LinkResult> {
  const { organizationId, source, externalId } = input;
  let email = String(input.email || '').trim();
  let platformEmail = input.platformEmail || email || null;
  const result: LinkResult = { personId: null, created: false, restored: false, stateChanged: false };

  // 1. The platform account already names a person.
  const linked = await q.query(
    `SELECT pa.person_id, pa.platform_state, pa.email AS platform_email, pd.id, pd.email, pd.deleted_at, pd.deleted_reason,
            (pd.google_workspace_id IS NOT NULL) AS has_google,
            EXISTS (SELECT 1 FROM platform_accounts other
                     WHERE other.person_id = pa.person_id AND other.source = pa.source AND other.id <> pa.id
                       AND other.platform_state <> 'deleted') AS has_another
       FROM platform_accounts pa
       LEFT JOIN person_directory pd ON pd.id = pa.person_id
      WHERE pa.organization_id = $1 AND pa.source = $2 AND pa.external_id = $3`,
    [organizationId, source, externalId],
  );
  const row = linked.rows[0];
  const previousState: string | null = row?.platform_state ?? null;
  // An account that was gone is listed again, but its person has another one by
  // now: a person has one account on a platform, so an administrator decides.
  if (row?.has_another && previousState === 'deleted') {
    logger.warn('Platform account not linked again: its person has another account on this platform', {
      source, externalId, email, personId: row.person_id,
    });
    result.skipped = 'person_has_another';
    return result;
  }
  let person: MatchedPerson | null = row?.id ? row : null;

  const differs = (a: unknown, b: unknown) => String(a ?? '').toLowerCase() !== String(b ?? '').toLowerCase();
  let current: AccountNamesNow | null = null;
  if (person && (differs(row.platform_email, platformEmail) || (differs(person.email, email) && (input.renames?.(person) ?? true)))) {
    current = await namesAfterChange(
      organizationId, source, externalId, { email, signInName: platformEmail ?? email }, q,
    );
    if (current) {
      logger.info('The platform still lists the address Helios changed; kept the new one', { source, externalId, listed: email });
      email = current.email ?? current.signInName;
      platformEmail = current.signInName;
    }
  }

  // 2. No person through the platform id: a live person with this email who
  //    has no live account on this platform.
  if (!person && email) {
    const others = (input.otherAddresses ?? []).map((a) => String(a ?? '').trim().toLowerCase()).filter(Boolean);
    const byEmail = await q.query(
      `SELECT pd.id, pd.email, pd.deleted_at, pd.deleted_reason, (pd.google_workspace_id IS NOT NULL) AS has_google
         FROM person_directory pd
        WHERE pd.organization_id = $1 AND lower(pd.email) = ANY($2::text[]) AND pd.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM platform_accounts x
                           WHERE x.person_id = pd.id AND x.source = $3 AND x.platform_state <> 'deleted')`,
      [organizationId, [email.toLowerCase(), ...others], source],
    );
    person = byEmail.rows.find((p: MatchedPerson) => String(p.email).toLowerCase() === email.toLowerCase()) ?? null;
    if (person && byEmail.rows.length > 1) {
      logger.warn('Platform account not linked: its addresses belong to more than one person', {
        source, externalId, email, people: byEmail.rows.map((p: MatchedPerson) => p.id),
      });
      result.skipped = 'several_people';
      return result;
    }
  }

  const fields = input.fields ?? {};
  if (person) {
    // A person the sync or a disconnect deleted, listed again under the same id.
    if (person.deleted_at && row?.id === person.id && person.deleted_reason
        && RESTORABLE_REASONS[source].includes(person.deleted_reason)) {
      try {
        result.restored = await restorePerson(person.id, null, q);
        if (result.restored) person = { ...person, deleted_at: null, deleted_reason: null };
      } catch (e: any) {
        if (!isUniqueViolation(e)) throw e;
        logger.warn('Person listed again by the platform, but their address is now held by another person; left deleted', {
          source, externalId, personId: person.id,
        });
      }
    }

    // Renamed on the platform: carry the new address, unless a live person holds it.
    const update: PersonFields = { ...fields, ...(input.updateFields?.(person) ?? {}) };
    if (email && String(person.email || '').toLowerCase() !== email.toLowerCase()
        && (input.renames ? input.renames(person) : true)) {
      const holder = person.deleted_at ? null : await liveHolderOfEmail(organizationId, email, person.id, q);
      if (!holder) {
        update.email = email;
        logger.info('Account renamed on the platform; email updated in Helios', { source, from: person.email, to: email });
      } else {
        logger.warn('Account renamed on the platform but the new address is held by another person; left unchanged', {
          source, externalId, from: person.email, to: email, conflictingPerson: holder,
        });
      }
    }
    if (Object.keys(update).length) await updatePerson(person.id, update, q);
    result.personId = person.id;
  } else {
    // 3. A new person (no Helios account: they can be invited or sign in with Google later).
    if (email && await liveHolderOfEmail(organizationId, email, null, q)) {
      logger.warn('Platform account not filed: its address belongs to a person linked to another account on this platform', {
        source, externalId, email,
      });
      result.skipped = 'email_held';
      return result;
    }
    try {
      result.personId = await createPerson({
        organization_id: organizationId,
        email: email || null,
        ...(input.createFields ?? {}),
        ...fields,
        ...(input.updateFields?.({ id: '', email, deleted_at: null, deleted_reason: null, has_google: false }) ?? {}),
      }, q);
      result.created = true;
    } catch (e: any) {
      if (!isUniqueViolation(e)) throw e;
      logger.warn('Platform account not filed: its address was taken meanwhile', { source, externalId, email });
      result.skipped = 'email_held';
      return result;
    }
  }

  // A person who stays deleted keeps the platform account's recorded state:
  // Google goes on listing a deleted account for a while, and taking the state
  // from that listing would reinstate the Helios account of a deleted person.
  const state: PlatformState | undefined = person?.deleted_at
    ? undefined
    : typeof input.platformState === 'function'
      ? input.platformState(person)
      : input.platformState;
  await upsertPlatformAccount({
    organization_id: organizationId,
    source,
    external_id: externalId,
    person_id: result.personId,
    email: platformEmail,
    account_purpose: input.accountPurpose ?? undefined,
    platform_state: state,
    is_guest_account: input.isGuestAccount,
    sync_status: input.syncStatus ?? 'synced',
    last_synced_at: new Date(),
  }, q);
  // The synced copy was written from the same listing.
  if (current) await storeAccountNames(organizationId, source, externalId, current, q);

  // Staff or contact follows the person's live accounts (a deleted person is left as they are).
  let filingChanged = false;
  if (input.isGuestAccount !== undefined && result.personId && !person?.deleted_at) {
    filingChanged = (await filePersonByPlatformAccounts(result.personId, q)) !== null;
  }

  result.stateChanged = state !== undefined && previousState !== state
    && !(previousState === null && state === 'active');
  if (result.personId && (result.stateChanged || filingChanged || row?.person_id !== result.personId)) {
    forgetRequestAccess(result.personId);
  }
  return result;
}

/**
 * The platform no longer has this account (Google answered "not found"):
 * the platform account is marked deleted (the trigger suspends the person's
 * Helios account and ends their sessions) and the person is deleted with
 * `reason`, which lets a later sync bring them back if the account returns.
 */
export async function markPlatformAccountGone(
  organizationId: string, source: PlatformSource, externalId: string, personId: string, reason: string,
  q: Queryable = db,
): Promise<void> {
  await q.query(
    `UPDATE platform_accounts SET platform_state = 'deleted', state_changed_at = now()
      WHERE organization_id = $1 AND source = $2 AND external_id = $3 AND platform_state <> 'deleted'`,
    [organizationId, source, externalId],
  );
  await deletePerson(personId, null, reason, q);
  forgetRequestAccess(personId);
}

/**
 * Disconnecting a platform. Every account of that platform is removed
 * (removing a Google account also removes the Google sign-in links to it,
 * through the trigger). People who came only from that platform and have no
 * Helios account are deleted with `reason`; their platform account is kept,
 * marked deleted, so a reconnect brings back exactly those people by their
 * platform id. Returns how many of each.
 */
export async function disconnectPlatform(
  organizationId: string, source: PlatformSource, by: string | null, reason: string,
): Promise<{ accountsRemoved: number; peopleDeleted: number }> {
  return db.inTransaction(async () => {
    const other: PlatformSource = source === 'google_workspace' ? 'microsoft_365' : 'google_workspace';
    const only = await db.query(
      `SELECT DISTINCT pd.id
         FROM platform_accounts pa
         JOIN person_directory pd ON pd.id = pa.person_id
        WHERE pa.organization_id = $1 AND pa.source = $2 AND pa.platform_state <> 'deleted'
          AND pd.account_id IS NULL AND pd.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM platform_accounts o
                           WHERE o.person_id = pd.id AND o.source = $3 AND o.platform_state <> 'deleted')`,
      [organizationId, source, other],
    );
    const ids: string[] = only.rows.map((r: any) => r.id);
    let peopleDeleted = 0;
    for (const id of ids) {
      if (await deletePerson(id, by, reason)) peopleDeleted++;
    }
    if (ids.length) {
      await db.query(
        `UPDATE platform_accounts SET platform_state = 'deleted', state_changed_at = now()
          WHERE organization_id = $1 AND source = $2 AND person_id = ANY($3::uuid[])`,
        [organizationId, source, ids],
      );
    }
    const removed = await db.query(
      `DELETE FROM platform_accounts
        WHERE organization_id = $1 AND source = $2
          AND (person_id IS NULL OR NOT (person_id = ANY($3::uuid[])))
        RETURNING person_id`,
      [organizationId, source, ids],
    );
    for (const r of removed.rows) if (r.person_id) forgetRequestAccess(r.person_id);
    return { accountsRemoved: (removed.rowCount ?? removed.rows.length) + ids.length, peopleDeleted };
  });
}
