/**
 * When may the Google sync mark a Helios person deleted because Google did not
 * list their account?
 *
 * The sync used to read one page of up to 500 users and mark every linked
 * person missing from that page as deleted. A directory over 500 lost real
 * people, and a person created seconds earlier (Google's list lags its writes)
 * was marked deleted with no way back: on the next sync Google listed them, but
 * a deleted row was never revived (recorded run, 2026-12-03).
 *
 * Now: the whole directory is read, and absence alone is never enough.
 * - A person linked to Google in the last ABSENCE_GRACE_MS is left alone.
 * - Otherwise Google is asked for that one account; only "not found" counts.
 *   Any other answer (found, or an error) leaves the person as they are.
 * - The sync records ABSENT_FROM_GOOGLE on the rows it marks, and brings such a
 *   row back when Google lists the account again. A person an admin deleted
 *   has no reason recorded and is never brought back by the sync.
 */

export const ABSENCE_GRACE_MS = 10 * 60_000;
export const ABSENT_FROM_GOOGLE = 'absent_from_google';

export type GoogleAccountAnswer = 'present' | 'gone' | 'unknown';

/** True while a newly linked person is too fresh to judge by Google's list. */
export function withinAbsenceGrace(linkedAt: Date | string | null | undefined, now: number = Date.now()): boolean {
  if (!linkedAt) return false;
  const t = new Date(linkedAt).getTime();
  return Number.isFinite(t) && now - t < ABSENCE_GRACE_MS;
}

/** Only Google's own "not found" lets the sync mark a person deleted. */
export function shouldMarkDeleted(answer: GoogleAccountAnswer): boolean {
  return answer === 'gone';
}

/** Read Google's answer from an error: 404 (or "not found") means gone; anything else is unknown. */
export function answerFromError(error: any): GoogleAccountAnswer {
  const status = Number(error?.code ?? error?.status ?? error?.response?.status);
  if (status === 404) return 'gone';
  const msg = String(error?.message || '');
  if (/resource not found|not\s*found/i.test(msg) && !Number.isFinite(status)) return 'gone';
  return 'unknown';
}
