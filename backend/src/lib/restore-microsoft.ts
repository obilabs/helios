/**
 * Whether a person's Microsoft 365 account is deleted at Microsoft, and bringing
 * it back.
 *
 * Microsoft keeps a deleted account for 30 days, with its mailbox, licences and
 * groups; after that nobody can bring it back. To see a deleted account Helios
 * needs no more than to see the others. To bring it back it needs
 * MICROSOFT_RESTORE_PERMISSION, and for an account with an administrator role the
 * app needs such a role too.
 */
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { MICROSOFT_RESTORE_PERMISSION } from '../config/microsoft-permissions.js';
import { microsoftGraphService } from '../services/microsoft-graph.service.js';
import { liftPlatformSuspension, setPlatformState, unlinkPlatformAccount, upsertPlatformAccount } from './person-store.js';
import { asMicrosoftAccountId, readMicrosoftAccount, type MicrosoftAccountId } from './vendor-account.js';
import { isRefusal } from './vendor-refusal.js';

const DAY = 86_400_000;
const KEPT_DAYS = 30;

/** Whether the account is there, deleted and still kept, or gone. `unknown`: Microsoft did not say. */
export type MicrosoftStanding =
  | { state: 'present'; suspended: boolean }
  | { state: 'deleted'; deletedAt: string | null }
  | { state: 'gone' }
  | { state: 'unknown'; why: string };

/** Asks Microsoft. The service has to be initialised. */
export async function microsoftStanding(id: MicrosoftAccountId): Promise<MicrosoftStanding> {
  const live = await readMicrosoftAccount((key) => microsoftGraphService.readAccount(key), id);
  if (live.ok === true) return { state: 'present', suspended: live.suspended };
  if (live.code === 'lookup_failed') return { state: 'unknown', why: live.message };
  try {
    const kept = await microsoftGraphService.readDeletedAccount(id);
    return kept ? { state: 'deleted', deletedAt: kept.deleted_at } : { state: 'gone' };
  } catch (error: any) {
    logger.warn('Could not read a deleted Microsoft 365 account', { error: error?.message });
    return { state: 'unknown', why: `Microsoft 365 has no active account with this id, and did not say whether it is among the deleted ones (${error?.message}). Try again.` };
  }
}

const day = (at: Date): string => at.toISOString().slice(0, 10);
const keptUntil = (deletedAt: string | null): string => (deletedAt
  ? `until about ${day(new Date(new Date(deletedAt).getTime() + KEPT_DAYS * DAY))}` : `for ${KEPT_DAYS} days after the deletion`);

/** What is true of an account that is not there any more, for the reply and the log. */
export function awayFromMicrosoft(standing: Extract<MicrosoftStanding, { state: 'deleted' | 'gone' }>): string {
  return standing.state === 'gone'
    ? 'Microsoft 365 no longer has this account, also not among the deleted ones it keeps'
    : `This Microsoft 365 account was deleted already${standing.deletedAt ? ` on ${day(new Date(standing.deletedAt))}` : ''}; Microsoft keeps it ${keptUntil(standing.deletedAt)}`;
}

export type MicrosoftRestore =
  /** `suspended`: whether sign-in to it is blocked; null when Microsoft did not say yet. */
  | { outcome: 'restored' | 'not_deleted'; suspended: boolean | null }
  /** `account`: whether Microsoft still keeps it deleted, has it no more, or did not say. */
  | { outcome: 'not_possible' | 'failed'; account: 'deleted' | 'gone' | 'unknown'; message: string };

export interface MicrosoftLink { external_id: string; email: string | null; platform_state: string; sync_status: string | null }

const AGAIN = 'You can restore it later from the Connections tab of the person.';
const UNCONFIRMED: MicrosoftRestore = {
  outcome: 'failed', account: 'unknown', message: `Microsoft 365 did not confirm whether their account was restored. ${AGAIN}`,
};

/** `limit_ms`: for everything a restore asks Microsoft. `retry_ms`: an account that is just back is not found for a few seconds. */
export const RESTORE_TIMES = { limit_ms: 30_000, retry_ms: 2_000 };

/** Asks up to three times, for as long as `again` holds. */
async function look(id: MicrosoftAccountId, again: (now: MicrosoftStanding) => boolean): Promise<MicrosoftStanding> {
  for (let tries = 0; ; tries++) {
    const now = await microsoftStanding(id);
    if (tries >= 2 || !again(now)) return now;
    await new Promise((resolve) => setTimeout(resolve, RESTORE_TIMES.retry_ms));
  }
}

