/**
 * The transfers of files Helios started, as its own records have them: for when
 * Google cannot be asked, because the permission for transfers was taken away.
 *
 * Every way in Helios to start one leaves a record of the account it is from:
 *   - The Google relay (`gw transfer`, the API proxy, a person's transfer, a
 *     block): its two audit rows, the call and its outcome (lib/proxy-audit.ts).
 *   - An offboarding and a paired MTP: `recordTransfer` below, the lifecycle log
 *     of the step, and the audit row of the MTP request.
 * One started elsewhere leaves none.
 */
import { randomUUID } from 'crypto';
import { db } from '../database/connection.js';
import { securityAudit, type AuditLogEntry } from '../services/security-audit.service.js';
import { formerAddresses } from './account-address.js';
import { mayStillMove } from './offboarding-keeps-data.js';
import type { GoogleAccount, GoogleAccountId } from './vendor-account.js';

const TRANSFERS = 'admin/datatransfer/v1/transfers';
const STARTS = 'data_transfer.create';
const ENDS = 'data_transfer.finish';
const ACCOUNT = 'google_account';
const lower = (value: unknown): string => String(value ?? '').trim().toLowerCase();

/** Who a transfer is asked for by. */
export type TransferActor = Pick<AuditLogEntry, 'actorType' | 'actorId' | 'actorEmail' | 'context'>;

/** Google did not take it: it answered the request, or the request for a token, with a refusal. */
const refused = (status: unknown): boolean => Number(status) >= 400 && Number(status) < 500 && Number(status) !== 408;

/** Records a transfer before Google is asked for it. Throws when it cannot be recorded: then it is not asked for. */
export async function recordTransfer(
  organizationId: string, from: GoogleAccount, to: GoogleAccountId, applicationIds: string[], by: TransferActor,
) {
  const entry = {
    ...by, organizationId, actionCategory: 'admin' as const, targetType: ACCOUNT, targetId: from.id, targetIdentifier: from.primaryEmail,
    requestId: randomUUID(), changesBefore: { new_owner_id: to, application_ids: applicationIds },
  };
  await securityAudit.logRequired({ ...entry, action: `${STARTS}.requested`, outcome: 'success' });
  return {
    notTaken: (error: any) => securityAudit.log({
      ...entry, action: STARTS, outcome: 'failure', errorMessage: String(error?.message),
      changesAfter: { not_started: refused(error?.response?.status ?? error?.code ?? error?.status) },
    }),
    taken: (transferId: string | null) => securityAudit.log({ ...entry, action: STARTS, outcome: 'success', changesAfter: { transfer_id: transferId } }),
    over: (transferId: string | null, status: string) => securityAudit.log({
      ...entry, action: ENDS, outcome: status === 'failed' ? 'failure' : 'success', changesAfter: { transfer_id: transferId, transfer_status: status },
    }),
  };
}

/** What a relayed call says of one transfer, for its audit row: which one it started, or whether the one it read is over. */
export function relayedTransfer(method: string, path: string, answer: any): { id: string; over?: boolean } | null {
  const id = typeof answer?.id === 'string' ? answer.id : null;
  if (!id) return null;
  if (method === 'POST' && path.replace(/\/$/, '') === TRANSFERS) return { id };
  return method === 'GET' && path === `${TRANSFERS}/${id}` ? { id, over: !mayStillMove(answer) } : null;
}

/** A transfer that is not recorded as over. `id`: null when Google's number for it is not on record. */
export interface StartedTransfer { id: string | null; asked_at: Date }

/** Every address Helios knows the account had, and the people it is linked to. */
async function knownAs(organizationId: string, id: GoogleAccountId, now: string[]): Promise<{ addresses: string[]; people: string[] }> {
  const copies = await db.query('SELECT email, raw_data FROM gw_synced_users WHERE organization_id = $1 AND google_id = $2', [organizationId, id]);
  const links = await db.query(
    `SELECT pa.email, pa.person_id, pd.email AS person_email FROM platform_accounts pa LEFT JOIN person_directory pd ON pd.id = pa.person_id
      WHERE pa.organization_id = $1 AND pa.source = 'google_workspace' AND pa.external_id = $2`, [organizationId, id]);
  const people: string[] = links.rows.map((l: any) => l.person_id).filter(Boolean);
  const former = (await Promise.all(people.map((person) => formerAddresses(organizationId, person)))).flat();
  const aliases = copies.rows.flatMap((c: any) => [c.email, ...[c.raw_data?.aliases, c.raw_data?.nonEditableAliases].flatMap((a) => (Array.isArray(a) ? a : []))]);
  const all = [...now, ...aliases, ...links.rows.flatMap((l: any) => [l.email, l.person_email]), ...former];
  return { addresses: [...new Set(all.map(lower).filter(Boolean))], people };
}

