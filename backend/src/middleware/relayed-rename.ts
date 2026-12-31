/**
 * A relayed call that changes the address of a person's Google Workspace or
 * Microsoft 365 account is not passed on: the address changes through the
 * person (PUT /organization/users/{person_id}/email), which changes their
 * other account and everything Helios keeps with it. An account that is
 * nobody's in Helios passes, and so does a call that repeats the address the
 * account has.
 *
 * What the call sets comes from its reading (relay-reading.ts), and the id and
 * the addresses the account has now from the vendor (relay-target.ts), so the
 * answer does not depend on how the account or the body is written.
 */
import { db } from '../database/connection.js';
import type { PlatformSource, Queryable } from '../lib/person-store.js';
import type { NameSet } from './relay-reading.js';

/** The addresses an account has at the vendor now. '' where it has none. */
export type AccountNames = Record<NameSet['of'], string[]>;

export const RELAYED_RENAME = 'This account belongs to a person in Helios. Change their email address on the person instead '
  + '(PUT /organization/users/{person_id}/email): it changes the account and everything that uses the address.';

/** The account Helios connects to Google with, when it is nobody's in Helios. */
export const RENAMES_THE_ADMIN = 'Helios connects to Google Workspace with this account. Only an owner can change its address.';

const plain = (address: string) => address.trim().toLowerCase();

/** Whether what a call sets is different from what the account has. */
export const renames = (sets: NameSet[], now: AccountNames): boolean =>
  sets.some(({ of, to }) => !now[of].some((name) => plain(name) === plain(to)));

/** Whether the account with this id at the vendor is a person's in Helios, live or deleted at the vendor. */
export async function isAPersons(organizationId: string | undefined, source: PlatformSource, id: string, q: Queryable = db): Promise<boolean> {
  if (!organizationId) return false;
  const r = await q.query(
    `SELECT 1 FROM platform_accounts
      WHERE organization_id = $1 AND source = $2 AND lower(external_id) = lower($3) AND person_id IS NOT NULL LIMIT 1`,
    [organizationId, source, id],
  );
  return r.rows.length > 0;
}
