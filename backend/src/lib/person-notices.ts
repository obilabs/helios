/**
 * What the admin should be told after a write on a person, when the write's
 * reply cannot say it.
 *
 * The write routes answer core's strict person item (`{ data: person }`), which
 * has no room for "restored in Helios only" or "the snapshot was not taken".
 * Those notes are kept here and served on Helios's own
 * `GET /organization/users/:id/details` as `notices`, which the screens read
 * right after the write.
 *
 * Each write replaces the notes of its own kind (create, delete, restore, link,
 * status), so a screen shows only what the latest write of that kind said. Notes are kept
 * in memory for a day: like the Google set-up window (lib/google-setup.ts),
 * they are a courtesy to the admin who just acted, not a record. The audit log
 * is the record. A restart forgets them.
 *
 * A notice never carries a password or any other secret; the first Google
 * password is only ever named ("can be revealed once"), never included.
 */

export type NoticeAction = 'create' | 'delete' | 'restore' | 'link' | 'status';

export type PersonNoticeCode =
  | 'initial_password_available'
  | 'microsoft_upn_differs'
  | 'snapshot_not_taken'
  | 'restored_helios_only'
  | 'restored_relinked'
  | 'recreated_from_snapshot'
  | 'google_restored'
  | 'google_account_gone'
  | 'offboarding_cancelled'
  | 'offboarding_planned'
  | 'offboarding_deletion_sent'
  | 'microsoft_restored'
  | 'microsoft_not_deleted'
  | 'microsoft_not_restored'
  | 'still_suspended';

/** How a restore went at one provider. `not_possible`: trying the same again does not help. */
export type RestoreOutcome = 'restored' | 'new_account' | 'linked_existing' | 'not_deleted' | 'not_possible' | 'failed';

export interface NewNotice {
  code: PersonNoticeCode;
  message: string;
  /** Only on what a restore did at a provider. */
  provider?: 'google_workspace' | 'microsoft_365';
  outcome?: RestoreOutcome;
}

export interface PersonNotice extends NewNotice {
  action: NoticeAction;
  created_at: string;
}

const KEEP_MS = 24 * 60 * 60 * 1000;

/** organizationId/personId -> action -> the notes the latest write of that kind left. */
const kept = new Map<string, Map<NoticeAction, { at: number; notices: PersonNotice[] }>>();

const key = (organizationId: string, personId: string) => `${organizationId}/${personId}`;

/** Replaces the notes a write of this kind left on the person (none clears them). */
export function setNotices(
  organizationId: string,
  personId: string,
  action: NoticeAction,
  notices: NewNotice[],
  now: number = Date.now(),
): void {
  const k = key(organizationId, personId);
  const byAction = kept.get(k) ?? new Map();
  if (notices.length === 0) {
    byAction.delete(action);
  } else {
    const created_at = new Date(now).toISOString();
    byAction.set(action, { at: now, notices: notices.map((n) => ({ action, ...n, created_at })) });
  }
  if (byAction.size === 0) kept.delete(k);
  else kept.set(k, byAction);
}

/** The notes still kept for a person, oldest write first. */
export function noticesFor(organizationId: string, personId: string, now: number = Date.now()): PersonNotice[] {
  const k = key(organizationId, personId);
  const byAction = kept.get(k);
  if (!byAction) return [];
  for (const [action, entry] of byAction) {
    if (now - entry.at > KEEP_MS) byAction.delete(action);
  }
  if (byAction.size === 0) {
    kept.delete(k);
    return [];
  }
  return [...byAction.values()].sort((a, b) => a.at - b.at).flatMap((e) => e.notices);
}

/** For tests. */
export function resetNotices(): void {
  kept.clear();
}
