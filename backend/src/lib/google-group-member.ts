/**
 * The name a Google group call uses for a person. Linked to a Google
 * Workspace account: that account, by its id, or by the primary address
 * Google gives for that id where only an address is taken (adding a member).
 * Not linked (someone outside the workspace): the address Helios has on file,
 * held to the target rule like any other address.
 */
import { db } from '../database/connection.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { checkKnownTarget } from './account-guard.js';
import { asGoogleAccountId, NOT_AN_ACCOUNT_ID } from './vendor-account.js';

export type GroupMemberName = { ok: true; name: string } | { ok: false; error: string };

export async function googleGroupMember(
  organizationId: string, person: { id: string; email: string }, actorAccountId: string, change: 'add' | 'remove',
): Promise<GroupMemberName> {
  const linked = (await db.query(
    `SELECT google_workspace_id FROM person_directory WHERE id = $1 AND organization_id = $2`,
    [person.id, organizationId],
  )).rows[0]?.google_workspace_id;
  if (!linked) {
    const decision = await checkKnownTarget(actorAccountId, person.email);
    return decision.ok ? { ok: true, name: person.email } : { ok: false, error: decision.error ?? 'You cannot change this person.' };
  }
  const id = asGoogleAccountId(linked);
  if (!id) return { ok: false, error: NOT_AN_ACCOUNT_ID };
  if (change === 'remove') return { ok: true, name: id };
  const answer = await googleWorkspaceService.readAccount(organizationId, id);
  return answer.ok === false ? { ok: false, error: answer.message } : { ok: true, name: answer.account.primaryEmail };
}
