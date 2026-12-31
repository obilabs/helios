/**
 * The one way Helios writes people (@obilabs/core `people`) and what Helios
 * keeps beside them (`helios_person_details`, `helios_account_preferences`).
 * Read people from the `person_directory` view.
 *
 * A write names fields by their column (core's names for core's fields). The
 * directory lists can also be given by name (`department`, `job_title_name`,
 * `location`, `cost_center_name`, `employment_type_name`): the entry with that name is
 * used, made if it is missing, as a Google or Microsoft 365 sync needs.
 *
 * Two rules every write keeps:
 *   - a reports-to chain never loops (a person is never above themselves);
 *   - a change to a field a signature shows queues that person's deployed
 *     signature again (the sync job renders it with the new value).
 */
import { db } from '../database/connection.js';

export interface Queryable {
  query(text: string, params?: any[]): Promise<any>;
}

/** Columns of core `people` Helios writes. */
export const PEOPLE_COLUMNS = [
  'person_type', 'company_id', 'first_name', 'last_name', 'preferred_name', 'pronouns', 'email',
  'work_phone', 'mobile_phone', 'photo_url', 'job_title_id', 'department_id', 'location_id',
  'employment_type_id', 'cost_center_id', 'reports_to_id', 'employee_id', 'start_date', 'end_date',
  'notes', 'custom_fields', 'tags', 'last_synced_at',
] as const;

/** Columns of helios_person_details. */
export const DETAIL_COLUMNS = [
  'bio', 'timezone', 'preferred_language', 'work_phone_extension', 'professional_designation',
  'professional_designations', 'linkedin_url', 'twitter_url', 'github_username', 'slack_user_id',
  'jumpcloud_user_id', 'associate_id', 'organizational_unit', 'current_status', 'profile_completeness',
  'profile_updated_at', 'alternate_email', 'password_setup_method', 'scheduled_creation_date',
  'sync_to_google', 'sync_to_microsoft365',
] as const;

/** Columns of helios_account_preferences (the person's account; ignored without one). */
export const PREFERENCE_COLUMNS = ['default_view', 'preferences', 'user_preferences'] as const;

/** Directory lists given by name. */
export const LIST_NAMES = ['department', 'job_title_name', 'location', 'cost_center_name', 'employment_type_name'] as const;

type PeopleColumn = (typeof PEOPLE_COLUMNS)[number];
type DetailColumn = (typeof DETAIL_COLUMNS)[number];
type PreferenceColumn = (typeof PREFERENCE_COLUMNS)[number];
type ListName = (typeof LIST_NAMES)[number];

export type PersonFields = Partial<Record<PeopleColumn | DetailColumn | PreferenceColumn | ListName, any>>;

/**
 * The phone and photo fields of a person write body (`POST`/`PUT /organization/users`,
 * `PUT /me/profile`). The API uses the column names (VOCABULARY.md); a route reads these
 * through this type so the old camelCase names cannot be read by mistake.
 */
export interface PersonContactBody {
  mobile_phone?: string | null;
  work_phone?: string | null;
  photo_url?: string | null;
}

/**
 * The directory fields of a person write body that use the shared vocabulary names
 * (`POST`/`PUT /organization/users`). `department_id` and `reports_to_id` are ids; the
 * two `_name` fields are names: the entry with that name is used, made if missing.
 */
export interface PersonDirectoryBody {
  department_id?: string | null;
  /** The person's job title, as text: the job title with that name is used, made if missing. */
  job_title_name?: string | null;
  cost_center_name?: string | null;
  employment_type_name?: string | null;
  /** The person this person reports to (an id; null or empty clears it). */
  reports_to_id?: string | null;
}

/** Fields a signature can show: a change to one queues the person's signature. */
export const SIGNATURE_FIELDS: ReadonlySet<string> = new Set([
  'first_name', 'last_name', 'preferred_name', 'email', 'job_title_id', 'department_id', 'location_id',
  'mobile_phone', 'work_phone', 'work_phone_extension', 'pronouns', 'professional_designation',
  'professional_designations', 'linkedin_url', 'twitter_url', 'photo_url', 'custom_fields',
]);

const LIST_TABLE: Record<ListName, { table: string; column: PeopleColumn }> = {
  department: { table: 'departments', column: 'department_id' },
  job_title_name: { table: 'job_titles', column: 'job_title_id' },
  location: { table: 'locations', column: 'location_id' },
  cost_center_name: { table: 'cost_centers', column: 'cost_center_id' },
  employment_type_name: { table: 'employment_types', column: 'employment_type_id' },
};