/** The account a relayed transfer is from, as the caller named it. Google reads the field in either spelling. */
const oldOwnerIn = (body: unknown): string => lower(Object.entries(body && typeof body === 'object' ? body : {})
  .find(([field]) => field.toLowerCase().replace(/_/g, '') === 'oldowneruserid')?.[1]);

/**
 * The transfers from this account that Helios's records do not show as completed
 * or failed, latest first. `addresses`: what the account is called now. Throws
 * when a record cannot be read.
 */
export async function transfersNotOver(organizationId: string, id: GoogleAccountId, addresses: string[]): Promise<StartedTransfer[]> {
  const known = await knownAs(organizationId, id, addresses);
  const started: StartedTransfer[] = [];
  const over = new Set<string>();

  const relayed = await db.query(
    `SELECT asked.created_at, asked.changes_after->'body' AS body, answer.changes_after AS answer
       FROM audit_logs asked
       LEFT JOIN audit_logs answer ON answer.organization_id = asked.organization_id AND answer.target_type = asked.target_type
        AND answer.target_id = asked.target_id AND answer.action = 'google_api.post'
        AND answer.changes_after->'_audit'->>'request_id' = asked.changes_after->'_audit'->>'request_id'
      WHERE asked.organization_id = $1 AND asked.target_type = 'google_api' AND asked.target_id IN ($2, $2 || '/') AND asked.action = 'google_api.post.requested'`,
    [organizationId, TRANSFERS]);
  for (const { created_at: at, body, answer } of relayed.rows) {
    const named = oldOwnerIn(body);
    // Named by an address, the account was read at Google for the call: its id is on record too.
    const read: unknown[] = Array.isArray(answer?.account_ids) ? answer.account_ids : [];
    if (named !== id && !(named.includes('@') && (read.includes(id) || known.addresses.includes(named)))) continue;
    if (refused(answer?.status_code) || answer?._audit?.error === 'target-unread') continue;
    started.push({ id: answer?.transfer?.id ?? null, asked_at: at });
  }

  const own = await db.query(
    `SELECT asked.created_at, answer.changes_after AS answer FROM audit_logs asked
       LEFT JOIN audit_logs answer ON answer.organization_id = asked.organization_id AND answer.target_type = asked.target_type
        AND answer.target_id = asked.target_id AND answer.action = $3
        AND answer.changes_after->'_audit'->>'request_id' = asked.changes_after->'_audit'->>'request_id'
      WHERE asked.organization_id = $1 AND asked.target_type = '${ACCOUNT}' AND asked.target_id = $2 AND asked.action = $3 || '.requested'`,
    [organizationId, id, STARTS]);
  for (const { created_at: at, answer } of own.rows) {
    if (answer?.not_started !== true) started.push({ id: answer?.transfer_id ?? null, asked_at: at });
  }

  const steps = await db.query(
    `SELECT executed_at, details FROM user_lifecycle_logs
      WHERE organization_id = $1 AND action_step = 'transfer_drive_files' AND status IN ('success', 'failed')
        AND (details->>'google_account_id' = $2
          OR details->>'google_account_id' IS NULL AND (user_id::text = ANY($3::text[]) OR lower(user_email) = ANY($4::text[])))`,
    [organizationId, id, known.people, known.addresses]);
  const requests = await db.query(
    `SELECT created_at AS executed_at, changes_after->'transfer' AS details FROM audit_logs
      WHERE organization_id = $1 AND target_type = 'workspace_user' AND lower(target_name) = ANY($2::text[])
        AND jsonb_typeof(changes_after->'transfer') = 'object'`,
    [organizationId, known.addresses]);
  for (const { executed_at: at, details } of [...steps.rows, ...requests.rows]) {
    const transferId: string | null = details?.transfer_id ?? null;
    if (details?.transfer_confirmed === true) {
      if (transferId) over.add(transferId);
    } else if (transferId || details?.transferred === true) {
      started.push({ id: transferId, asked_at: at });
    }
  }

  const ends = await db.query(
    `SELECT changes_after->>'transfer_id' AS id FROM audit_logs
      WHERE organization_id = $1 AND target_type = '${ACCOUNT}' AND target_id = $2 AND action = $3`,
    [organizationId, id, ENDS]);
  const followed = await db.query(
    `SELECT changes_after->'transfer'->>'id' AS id FROM audit_logs
      WHERE organization_id = $1 AND target_type = 'google_api' AND target_id = ANY($2::text[]) AND action = 'google_api.get'
        AND changes_after->'transfer'->'over' = 'true'`,
    [organizationId, started.flatMap((t) => (t.id ? [`${TRANSFERS}/${t.id}`] : []))]);
  for (const row of [...ends.rows, ...followed.rows]) if (row.id) over.add(row.id);

  const seen = new Set<string>();
  return started.filter((t) => t.id === null || !over.has(t.id) && !seen.has(t.id) && !!seen.add(t.id))
    .sort((a, b) => new Date(b.asked_at).getTime() - new Date(a.asked_at).getTime());
}
