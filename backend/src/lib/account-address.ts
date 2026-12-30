/**
 * What Helios stores of an outside account's address, when the address
 * changes: the platform account, the synced copy of the account (which the
 * target rule reads), and what is kept under a person's address elsewhere.
 *
 * It also knows a listing that is behind. Google and Microsoft can go on
 * listing an account under its old address for a while after a change, and a
 * sync that began before the change holds the old list. For staleListing.window
 * after Helios changed an address, a listing that still shows the old one is
 * read as the new one, so a sync does not take the change back. The changes
 * are read from the audit log, which records each one before it is made.
 */
import { db } from '../database/connection.js';
import { withGraphNames } from './microsoft-graph-user.js';
import type { PlatformSource, Queryable } from './person-store.js';

/** The audited action; its request row is this plus ".requested". */
export const EMAIL_CHANGE_ACTION = 'person.email.update';

/** Google says a change can take 10 minutes to reach every service; Microsoft gives no figure. */
export const staleListing = { window: '1 hour' };

export type AccountNameKind = 'email' | 'sign_in_name';

/** One account of an email change, as it is confirmed and as the audit log keeps it. */
export interface AccountToChange {
  source: PlatformSource;
  external_id: string;
  /** Which of its names change: at Google the primary address; at Microsoft the sign-in name, the mail address or both. */
  names: AccountNameKind[];
  old_emails: string[];
  new_email: string;
}

/** The names an account has now. `addresses`: every address it answers to, when the vendor gave them. */
export interface AccountNamesNow {
  email: string | null;
  signInName: string;
  addresses?: string[];
}

const lower = (value: unknown): string => String(value ?? '').trim().toLowerCase();
const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

/** The stored Google record with the address the account has now; the one it had stays as an alias. */
function withGoogleNames(record: Record<string, unknown>, now: AccountNamesNow): Record<string, unknown> {
  const primary = now.signInName;
  const fixed = list(record.nonEditableAliases);
  const known = now.addresses ?? [...list(record.aliases), String(record.primaryEmail ?? '')];
  const aliases = [...new Set(known.filter((a) => a && lower(a) !== lower(primary) && !fixed.some((f) => lower(f) === lower(a))))];
  return {
    ...record,
    primaryEmail: primary,
    aliases,
    ...(Array.isArray(record.emails)
      ? { emails: record.emails.map((e: Record<string, unknown> | null) => (e?.primary === true ? { ...e, address: primary } : e)) }
      : {}),
  };
}

/** Writes an account's names where Helios keeps them: the platform account and the synced copy. */
export async function storeAccountNames(
  organizationId: string, source: PlatformSource, externalId: string, now: AccountNamesNow, q: Queryable = db,
): Promise<void> {
  await q.query(
    `UPDATE platform_accounts SET email = $4, last_synced_at = now()
      WHERE organization_id = $1 AND source = $2 AND lower(external_id) = lower($3)`,
    [organizationId, source, externalId, now.signInName],
  );
  if (source === 'google_workspace') {
    const copy = await q.query(
      'SELECT id, raw_data FROM gw_synced_users WHERE organization_id = $1 AND google_id = $2 FOR UPDATE', [organizationId, externalId],
    );
    for (const row of copy.rows) {
      await q.query('UPDATE gw_synced_users SET email = $2, raw_data = $3, updated_at = now() WHERE id = $1',
        [row.id, now.signInName, JSON.stringify(withGoogleNames(row.raw_data ?? {}, now))]);
    }
    return;
  }
  const copy = await q.query(
    'SELECT id, raw_data FROM ms_synced_users WHERE organization_id = $1 AND lower(ms_id) = lower($2) FOR UPDATE', [organizationId, externalId],
  );
  for (const row of copy.rows) {
    const addresses = now.addresses ?? [now.signInName, now.email ?? ''].filter(Boolean);
    // Without its hash the next sync writes the row again from what Microsoft sends.
    await q.query('UPDATE ms_synced_users SET upn = $2, email = $3, raw_data = $4, sync_hash = NULL, updated_at = now() WHERE id = $1',
      [row.id, now.signInName, now.email, JSON.stringify(withGraphNames(row.raw_data, { sign_in_name: now.signInName, email: now.email, addresses }))]);
  }
}

/**
 * Moves what Helios keeps under a person's old addresses to the new one: the
 * first Google password an administrator can still reveal, the outside apps
 * the person allowed, messages a mail search found in their mailbox, and
 * scheduled actions that have not run. History (sign-ins, logs, snapshots) keeps the
 * address it was written with.
 */