const PEOPLE_SET = new Set<string>(PEOPLE_COLUMNS);
const DETAIL_SET = new Set<string>(DETAIL_COLUMNS);
const PREFERENCE_SET = new Set<string>(PREFERENCE_COLUMNS);
const LIST_SET = new Set<string>(LIST_NAMES);
const JSON_COLUMNS = new Set(['custom_fields', 'preferences', 'user_preferences']);

/** A write the store refuses, with a code the routes answer with. */
export class PersonWriteError extends Error {
  constructor(public readonly code: 'reports_to_loop' | 'unknown_field' | 'not_found', message: string) {
    super(message);
    this.name = 'PersonWriteError';
  }
}

function jsonParam(column: string, value: any): any {
  if (value === undefined || value === null) return value ?? null;
  if (JSON_COLUMNS.has(column) && typeof value !== 'string') return JSON.stringify(value);
  return value;
}

/**
 * The id of the directory entry with this name, made if missing. Blank means
 * none (null). A location made here is a site (core: only a site holds people
 * at an address).
 */
export async function listEntryId(q: Queryable, organizationId: string, list: ListName, name: unknown): Promise<string | null> {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text) return null;
  const { table } = LIST_TABLE[list];
  const found = await q.query(
    `SELECT id FROM ${table} WHERE organization_id = $1 AND lower(name) = lower($2) ORDER BY created_at LIMIT 1`,
    [organizationId, text],
  );
  if (found.rows[0]) return found.rows[0].id;
  const made = table === 'locations'
    ? await q.query(
        `INSERT INTO locations (organization_id, name, type) VALUES ($1, $2, 'site') RETURNING id`,
        [organizationId, text],
      )
    : table === 'departments'
      ? await q.query(
          `INSERT INTO departments (organization_id, name) VALUES ($1, $2)
           ON CONFLICT DO NOTHING RETURNING id`,
          [organizationId, text],
        )
      : await q.query(
          `INSERT INTO ${table} (organization_id, name) VALUES ($1, $2)
           ON CONFLICT DO NOTHING RETURNING id`,
          [organizationId, text],
        );
  if (made.rows[0]) return made.rows[0].id;
  const again = await q.query(
    `SELECT id FROM ${table} WHERE organization_id = $1 AND lower(name) = lower($2) ORDER BY created_at LIMIT 1`,
    [organizationId, text],
  );
  return again.rows[0]?.id ?? null;
}

/** Splits a write into its tables, resolving list names to ids. */
async function route(q: Queryable, organizationId: string, fields: PersonFields) {
  const people: Record<string, any> = {};
  const details: Record<string, any> = {};
  const preferences: Record<string, any> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (PEOPLE_SET.has(key)) people[key] = value;
    else if (DETAIL_SET.has(key)) details[key] = value;
    else if (PREFERENCE_SET.has(key)) preferences[key] = value;
    else if (LIST_SET.has(key)) {
      const list = key as ListName;
      people[LIST_TABLE[list].column] = await listEntryId(q, organizationId, list, value);
    } else {
      throw new PersonWriteError('unknown_field', `Unknown person field: ${key}`);
    }
  }
  return { people, details, preferences };
}

async function writeDetails(q: Queryable, personId: string, details: Record<string, any>): Promise<void> {
  const cols = Object.keys(details);
  if (cols.length === 0) return;
  const values = cols.map((c) => jsonParam(c, details[c]));
  await q.query(
    `INSERT INTO helios_person_details (person_id, ${cols.join(', ')})
     VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')})
     ON CONFLICT (person_id) DO UPDATE SET ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, updated_at = now()`,
    [personId, ...values],
  );
}

async function writePreferences(q: Queryable, personId: string, preferences: Record<string, any>): Promise<void> {
  const cols = Object.keys(preferences);
  if (cols.length === 0) return;
  const account = await q.query('SELECT id FROM accounts WHERE person_id = $1', [personId]);
  const accountId = account.rows[0]?.id;
  if (!accountId) return;
  const values = cols.map((c) => jsonParam(c, preferences[c]));
  await q.query(
    `INSERT INTO helios_account_preferences (account_id, ${cols.join(', ')})
     VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')})
     ON CONFLICT (account_id) DO UPDATE SET ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, updated_at = now()`,
    [accountId, ...values],
  );
}

/** Refuses a reports-to that would make the person their own manager, directly or up the chain. */
export async function assertReportsTo(q: Queryable, personId: string | null, reportsTo: string | null | undefined): Promise<void> {
  if (!reportsTo) return;
  if (personId && reportsTo === personId) {
    throw new PersonWriteError('reports_to_loop', 'A person cannot be their own manager');
  }
  if (!personId) return;
  const r = await q.query('SELECT helios_reports_to_loops($1, $2) AS loops', [personId, reportsTo]);
  if (r.rows[0]?.loops) {
    throw new PersonWriteError('reports_to_loop', 'That manager reports to this person: the reporting line would loop');
  }
}

