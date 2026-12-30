/**
 * Why a person's signature was not synced, in fixed text.
 *
 * The sync stores one of these in `user_signature_status.sync_error`, and
 * the routes answer them (the `sync_failed` refusal, the deployment list,
 * a person's status). What Google or the database said is never stored,
 * served or logged: readers of these screens include roles that do not
 * administer Google Workspace.
 *
 * Kept out of the sync service so a test that replaces the service still gets
 * the real text.
 */
export const SYNC_ERROR = {
  notFound: 'User not found or inactive',
  noAssignment: 'No signature template assigned',
  noTemplate: 'Template not found',
  noMailbox: 'This person is not linked to a Google Workspace account, so there is no mailbox for the signature.',
  renderFailed: 'The template could not be filled in for this person.',
  deployFailed: 'Gmail did not accept the signature. Check that Google Workspace is connected and that this person has a mailbox.',
  removeFailed: 'The signature could not be removed from Gmail. Check that Google Workspace is connected and that this person has a mailbox.',
  failed: 'The signature could not be synced.',
} as const;

const KNOWN: ReadonlySet<string> = new Set(Object.values(SYNC_ERROR));

/**
 * The reason to serve for a stored or returned one: a known fixed text as it
 * is, anything else (a row written before the text was fixed) as the general
 * one. Null stays null.
 */
export function servedSyncError(stored: string | null | undefined): string | null {
  if (stored === null || stored === undefined || stored === '') return null;
  return KNOWN.has(stored) ? stored : SYNC_ERROR.failed;
}