export async function moveKeptByAddress(
  organizationId: string, personId: string, oldEmails: string[], newEmail: string, q: Queryable = db,
): Promise<void> {
  const old = [...new Set(oldEmails.map(lower))].filter((e) => e && e !== lower(newEmail));
  if (old.length === 0) return;
  // Something kept under both: what the person had goes with them, in place of
  // what a former holder of the new address left.
  for (const [table, extra] of [['user_initial_passwords', ''], ['user_oauth_tokens', 'AND mine.client_id = kept.client_id']] as const) {
    await q.query(
      `DELETE FROM ${table} kept
        WHERE kept.organization_id = $1 AND lower(kept.user_email) = lower($3)
          AND EXISTS (SELECT 1 FROM ${table} mine
                       WHERE mine.organization_id = $1 AND lower(mine.user_email) = ANY($2::text[]) ${extra})`,
      [organizationId, old, newEmail],
    );
    await q.query(
      `UPDATE ${table} moved SET user_email = $3
        WHERE moved.organization_id = $1 AND lower(moved.user_email) = ANY($2::text[])
          AND moved.id = (SELECT mine.id FROM ${table} mine
                           WHERE mine.organization_id = $1 AND lower(mine.user_email) = ANY($2::text[])
                             ${extra.replace('kept', 'moved')}
                           ORDER BY array_position($2::text[], lower(mine.user_email)) LIMIT 1)`,
      [organizationId, old, newEmail],
    );
  }
  await q.query(
    `UPDATE mail_search_matches SET mailbox = $3 WHERE organization_id = $1 AND lower(mailbox) = ANY($2::text[])`,
    [organizationId, old, newEmail],
  );
  await q.query(
    `UPDATE scheduled_user_actions SET target_email = $4
      WHERE organization_id = $1 AND user_id = $2 AND status = 'pending' AND lower(target_email) = ANY($3::text[])`,
    [organizationId, personId, old, newEmail],
  );
}

/** Every address Helios was asked to change this person from, latest first. */
export async function formerAddresses(organizationId: string, personId: string, q: Queryable = db): Promise<string[]> {
  const r = await q.query(
    `SELECT changes_before FROM audit_logs
      WHERE organization_id = $1 AND target_type = 'person' AND target_id = $2 AND action = $3
      ORDER BY chain_seq DESC`,
    [organizationId, personId, `${EMAIL_CHANGE_ACTION}.requested`],
  );
  return [...new Set(r.rows.flatMap((row: { changes_before: { email?: string; accounts?: AccountToChange[] } | null }) =>
    [row.changes_before?.email, ...(row.changes_before?.accounts ?? []).flatMap((a) => a.old_emails ?? [])].map(lower)).filter(Boolean))] as string[];
}

/**
 * The names an account has, when a listing still shows an address Helios
 * changed a short while ago; null when the listing is right. A change that has
 * no recorded result yet counts once Helios itself has the new address.
 */
export async function namesAfterChange(
  organizationId: string, source: PlatformSource, externalId: string, shown: { email: string; signInName: string }, q: Queryable = db,
): Promise<AccountNamesNow | null> {
  const r = await q.query(
    `SELECT action, changes_before, changes_after FROM audit_logs
      WHERE organization_id = $1 AND created_at > now() - $2::interval
        AND action IN ($3, $3 || '.requested') AND changes_before->'accounts' @> $4::jsonb
      ORDER BY chain_seq DESC LIMIT 1`,
    [organizationId, staleListing.window, EMAIL_CHANGE_ACTION, JSON.stringify([{ source, external_id: externalId }])],
  );
  const row = r.rows[0];
  const mine = <T extends { source: string; external_id: string }>(accounts: T[] | undefined): T | undefined =>
    accounts?.find((a) => a.source === source && a.external_id === externalId);
  const change = mine(row?.changes_before?.accounts as AccountToChange[] | undefined);
  if (!change) return null;
  const done = row.action === EMAIL_CHANGE_ACTION
    ? mine(row.changes_after?.accounts as Array<{ source: string; external_id: string; outcome: string }> | undefined)?.outcome === 'changed'
    : (await q.query(
      `SELECT 1 FROM platform_accounts pa LEFT JOIN people p ON p.id = pa.person_id
        WHERE pa.organization_id = $1 AND pa.source = $2 AND pa.external_id = $3
          AND (lower(pa.email) = lower($4) OR lower(p.email) = lower($4))`,
      [organizationId, source, externalId, change.new_email],
    )).rows.length > 0;
  if (!done) return null;
  // At Google the one name is both.
  const now = (kind: AccountNameKind, value: string) =>
    (change.names.includes(source === 'google_workspace' ? 'email' : kind) && change.old_emails.includes(lower(value)) ? change.new_email : value);
  const names = { email: now('email', shown.email), signInName: now('sign_in_name', shown.signInName) };
  return names.email === shown.email && names.signInName === shown.signInName ? null : names;
}