/** Queues the person's deployed signature to be rendered again. */
export async function requeueSignature(q: Queryable, personId: string): Promise<void> {
  await q.query(
    `UPDATE user_signature_status
        SET sync_status = 'pending', updated_at = NOW()
      WHERE user_id = $1 AND current_template_id IS NOT NULL AND sync_status = 'synced'`,
    [personId],
  );
}

export interface NewPerson extends PersonFields {
  organization_id: string;
  person_type?: 'staff' | 'contact';
  created_by?: string | null;
}

/** Makes a person (and their Helios details). Returns the person id. */
export async function createPerson(input: NewPerson, q: Queryable = db): Promise<string> {
  const { organization_id, created_by, ...fields } = input;
  const { people, details, preferences } = await route(q, organization_id, fields);
  if (!people['person_type']) people['person_type'] = 'staff';
  const cols = Object.keys(people);
  const values = cols.map((c) => jsonParam(c, people[c]));
  const r = await q.query(
    `INSERT INTO people (organization_id, created_by${cols.length ? ', ' + cols.join(', ') : ''})
     VALUES ($1, $2${cols.map((_, i) => `, $${i + 3}`).join('')})
     RETURNING id`,
    [organization_id, created_by ?? null, ...values],
  );
  const id: string = r.rows[0].id;
  await writeDetails(q, id, details);
  await writePreferences(q, id, preferences);
  return id;
}

/**
 * Changes a person. Fields left out are not touched. Refuses a looping
 * reports-to; queues the signature when a field it shows changed.
 * Returns false when there is no such person.
 */
export async function updatePerson(personId: string, fields: PersonFields, q: Queryable = db): Promise<boolean> {
  const current = await q.query('SELECT * FROM people WHERE id = $1', [personId]);
  const before = current.rows[0];
  if (!before) return false;
  const { people, details, preferences } = await route(q, before.organization_id, fields);

  if ('reports_to_id' in people) await assertReportsTo(q, personId, people['reports_to_id']);

  let signatureChanged = false;
  const peopleCols = Object.keys(people);
  if (peopleCols.length) {
    for (const c of peopleCols) {
      if (SIGNATURE_FIELDS.has(c) && JSON.stringify(before[c] ?? null) !== JSON.stringify(people[c] ?? null)) {
        signatureChanged = true;
      }
    }
    await q.query(
      `UPDATE people SET ${peopleCols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`,
      [personId, ...peopleCols.map((c) => jsonParam(c, people[c]))],
    );
  }

  const detailCols = Object.keys(details);
  if (detailCols.length) {
    const old = await q.query('SELECT * FROM helios_person_details WHERE person_id = $1', [personId]);
    const prev = old.rows[0] ?? {};
    for (const c of detailCols) {
      if (SIGNATURE_FIELDS.has(c) && JSON.stringify(prev[c] ?? null) !== JSON.stringify(details[c] ?? null)) {
        signatureChanged = true;
      }
    }
    await writeDetails(q, personId, details);
  }
  await writePreferences(q, personId, preferences);

  if (signatureChanged) await requeueSignature(q, personId);
  return true;
}

/**
 * Deletes a person (soft): marked deleted, their Helios account suspended
 * and their Google sign-in link removed, in one statement
 * (helios_delete_person). Returns false when already deleted or missing.
 */
export async function deletePerson(personId: string, by: string | null, reason: string | null, q: Queryable = db): Promise<boolean> {
  const r = await q.query('SELECT helios_delete_person($1, $2, $3) AS done', [personId, by, reason]);
  return r.rows[0]?.done === true;
}

/** Restores a deleted person; lifts only the suspension their deletion made. */
export async function restorePerson(personId: string, by: string | null, q: Queryable = db): Promise<boolean> {
  const r = await q.query('SELECT helios_restore_person($1, $2) AS done', [personId, by]);
  return r.rows[0]?.done === true;
}

export type PlatformSource = 'google_workspace' | 'microsoft_365';
export type PlatformState = 'active' | 'suspended' | 'deleted';

export interface PlatformAccountInput {
  organization_id: string;
  source: PlatformSource;
  external_id: string;
  person_id?: string | null;
  email?: string | null;
  account_purpose?: string;
  platform_state?: PlatformState;
  /**
   * The vendor reports the account as a guest. Only a directory sync knows
   * this; undefined keeps the recorded value (false for a new row).
   */
  is_guest_account?: boolean;
  sync_status?: string | null;
  last_synced_at?: Date | string | null;
}