/** `late`: nobody waits for the answer any more, so nothing is changed. */
async function ask(organizationId: string, id: MicrosoftAccountId, address: string, late: () => boolean): Promise<MicrosoftRestore> {
  if (!(await microsoftGraphService.initialize(organizationId))) {
    return { outcome: 'failed', account: 'unknown', message: `Helios has no working connection to Microsoft 365, so it did not look at their Microsoft 365 account. ${AGAIN}` };
  }
  // Another restore may have brought it back a moment ago: "gone" is asked again.
  const before = await look(id, (now) => now.state === 'gone');
  if (before.state === 'present') return { outcome: 'not_deleted', suspended: before.suspended };
  if (before.state === 'unknown') {
    return { outcome: 'failed', account: 'unknown', message: `Helios could not see whether their Microsoft 365 account is deleted, so nothing was changed there. ${AGAIN}` };
  }
  if (before.state === 'gone') {
    return {
      outcome: 'not_possible', account: 'gone',
      message: `Microsoft 365 no longer has their account: it keeps a deleted account for ${KEPT_DAYS} days. The account and its mailbox cannot be brought back, `
        + 'and Helios keeps no copy to make it again from, so it was unlinked from this person. '
        + `To give them a new, empty account, run "helios m365 users create ${address}" in the Developer Console; the next sync links it by its address.`,
    };
  }
  if (late()) return UNCONFIRMED;

  try {
    await microsoftGraphService.restoreDeletedAccount(id);
  } catch (error: any) {
    const status = Number(error?.statusCode ?? error?.status);
    logger.warn('Microsoft 365 did not restore an account', { status, error: error?.message });
    // Refused or not answered, it may be back all the same: by another restore, or by this one.
    const now = await look(id, ({ state }) => status !== 403 && (state === 'deleted' || state === 'gone'));
    if (now.state === 'present') return { outcome: isRefusal(status) ? 'not_deleted' : 'restored', suspended: now.suspended };
    // Deleted a moment ago and not among the deleted ones now: not seen clearly, and so not "gone".
    if (now.state !== 'deleted') return UNCONFIRMED;
    const kept = `Microsoft keeps it ${keptUntil(now.deletedAt)}. ${AGAIN}`;
    if (status === 403) {
      return {
        outcome: 'not_possible', account: 'deleted',
        message: `Microsoft 365 did not let Helios restore their account. The app registration needs the application permission ${MICROSOFT_RESTORE_PERMISSION} with admin consent; `
          + `for an account with an administrator role, the app needs an administrator role in Microsoft Entra too. ${kept}`,
      };
    }
    const holders = await microsoftGraphService.addressHolders(address).catch((): Awaited<ReturnType<typeof microsoftGraphService.addressHolders>> => []);
    const holder = holders.find((h) => h.id.toLowerCase() !== id);
    return holder
      ? {
        outcome: 'not_possible', account: 'deleted',
        message: `Microsoft 365 did not restore their account: ${address} belongs to another ${holder.kind === 'group' ? 'group' : 'account'}${holder.display_name ? ` (${holder.display_name})` : ''} there now. Give that one another address first. ${kept}`,
      }
      : { outcome: 'failed', account: 'deleted', message: `Microsoft 365 did not restore their account. ${kept}` };
  }
  const now = await look(id, ({ state }) => state !== 'present');
  return { outcome: 'restored', suspended: now.state === 'present' ? now.suspended : null };
}

/** The link of an account that is there: live, and as a sync files it (a blocked account suspends only a person Microsoft alone holds). */
async function linkLive(organizationId: string, person: { id: string; hasGoogle: boolean }, externalId: string, suspended: boolean): Promise<void> {
  await upsertPlatformAccount({
    organization_id: organizationId, source: 'microsoft_365', external_id: externalId, person_id: person.id,
    platform_state: suspended && !person.hasGoogle ? 'suspended' : 'active', sync_status: 'synced',
  });
}

/** On a link whose account a restore could not see: how it stands is not known until a sync or another restore sees it. */
export const RESTORE_UNCONFIRMED = 'restore_unconfirmed';

/**
 * Brings the person's Microsoft 365 account back when it is deleted, and records
 * how it stands. Never throws: the rest of a restore does not depend on it.
 */