/**
 * After a sync wrote what the platform listed: puts right the accounts whose
 * address Helios changed a short while ago and the list still had wrong, or
 * whose change was made while the sync was writing.
 */
export async function correctStaleCopies(organizationId: string, source: PlatformSource, q: Queryable = db): Promise<void> {
  const changed = await q.query(
    `SELECT DISTINCT pa.external_id, pa.email AS platform_email, COALESCE(g.email, m.email) AS email, COALESCE(g.email, m.upn) AS sign_in_name
       FROM audit_logs l
       CROSS JOIN LATERAL jsonb_array_elements(l.changes_before->'accounts') AS a(account)
       JOIN platform_accounts pa ON pa.organization_id = l.organization_id AND pa.source = $4 AND pa.external_id = a.account->>'external_id'
       LEFT JOIN gw_synced_users g ON pa.source = 'google_workspace' AND g.organization_id = pa.organization_id AND g.google_id = pa.external_id
       LEFT JOIN ms_synced_users m ON pa.source = 'microsoft_365' AND m.organization_id = pa.organization_id AND m.ms_id = pa.external_id
      WHERE l.organization_id = $1 AND l.created_at > now() - $2::interval AND l.action = $3
        AND a.account->>'source' = $4`,
    [organizationId, staleListing.window, `${EMAIL_CHANGE_ACTION}.requested`, source],
  );
  for (const row of changed.rows as Array<{ external_id: string; platform_email: string | null; email: string | null; sign_in_name: string | null }>) {
    const { external_id: id, platform_email: held } = row;
    // The synced copy and the platform account are separate writes: either can be the one that is behind.
    for (const signInName of new Set([row.sign_in_name ?? held, held ?? row.sign_in_name])) {
      if (!signInName) continue;
      const current = await namesAfterChange(organizationId, source, id, { email: row.email ?? signInName, signInName }, q);
      if (!current) continue;
      await storeAccountNames(organizationId, source, id, { ...current, email: row.email || source === 'google_workspace' ? current.email : null }, q);
      break;
    }
  }
}

/** An account the latest change of a person's email left with an old address. */
export interface UnfinishedChange { source: PlatformSource; old_emails: string[] }

/** What the latest change of this person's email did not finish, as far as Helios knows from the last sync. */
export async function unfinishedChange(organizationId: string, personId: string, email: string | null, q: Queryable = db): Promise<UnfinishedChange[]> {
  const last = (await q.query(
    `SELECT changes_after FROM audit_logs
      WHERE organization_id = $1 AND target_type = 'person' AND target_id = $2 AND action = $3 ORDER BY chain_seq DESC LIMIT 1`,
    [organizationId, personId, EMAIL_CHANGE_ACTION],
  )).rows[0]?.changes_after as { accounts?: Array<AccountToChange & { outcome: string }> } | undefined;
  const left = (last?.accounts ?? []).filter((a) => ['not_changed', 'unknown'].includes(a.outcome) && lower(a.new_email) === lower(email));
  const unfinished: UnfinishedChange[] = [];
  for (const { source, external_id: id, old_emails: old } of left) {
    const still = await q.query(
      `SELECT 1 FROM platform_accounts pa
         LEFT JOIN ms_synced_users m ON pa.source = 'microsoft_365' AND m.organization_id = pa.organization_id AND m.ms_id = pa.external_id
        WHERE pa.organization_id = $1 AND pa.person_id = $2 AND pa.source = $3 AND pa.external_id = $4 AND pa.platform_state <> 'deleted'
          AND (lower(pa.email) = ANY($5::text[]) OR lower(m.email) = ANY($5::text[]))`,
      [organizationId, personId, source, id, old],
    );
    if (still.rows.length > 0) unfinished.push({ source, old_emails: old });
  }
  return unfinished;
}