/**
 * Records a Google Workspace or Microsoft 365 account (matched by source and
 * external id). A change of state suspends or reinstates the person's Helios
 * account in the same transaction (the platform_accounts_follow trigger).
 * Returns the row id.
 */
export async function upsertPlatformAccount(input: PlatformAccountInput, q: Queryable = db): Promise<string> {
  const r = await q.query(
    `INSERT INTO platform_accounts
       (organization_id, source, external_id, person_id, email, account_purpose, platform_state,
        state_changed_at, sync_status, last_synced_at, is_guest_account)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6, 'person'), COALESCE($7, 'active'), now(), $8, COALESCE($9, now()),
             COALESCE($10::boolean, false))
     ON CONFLICT (organization_id, source, external_id) DO UPDATE SET
       person_id        = COALESCE(EXCLUDED.person_id, platform_accounts.person_id),
       email            = COALESCE(EXCLUDED.email, platform_accounts.email),
       account_purpose  = CASE WHEN $6::text IS NULL THEN platform_accounts.account_purpose ELSE EXCLUDED.account_purpose END,
       platform_state   = CASE WHEN $7::text IS NULL THEN platform_accounts.platform_state ELSE EXCLUDED.platform_state END,
       state_changed_at = CASE WHEN $7::text IS NOT NULL AND $7::text <> platform_accounts.platform_state
                               THEN now() ELSE platform_accounts.state_changed_at END,
       sync_status      = COALESCE(EXCLUDED.sync_status, platform_accounts.sync_status),
       last_synced_at   = EXCLUDED.last_synced_at,
       is_guest_account = COALESCE($10::boolean, platform_accounts.is_guest_account)
     RETURNING id`,
    [
      input.organization_id, input.source, input.external_id, input.person_id ?? null, input.email ?? null,
      input.account_purpose ?? null, input.platform_state ?? null, input.sync_status ?? null,
      input.last_synced_at ?? null, input.is_guest_account ?? null,
    ],
  );
  return r.rows[0].id;
}

/**
 * Files a person as staff or contact from their live Google Workspace and
 * Microsoft 365 accounts, after a directory sync has written one of them.
 * Only accounts whose purpose is a person count; a shared mailbox, service or
 * resource account never files anyone:
 *
 *   - any live person account the vendor does not report as a guest: staff;
 *   - every live person account is a guest account: contact (a guest);
 *   - no live person account: left as it is (a person made in Helios, one
 *     whose accounts were removed, or a shared mailbox keeps their filing).
 *
 * So a person made by a sync from a guest account is a contact, and a person
 * who is staff through another, non-guest account stays staff. Returns the new
 * person type when it changed, else null.
 */
export async function filePersonByPlatformAccounts(personId: string, q: Queryable = db): Promise<'staff' | 'contact' | null> {
  const r = await q.query(
    `WITH filing AS (
       SELECT CASE WHEN bool_or(NOT pa.is_guest_account) THEN 'staff' ELSE 'contact' END AS person_type
         FROM platform_accounts pa
        WHERE pa.person_id = $1 AND pa.platform_state <> 'deleted' AND pa.account_purpose = 'person'
       HAVING count(*) > 0)
     UPDATE people p SET person_type = f.person_type
       FROM filing f
      WHERE p.id = $1 AND p.person_type IS DISTINCT FROM f.person_type
     RETURNING p.person_type`,
    [personId],
  );
  return r.rows[0]?.person_type ?? null;
}

/** Sets the state of a person's account on one platform (no row: nothing happens). */
export async function setPlatformState(
  personId: string, source: PlatformSource, state: PlatformState, q: Queryable = db,
): Promise<number> {
  const r = await q.query(
    `UPDATE platform_accounts SET platform_state = $3, state_changed_at = now()
      WHERE person_id = $1 AND source = $2 AND platform_state <> $3
        AND (platform_state <> 'deleted' OR $3 = 'deleted')`,
    [personId, source, state],
  );
  return r.rowCount ?? 0;
}

/**
 * Lifts the suspension of the person's Helios account that came from their account
 * on one platform: that account is gone, or another one took its place.
 */
export async function liftPlatformSuspension(personId: string, source: PlatformSource, q: Queryable = db): Promise<void> {
  await q.query('SELECT helios_lift_suspension(a.id, $2) FROM accounts a WHERE a.person_id = $1', [personId, source]);
}

/** Removes the link between a person and their account on one platform (the row stays, unowned). */
export async function unlinkPlatformAccount(personId: string, source: PlatformSource, q: Queryable = db): Promise<number> {
  const r = await q.query(
    `UPDATE platform_accounts SET person_id = NULL WHERE person_id = $1 AND source = $2`,
    [personId, source],
  );
  return r.rowCount ?? 0;
}
