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

/** An address whose entries are the person's: all of them, or (`before`) those made until then. */
export interface HeldAddress { email: string; before: string | null }

export interface KeptByAddress {
  organizationId: string;
  personId: string;
  /** Their Google account id: Google names each allowed app's user by it. */
  googleId: string | null;
  /** Where what is theirs can be, most recent first. */
  held: HeldAddress[];
  /** Every address Helios knows the person had. */
  former: string[];
  newEmail: string;
  /** The new address was not the person's until now, so what is kept under it is a former holder's. */
  arrives: boolean;
}

/** How many entries were removed because they are not known to be this person's. */
export interface RemovedEntries { first_passwords: number; app_grants: number }

/**
 * Moves what Helios keeps under a person's old addresses to the new one: the
 * first Google password an administrator can still reveal, the outside apps
 * the person allowed, messages a mail search found in their mailbox, and
 * scheduled actions that have not run. An address can have had other holders,
 * so only what is shown to be this person's goes with them. A first password or
 * app grant that cannot be shown to be anyone's is removed, so it does not wait
 * for the next holder. History (sign-ins, logs, snapshots) keeps the address it
 * was written with.
 */
export async function moveKeptByAddress(kept: KeptByAddress, q: Queryable = db): Promise<RemovedEntries> {
  const { organizationId, personId, googleId, newEmail } = kept;
  const held = kept.held.map((h) => ({ ...h, email: lower(h.email) }))
    .filter((h, i, everyone) => h.email && h.email !== lower(newEmail) && everyone.findIndex((e) => e.email === h.email) === i);
  const params = [organizationId, personId, newEmail, held.map((h) => h.email), held.map((h) => h.before)];
  const from = 'unnest($4::text[], $5::timestamptz[]) WITH ORDINALITY AS h(email, before, place)';
  /** The entry was made while the person had the address, and nobody else had it since, or since `cleared`. */
  const theirs = (made: string, cleared = 'NULL') => `(h.before IS NULL OR ${made} <= h.before) AND NOT EXISTS (
    SELECT 1 FROM people o WHERE o.organization_id = $1 AND o.id <> $2 AND lower(o.email) = h.email
       AND (o.deleted_at IS NULL OR o.deleted_at >= GREATEST(${made}, ${cleared})))`;
  /** When Helios gave the person this address: what former holders had left there was removed then (below). */
  const arrived = `(SELECT max(l.created_at) FROM audit_logs l
    WHERE l.organization_id = $1 AND l.target_type = 'person' AND l.target_id = $2::uuid::text AND l.action = '${EMAIL_CHANGE_ACTION}'
      AND l.changes_after->'saved_in_helios' = 'true' AND lower(l.changes_after->>'email') = h.email
      AND lower(l.changes_before->>'email') IS DISTINCT FROM h.email)`;
  const removed: RemovedEntries = { first_passwords: 0, app_grants: 0 };

  if (kept.arrives) {
    removed.first_passwords += (await q.query(
      'DELETE FROM user_initial_passwords WHERE organization_id = $1 AND lower(user_email) = lower($2) RETURNING id', [organizationId, newEmail])).rows.length;
    removed.app_grants += (await q.query(
      `DELETE FROM user_oauth_tokens WHERE organization_id = $1 AND lower(user_email) = lower($2) AND (user_key IS NULL OR user_key IS DISTINCT FROM $3)
       RETURNING id`, [organizationId, newEmail, googleId])).rows.length;
  }
  if (held.length > 0) {
    // Where both addresses have an entry, the latest one stays.
    for (const { table, time, own, same, more, count, unnamed } of [
      {
        table: 'user_initial_passwords', time: 'created_at', own: theirs('mine.created_at', arrived), same: '', more: [] as unknown[],
        count: 'first_passwords' as const, unnamed: '',
      },
      {
        table: 'user_oauth_tokens', time: 'synced_at', same: 'AND mine.client_id = other.client_id', more: [googleId],
        own: `(mine.user_key = $6 OR (mine.user_key IS NULL AND ${theirs('mine.synced_at', arrived)}))`,
        count: 'app_grants' as const, unnamed: 'AND (mine.user_key IS NULL OR mine.user_key = $5)',
      },
    ]) {
      const mine = `FROM ${table} mine JOIN ${from} ON lower(mine.user_email) = h.email WHERE mine.organization_id = $1 AND ${own} ${same}`;
      await q.query(
        `DELETE FROM ${table} other WHERE other.organization_id = $1 AND lower(other.user_email) = lower($3)
            AND EXISTS (SELECT 1 ${mine} AND mine.${time} >= other.${time})`, [...params, ...more]);
      await q.query(
        `UPDATE ${table} other SET user_email = $3
          WHERE other.organization_id = $1 AND other.id = (SELECT mine.id ${mine} ORDER BY h.place LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM ${table} mine WHERE mine.organization_id = $1 AND lower(mine.user_email) = lower($3) ${same})`, [...params, ...more]);
      // Left there: another's, or nobody can tell. It stays only for someone who has the address now.
      removed[count] += (await q.query(
        `DELETE FROM ${table} mine USING unnest($3::text[], $4::timestamptz[]) AS h(email, before)
          WHERE mine.organization_id = $1 AND lower(mine.user_email) = h.email AND (h.before IS NULL OR mine.${time} <= h.before) ${unnamed}
            AND NOT EXISTS (SELECT 1 FROM people o WHERE o.organization_id = $1 AND o.id <> $2 AND lower(o.email) = h.email AND o.deleted_at IS NULL)
          RETURNING mine.id`, [organizationId, personId, params[3], params[4], ...more])).rows.length;
    }
    await q.query(
      `UPDATE mail_search_matches found SET mailbox = $3 FROM ${from}
        WHERE found.organization_id = $1 AND lower(found.mailbox) = h.email AND ${theirs('found.created_at')}`, params);
  }
  // These name the person themselves.
  await q.query(
    `UPDATE scheduled_user_actions SET target_email = $4
      WHERE organization_id = $1 AND user_id = $2 AND status = 'pending' AND lower(target_email) = ANY($3::text[])`,
    [organizationId, personId, kept.former.map(lower).filter((e) => e && e !== lower(newEmail)), newEmail],
  );
  return removed;
}