export async function restoreMicrosoftAccount(
  organizationId: string, person: { id: string; email: string; hasGoogle: boolean }, link: MicrosoftLink,
): Promise<MicrosoftRestore | null> {
  const id = asMicrosoftAccountId(link.external_id);
  if (!id) return null;
  let late = false;
  let result: MicrosoftRestore;
  try {
    result = await Promise.race([
      ask(organizationId, id, link.email ?? person.email, () => late),
      new Promise<MicrosoftRestore>((resolve) => { setTimeout(() => { late = true; resolve(UNCONFIRMED); }, RESTORE_TIMES.limit_ms).unref(); }),
    ]);
  } catch (error: any) {
    logger.error('Restoring a Microsoft 365 account did not finish', { error: error?.message });
    result = { outcome: 'failed', account: 'unknown', message: `Helios could not finish restoring their Microsoft 365 account. ${AGAIN}` };
  }
  try {
    if (!('account' in result)) {
      if (result.suspended !== null) await linkLive(organizationId, person, link.external_id, result.suspended);
      else {
        await upsertPlatformAccount({
          organization_id: organizationId, source: 'microsoft_365', external_id: link.external_id, person_id: person.id, sync_status: 'synced',
          platform_state: link.platform_state === 'deleted' ? 'active' : undefined,
        });
      }
    } else if (result.account === 'gone') {
      await unlinkPlatformAccount(person.id, 'microsoft_365');
      await liftPlatformSuspension(person.id, 'microsoft_365');
    } else if (result.account === 'deleted') {
      await recordMicrosoftDeleted(person.id);
    } else {
      await db.query(
        `UPDATE platform_accounts SET sync_status = $3 WHERE organization_id = $1 AND source = 'microsoft_365' AND external_id = $2`,
        [organizationId, link.external_id, RESTORE_UNCONFIRMED],
      );
    }
  } catch (error: any) {
    logger.error('Could not record how a Microsoft 365 account stands after a restore', { error: error?.message });
  }
  return result;
}

/**
 * The Microsoft 365 account of a person whose link says it is deleted, and who has
 * no live one: looked at once more before anyone says there is nothing to suspend
 * or delete. There after all: its link is live again. Null: Microsoft has it deleted
 * or no more, or there is no such link.
 */
export async function accountMarkedDeleted(
  organizationId: string, person: { id: string; hasGoogle: boolean },
): Promise<{ id: MicrosoftAccountId; state: 'present' } | { id: MicrosoftAccountId; state: 'unknown'; why: string } | null> {
  const links = await db.query(
    `SELECT external_id FROM platform_accounts pa
      WHERE organization_id = $1 AND person_id = $2 AND source = 'microsoft_365' AND platform_state = 'deleted'
        AND NOT EXISTS (SELECT 1 FROM platform_accounts live WHERE live.person_id = pa.person_id AND live.source = pa.source AND live.platform_state <> 'deleted')
      ORDER BY state_changed_at DESC NULLS LAST, updated_at DESC`,
    [organizationId, person.id],
  );
  const marked = (links.rows as Array<{ external_id: string }>).flatMap(({ external_id }) => { const id = asMicrosoftAccountId(external_id); return id ? [{ id, external_id }] : []; });
  if (!marked.length) return null;
  if (!(await microsoftGraphService.initialize(organizationId))) {
    return { id: marked[0]!.id, state: 'unknown', why: 'Helios has no working connection to Microsoft 365, so it could not see whether their account there is deleted' };
  }
  let unread: { id: MicrosoftAccountId; state: 'unknown'; why: string } | null = null;
  for (const { id, external_id } of marked) {
    const now = await microsoftStanding(id);
    if (now.state === 'present') {
      await linkLive(organizationId, person, external_id, now.suspended);
      return { id, state: 'present' };
    }
    if (now.state === 'unknown') unread ??= { id, state: 'unknown', why: now.why };
  }
  return unread;
}

/** For a person who stays: their Microsoft 365 account is deleted, and that alone keeps nobody out of Helios. */
export async function recordMicrosoftDeleted(personId: string): Promise<void> {
  await db.inTransaction(async () => {
    await setPlatformState(personId, 'microsoft_365', 'deleted');
    await liftPlatformSuspension(personId, 'microsoft_365');
  });
}
