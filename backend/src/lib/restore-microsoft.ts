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

export interface MicrosoftLink { external_id: string; email: string | null; platform_state: string }

const AGAIN = 'You can restore it later from the Connections tab of the person.';

async function ask(organizationId: string, id: MicrosoftAccountId, address: string, retryMs: number): Promise<MicrosoftRestore> {
  if (!(await microsoftGraphService.initialize(organizationId))) {
    return { outcome: 'failed', account: 'unknown', message: `Helios has no working connection to Microsoft 365, so it did not look at their Microsoft 365 account. ${AGAIN}` };
  }
  const before = await microsoftStanding(id);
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

  const kept = `Microsoft keeps it ${keptUntil(before.deletedAt)}. ${AGAIN}`;
  try {
    await microsoftGraphService.restoreDeletedAccount(id);
  } catch (error: any) {
    const status = Number(error?.statusCode ?? error?.status);
    logger.warn('Microsoft 365 did not restore an account', { status, error: error?.message });
    if (status === 403) {
      return {
        outcome: 'not_possible', account: 'deleted',
        message: `Microsoft 365 did not let Helios restore their account. The app registration needs the application permission ${MICROSOFT_RESTORE_PERMISSION} with admin consent; `
          + `for an account with an administrator role, the app needs an administrator role in Microsoft Entra too. ${kept}`,
      };
    }
    // Without an answer it may be back all the same.
    const now = isRefusal(status) ? before : await microsoftStanding(id);
    if (now.state === 'unknown') {
      return { outcome: 'failed', account: 'unknown', message: `Microsoft 365 did not confirm whether their account was restored. ${AGAIN}` };
    }
    if (now.state !== 'present') {
      const [holder] = await microsoftGraphService.addressHolders(address).catch((): Awaited<ReturnType<typeof microsoftGraphService.addressHolders>> => []);
      return holder
        ? {
          outcome: 'not_possible', account: 'deleted',
          message: `Microsoft 365 did not restore their account: ${address} belongs to another ${holder.kind === 'group' ? 'group' : 'account'}${holder.display_name ? ` (${holder.display_name})` : ''} there now. Give that one another address first. ${kept}`,
        }
        : { outcome: 'failed', account: 'deleted', message: `Microsoft 365 did not restore their account. ${kept}` };
    }
  }

  // An account that is just back is not found for a few seconds.
  for (let tries = 0; ; tries++) {
    const now = await microsoftStanding(id);
    if (now.state === 'present') return { outcome: 'restored', suspended: now.suspended };
    if (tries >= 2) return { outcome: 'restored', suspended: null };
    await new Promise((resolve) => setTimeout(resolve, retryMs));
  }
}

/**
 * Brings the person's Microsoft 365 account back when it is deleted, and records
 * how it stands. Never throws: the rest of a restore does not depend on it.
 */
export async function restoreMicrosoftAccount(
  organizationId: string, person: { id: string; email: string; hasGoogle: boolean }, link: MicrosoftLink, retryMs = 2_000,
): Promise<MicrosoftRestore | null> {
  const id = asMicrosoftAccountId(link.external_id);
  if (!id) return null;
  try {
    const result = await ask(organizationId, id, link.email ?? person.email, retryMs);
    if (result.outcome === 'restored' || result.outcome === 'not_deleted') {
      // As a sync files it: a blocked account suspends only a person Microsoft alone holds.
      const state = result.suspended === null ? (link.platform_state === 'deleted' ? 'active' : undefined)
        : result.suspended && !person.hasGoogle ? 'suspended' : 'active';
      await upsertPlatformAccount({ organization_id: organizationId, source: 'microsoft_365', external_id: link.external_id, person_id: person.id, platform_state: state });
    } else if ('account' in result && result.account === 'gone') {
      await unlinkPlatformAccount(person.id, 'microsoft_365');
      await liftPlatformSuspension(person.id, 'microsoft_365');
    } else if ('account' in result && result.account === 'deleted') {
      await recordMicrosoftDeleted(person.id);
    }
    return result;
  } catch (error: any) {
    logger.error('Restoring a Microsoft 365 account did not finish', { error: error?.message });
    return { outcome: 'failed', account: 'unknown', message: `Helios could not finish restoring their Microsoft 365 account. ${AGAIN}` };
  }
}

/** For a person who stays: their Microsoft 365 account is deleted, and that alone keeps nobody out of Helios. */
export async function recordMicrosoftDeleted(personId: string): Promise<void> {
  await db.inTransaction(async () => {
    await setPlatformState(personId, 'microsoft_365', 'deleted');
    await liftPlatformSuspension(personId, 'microsoft_365');
  });
}