const addressesOf = (asked: { email?: string; accounts?: AccountToChange[] } | null): string[] =>
  [asked?.email, ...(asked?.accounts ?? []).flatMap((a) => a.old_emails ?? [])].map(lower).filter(Boolean);

/**
 * The addresses of changes Helios never saved (it stopped, or could not write),
 * each with the time that change began: until then the address was the person's.
 */
export async function addressesLeftBehind(organizationId: string, personId: string, q: Queryable = db): Promise<HeldAddress[]> {
  const r = await q.query(
    `SELECT changes_before, created_at::text AS began FROM audit_logs
      WHERE organization_id = $1 AND target_type = 'person' AND target_id = $2 AND action = $3 || '.requested'
        AND chain_seq > COALESCE((SELECT max(chain_seq) FROM audit_logs
                                   WHERE organization_id = $1 AND target_type = 'person' AND target_id = $2 AND action = $3
                                     AND changes_after->'saved_in_helios' = 'true'), 0)
      ORDER BY chain_seq DESC`,
    [organizationId, personId, EMAIL_CHANGE_ACTION],
  );
  return r.rows.flatMap((row: { changes_before: Parameters<typeof addressesOf>[0]; began: string }) =>
    addressesOf(row.changes_before).map((email) => ({ email, before: row.began })));
}

/** Every address Helios was asked to change this person from, latest first. */
export async function formerAddresses(organizationId: string, personId: string, q: Queryable = db): Promise<string[]> {
  const r = await q.query(
    `SELECT changes_before FROM audit_logs
      WHERE organization_id = $1 AND target_type = 'person' AND target_id = $2 AND action = $3
      ORDER BY chain_seq DESC`,
    [organizationId, personId, `${EMAIL_CHANGE_ACTION}.requested`],
  );
  return [...new Set(r.rows.flatMap((row: { changes_before: Parameters<typeof addressesOf>[0] }) => addressesOf(row.changes_before)))] as string[];
}

type LoggedAccount = AccountToChange & { outcome?: string };

/**
 * The changes of this account within the window that are known to have been
 * made, first one first. A change without a recorded result (it is still
 * running, or Helios stopped) counts for a name only when this very account is
 * stored with the new one: what another account of the person shows proves
 * nothing about it.
 */
async function confirmedChanges(organizationId: string, source: PlatformSource, externalId: string, q: Queryable): Promise<AccountToChange[]> {
  const logged = (await q.query(
    `SELECT action, changes_before, changes_after FROM audit_logs
      WHERE organization_id = $1 AND created_at > now() - $2::interval
        AND action IN ($3, $3 || '.requested') AND changes_before->'accounts' @> $4::jsonb
      ORDER BY chain_seq`,
    [organizationId, staleListing.window, EMAIL_CHANGE_ACTION, JSON.stringify([{ source, external_id: externalId }])],
  )).rows as Array<{ action: string; changes_before: { accounts: LoggedAccount[] }; changes_after: { accounts?: LoggedAccount[] } | null }>;
  if (logged.length === 0) return [];
  const mine = (accounts: LoggedAccount[] | undefined) => accounts?.find((a) => a.source === source && a.external_id === externalId);
  const stored = (await q.query(
    `SELECT pa.email AS platform_email, COALESCE(g.email, m.upn) AS sign_in_name, COALESCE(g.email, m.email) AS email
       FROM platform_accounts pa
       LEFT JOIN gw_synced_users g ON pa.source = 'google_workspace' AND g.organization_id = pa.organization_id AND g.google_id = pa.external_id
       LEFT JOIN ms_synced_users m ON pa.source = 'microsoft_365' AND m.organization_id = pa.organization_id AND m.ms_id = pa.external_id
      WHERE pa.organization_id = $1 AND pa.source = $2 AND pa.external_id = $3`,
    [organizationId, source, externalId],
  )).rows[0] as { platform_email: string | null; sign_in_name: string | null; email: string | null } | undefined;
  const has = (kind: AccountNameKind, address: string) =>
    (source === 'google_workspace' || kind === 'sign_in_name' ? [stored?.platform_email, stored?.sign_in_name] : [stored?.email])
      .some((name) => lower(name) === lower(address));

  return logged.flatMap((row, i) => {
    const change = mine(row.changes_before.accounts)!;
    if (row.action === EMAIL_CHANGE_ACTION) return mine(row.changes_after?.accounts)?.outcome === 'changed' ? [change] : [];
    if (logged[i + 1]?.action === EMAIL_CHANGE_ACTION) return []; // its result says it
    const names = change.names.filter((kind) => has(kind, change.new_email));
    return names.length > 0 ? [{ ...change, names }] : [];
  });
}

/**
 * The names an account has, when a listing still shows an address Helios
 * changed a short while ago; null when the listing is right. A list from
 * before several changes is followed through all of them.
 */
export async function namesAfterChange(
  organizationId: string, source: PlatformSource, externalId: string, shown: { email: string; signInName: string }, q: Queryable = db,
): Promise<AccountNamesNow | null> {
  const names = { email: shown.email, signInName: shown.signInName };
  for (const change of await confirmedChanges(organizationId, source, externalId, q)) {
    // At Google the one name is both.
    const now = (kind: AccountNameKind, value: string) =>
      (change.names.includes(source === 'google_workspace' ? 'email' : kind) && change.old_emails.includes(lower(value)) ? change.new_email : value);
    names.email = now('email', names.email);
    names.signInName = now('sign_in_name', names.signInName);
  }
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

/** What a change of a person's email left with an old address: an account, or what they sign in to Helios with. */
export interface UnfinishedChange { source: PlatformSource | 'helios'; old_emails: string[] }

/**
 * What the change to this person's address did not finish, as far as Helios
 * knows from the last sync. The address can have come here through a sync, after
 * a change that was not confirmed or whose result was never recorded.
 */
export async function unfinishedChange(organizationId: string, personId: string, email: string | null, q: Queryable = db): Promise<UnfinishedChange[]> {
  const change = (await q.query(
    `SELECT asked.changes_before AS asked, answer.changes_after AS answer FROM audit_logs asked
       LEFT JOIN LATERAL (
         SELECT next.action, next.changes_after FROM audit_logs next
          WHERE next.organization_id = $1 AND next.target_type = 'person' AND next.target_id = $2
            AND next.action IN ($3, $3 || '.requested') AND next.chain_seq > asked.chain_seq
          ORDER BY next.chain_seq LIMIT 1) answer ON answer.action = $3
      WHERE asked.organization_id = $1 AND asked.target_type = 'person' AND asked.target_id = $2
        AND asked.action = $3 || '.requested' AND lower(asked.changes_before->>'new_email') = lower($4)
      ORDER BY asked.chain_seq DESC LIMIT 1`,
    [organizationId, personId, EMAIL_CHANGE_ACTION, email],
  )).rows[0] as {
    asked: { accounts?: LoggedAccount[]; helios_sign_in?: string }; answer: { saved_in_helios?: boolean; accounts?: LoggedAccount[] } | null;
  } | undefined;
  if (!change) return [];
  const unfinished: UnfinishedChange[] = [];
  for (const { source, external_id: id, old_emails: old } of change.asked.accounts ?? []) {
    if (change.answer?.accounts?.some((a) => a.source === source && a.external_id === id && a.outcome === 'changed')) continue;
    const still = await q.query(
      `SELECT 1 FROM platform_accounts pa
         LEFT JOIN ms_synced_users m ON pa.source = 'microsoft_365' AND m.organization_id = pa.organization_id AND m.ms_id = pa.external_id
        WHERE pa.organization_id = $1 AND pa.person_id = $2 AND pa.source = $3 AND pa.external_id = $4 AND pa.platform_state <> 'deleted'
          AND (lower(pa.email) = ANY($5::text[]) OR lower(m.email) = ANY($5::text[]))`,
      [organizationId, personId, source, id, old],
    );
    if (still.rows.length > 0) unfinished.push({ source, old_emails: old });
  }
  const signIn = change.asked.helios_sign_in;
  if (signIn && !change.answer?.saved_in_helios) {
    const still = await q.query(`SELECT email FROM accounts WHERE person_id = $1 AND status <> 'deleted' AND lower(email) = lower($2)`, [personId, signIn]);
    if (still.rows.length > 0) unfinished.push({ source: 'helios', old_emails: [still.rows[0].email] });
  }
  return unfinished;
}
