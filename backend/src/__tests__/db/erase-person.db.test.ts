/**
 * helios_erase_person(): everything Helios holds about a person goes, whatever
 * address or account it was written down under, and nothing about anybody else.
 * Against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { CORE_TABLES, PERSONAL_COLUMN, PERSONAL_DATA } from '../helpers/personal-data.js';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(180_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `erase-${tag}.example`;
const { db } = await import('../../database/connection.js');

type Row = Record<string, unknown>;
interface Column { table: string; name: string; type: string; required: boolean; free: boolean }
/** Values for columns with a rule of their own. */
const RULES: Record<string, Row> = {
  user_field_drift: { owner: 'helios', platform: 'google' }, user_google_snapshots: { reason: 'manual' }, onboarding_requests: { type: 'onboarding' },
  training_completions: { actor_type: 'mbox', verb: 'completed' }, user_requests: { request_type: 'offboard' }, scheduled_user_actions: { action_type: 'offboard' },
  lifecycle_tasks: { assignee_type: 'user' }, training_requirements: { reason: 'manual' },
};
let ids = 0;
const googleId = () => `7${Date.now()}${String(++ids).padStart(7, '0')}`;

run('helios_erase_person (real database)', () => {
  let columns: Column[] = [];
  let owner = '';
  const refs: Record<string, string> = {};

  async function person(name: string, o: { role?: 'owner'; email?: string; account?: boolean } = {}) {
    const [id, email] = [randomUUID(), o.email ?? `${name}-${randomUUID().slice(0, 6)}@${domain}`];
    await db.query(`INSERT INTO people (id, organization_id, person_type, first_name, last_name, email) VALUES ($1, $2, 'staff', $3, 'Test', $4)`, [id, org, name, email]);
    const { createAccount, bootstrapOwner } = await import('../../lib/accounts.js');
    if (o.account !== false) await createAccount({ personId: id, organizationId: org, email, status: 'active' });
    if (o.role === 'owner') await bootstrapOwner(id, org);
    return { id, email };
  }
  const link = (id: string, source: string, external: string, email: string) =>
    db.query(`INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, $3, $4, $5)`, [org, id, source, external, email]);
  const remove = (id: string) => db.query(`SELECT helios_delete_person($1, NULL, 'left')`, [id]);
  const erase = (id: string) => db.query('SELECT helios_erase_person($1, $2)', [id, owner]);

  /** A row with `fixed`, a value in every other column that needs one, and `marker` in every column that takes it. */
  async function plant(table: string, fixed: Row, marker: string): Promise<string> {
    const cols = columns.filter((c) => c.table === table);
    const all: Row = { ...RULES[table], ...(cols.some((c) => c.name === 'organization_id') && { organization_id: org }), ...fixed };
    for (const c of cols) {
      if (c.required && !(c.name in all)) {
        all[c.name] = c.type.startsWith('timestamp') ? new Date() : c.type === 'jsonb' ? '{}' : c.type === 'inet' ? '192.0.2.7'
          : c.type === 'uuid' ? randomUUID() : c.type === 'boolean' ? true : randomUUID().slice(0, 8);
      }
    }
    const names = Object.keys(all);
    const at = (await db.query(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING ctid::text AS at`, Object.values(all))).rows[0].at;
    let where = at;
    for (const c of cols.filter((x) => x.free && !(x.name in fixed))) {
      const value = c.type === 'jsonb' ? JSON.stringify({ nested: [{ note: marker }] }) : c.type === 'ARRAY' ? [marker] : marker;
      // A column with rules of its own, or too short, keeps what it has.
      const r = await db.query(`UPDATE ${table} SET ${c.name} = $1 WHERE ctid = $2::tid RETURNING ctid::text AS at`, [value, where]).catch((): null => null);
      if (r?.rows[0]) where = r.rows[0].at;
    }
    return where;
  }

  /** Where in the database a text is, as `table.column`. */
  async function whereIs(text: string): Promise<string[]> {
    const tables = [...new Set(columns.map((c) => c.table))];
    const r = await db.query(tables.map((t) =>
      `SELECT DISTINCT '${t}.' || e.key AS at FROM ${t} t, jsonb_each_text(to_jsonb(t)) e WHERE position(lower($1) IN lower(e.value)) > 0`).join(' UNION ALL '), [text]);
    return r.rows.map((x: { at: string }) => x.at).sort();
  }

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Erase test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    owner = (await person('owner', { role: 'owner' })).id;
    columns = (await db.query(
      `SELECT c.table_name AS "table", c.column_name AS name, CASE WHEN c.data_type LIKE 'timestamp%' THEN 'timestamp' ELSE c.data_type END AS type,
              c.is_nullable = 'NO' AND c.column_default IS NULL AS required,
              c.data_type IN ('text', 'character varying', 'jsonb', 'ARRAY')
                AND NOT EXISTS (SELECT 1 FROM information_schema.key_column_usage k WHERE k.table_schema = 'public' AND k.table_name = c.table_name AND k.column_name = c.column_name) AS free
         FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.is_generated = 'NEVER' ORDER BY 1, c.ordinal_position`)).rows;
    const one = async (key: string, sql: string, params: unknown[] = [org]) => { refs[key] = (await db.query(`${sql} RETURNING id`, params)).rows[0].id; };
    await one('template', `INSERT INTO signature_templates (organization_id, name, html_content) VALUES ($1, 'T', 'x')`);
    await one('campaign', `INSERT INTO signature_campaigns (organization_id, name, template_id, start_date, end_date) VALUES ($1, 'C', $2, now(), now() + interval '1 day')`, [org, refs.template]);
    await one('content', `INSERT INTO training_content (organization_id, title, content_type) VALUES ($1, 'Course', 'document')`);
    await one('endpoint', `INSERT INTO training_webhook_endpoints (organization_id, name, url, secret_encrypted) VALUES ($1, 'E', 'https://example.invalid', 'x')`);
    await one('workspace', `INSERT INTO workspaces (organization_id, name, platform) VALUES ($1, 'W', 'google_chat')`);
    await one('search', `INSERT INTO mail_search_jobs (organization_id, search_by, search_value, gmail_query) VALUES ($1, 'subject', 'x', 'x')`);
    await one('ms_group', `INSERT INTO ms_synced_groups (organization_id, ms_id, display_name) VALUES ($1, gen_random_uuid()::text, 'G')`);
  });

  afterAll(async () => { await db.close?.(); });

  describe('the list of what Helios holds', () => {
    it('names every table', () => {
      const listed = [...Object.keys(PERSONAL_DATA), ...CORE_TABLES].sort();
      expect([...new Set(columns.map((c) => c.table))].sort()).toEqual(listed);
    });

    it('names every column that points at or names a person, in the tables that keep their rows', async () => {
      const pointing = (await db.query(
        `SELECT con.conrelid::regclass::text || '.' || a.attname AS at FROM pg_constraint con JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
          WHERE con.contype = 'f' AND con.confrelid IN ('people'::regclass, 'accounts'::regclass) AND a.attname <> 'organization_id'`)).rows.map((r: { at: string }) => r.at);
      const unlisted = columns
        .filter(({ table, name, type }) => ['blank', 'keep', 'none'].includes(PERSONAL_DATA[table]?.how ?? '') && ((type !== 'boolean' && PERSONAL_COLUMN.test(name)) || pointing.includes(`${table}.${name}`)))
        // A blanked column does not stay; the next test shows that it is.
        .filter(({ table, name }) => !PERSONAL_DATA[table]!.left?.includes(name) && !(PERSONAL_DATA[table]!.how === 'blank' && !pointing.includes(`${table}.${name}`)))
        .map(({ table, name }) => `${table}.${name}`);
      expect(unlisted).toEqual([]);
    });
  });

  it('rows about the person: nothing stays but what the list says', async () => {
    const p = await person('gone');
    const [google, microsoft, marker] = [googleId(), randomUUID(), `Zq${tag}`];
    await link(p.id, 'google_workspace', google, p.email);
    await link(p.id, 'microsoft_365', microsoft, p.email);
    await db.query(`UPDATE people SET notes = $2, preferred_name = $2, work_phone = $2 WHERE id = $1`, [p.id, marker]);
    const requirement = randomUUID();
    const about: Array<[string, Row]> = [
      ...['user_fun_facts', 'user_interests', 'user_expertise_topics', 'user_field_visibility', 'user_field_drift', 'user_media', 'user_dashboard_widgets',
        'ai_chat_history', 'ai_usage_log', 'user_signature_status', 'rule_evaluation_log', 'user_lifecycle_logs', 'security_events', 'user_requests',
        'scheduled_user_actions', 'lifecycle_tasks'].map((t): [string, Row] => [t, { user_id: p.id }]),
      ['helios_person_details', { person_id: p.id }],
      ['helios_account_preferences', { account_id: p.id }],
      ['helios_account_suspensions', { account_id: p.id, cause: 'deactivated', status_before: 'active' }],
      ['user_google_snapshots', { user_id: p.id, google_workspace_id: google, primary_email: p.email }],
      ['password_setup_tokens', { account_id: p.id }],
      ['workspace_members', { workspace_id: refs.workspace, user_id: p.id }],
      ['user_signature_assignments', { user_id: p.id, campaign_id: refs.campaign }],
      ['template_assignments', { target_user_id: p.id, template_id: refs.template, target_type: 'user' }],
      ['signature_assignments', { target_id: p.id, template_id: refs.template, assignment_type: 'user' }],
      ['campaign_assignments', { target_id: p.id, campaign_id: refs.campaign, assignment_type: 'user' }],
      ['training_requirements', { id: requirement, user_id: p.id, subject_email: p.email, reason: 'manual' }],
      ['training_completions', { user_id: p.id, requirement_id: requirement }],
      ['training_webhook_deliveries', { requirement_id: requirement, endpoint_id: refs.endpoint }],
      ['user_training_progress', { user_id: p.id, content_id: refs.content }],
      ['gw_synced_users', { google_id: google, email: p.email }],
      ['ms_synced_users', { id: refs.ms_user = randomUUID(), ms_id: microsoft, upn: p.email }],
      ['ms_group_memberships', { group_id: refs.ms_group, user_id: refs.ms_user }],
      ['login_activity', { user_email: p.email }],
      ['login_activity', { user_email: 'x@example.invalid', user_id: google }],
      ['app_access_events', { actor_email: p.email }],
      ['app_access_events', { actor_email: null, actor_profile_id: google }],
      ['user_oauth_tokens', { user_email: p.email }],
      ['user_initial_passwords', { user_email: p.email }],
      ['email_attempts', { to_address: p.email, status: 'success' }],
      ['auth_verifications', { identifier: p.email }],
      ['mail_search_matches', { job_id: refs.search, mailbox: p.email }],
      ['onboarding_requests', { data: JSON.stringify({ email: p.email, first_name: marker }) }],
      ['security_events', { user_id: null, actor_id: p.id }],
    ];
    // Everything the list erases or blanks is planted: a new entry needs a row here.
    const elsewhere = ['platform_accounts', 'helios_group_member_roles', 'bulk_operations', 'mail_search_jobs', 'offboarding_templates', 'signature_sync_logs'];
    expect(Object.entries(PERSONAL_DATA).filter(([t, h]) => ['erase', 'blank'].includes(h.how) && !about.some(([x]) => x === t) && !elsewhere.includes(t)).map(([t]) => t)).toEqual([]);
    for (const [table, fixed] of about) await plant(table, fixed, marker);
    expect((await whereIs(marker)).length).toBeGreaterThan(150);

    await remove(p.id);
    await erase(p.id);

    // Who acted in an event stays unnamed; what the event was about someone else stays.
    const others = ['security_events.title', 'security_events.description', 'security_events.metadata', 'security_events.details', 'security_events.user_email',
      'security_events.resolution_notes', 'security_events.acknowledged_note'];
    const listed = (at: string) => { const [table, column] = at.split('.') as [string, string]; return PERSONAL_DATA[table]?.how === 'blank' && PERSONAL_DATA[table]!.left?.includes(column); };
    expect((await whereIs(marker)).filter((at) => !listed(at) && !others.includes(at) && !/^(audit_logs|helios_erased_files)\./.test(at))).toEqual([]);
    expect((await db.query(`SELECT title, user_email, description, metadata FROM security_events WHERE user_id = $1 AND event_type LIKE $2`, [p.id, `${marker}%`])).rows[0])
      .toMatchObject({ user_email: null, description: null, metadata: null });
    for (const name of [p.email, google, microsoft]) expect([name, (await whereIs(name)).filter((at) => !at.startsWith('audit_logs.'))]).toEqual([name, []]);
    expect((await db.query('SELECT erased_at IS NOT NULL AS erased, email FROM people WHERE id = $1', [p.id])).rows).toEqual([{ erased: true, email: null }]);
  });

  it('every address and account they had, in what is about others too; the rest of those rows stays', async () => {
    const other = await person('other');
    const p = await person('renamed');
    const [google, former, alias, personal] = [googleId(), `was-${p.email}`, `also-${p.email}`, `renamed-${tag}@home.example`];
    await link(p.id, 'google_workspace', google, p.email);
    await plant('user_google_snapshots', { user_id: p.id, google_workspace_id: google, primary_email: p.email, snapshot: JSON.stringify({ profile: { primaryEmail: p.email, aliases: [alias] } }) }, 'x');
    await db.query(`INSERT INTO helios_person_details (person_id, alternate_email) VALUES ($1, $2)`, [p.id, personal]);
    const early = '2026-01-05T00:00:00Z';
    await db.query(`SELECT helios_audit_write($1, 'system', NULL, NULL, NULL, 'person.email.update.requested', 'people', 'person', $2, $3, $4, NULL, 'success')`,
      [org, p.id, p.email, JSON.stringify({ email: former, accounts: [{ source: 'google_workspace', external_id: google, old_emails: [former] }] })]);
    const names = [p.email, former, alias, personal, google];
    for (const name of names) {
      const config = JSON.stringify({ to: name, kept: 'yes' });
      const text = `Asked for ${name.toUpperCase()}, then done`;
      await plant('bulk_operations', { operation_type: 'update', completed_at: new Date(), status: 'completed', input_data: JSON.stringify({ items: [{ email: name, note: 'n' }, { email: other.email }] }), results: `[${config}]`, created_at: early }, text);
      await plant('scheduled_user_actions', { user_id: other.id, status: 'completed', action_type: 'offboard', current_step: 'done', recurrence_interval: 'daily', action_config: config, created_at: early }, text);
      await plant('user_lifecycle_logs', { user_id: other.id, status: 'success', details: config, user_email: name, user_agent: 'x', created_at: early }, text);
      await plant('security_events', { user_id: other.id, metadata: config, user_email: name, actor_email: name, user_agent: 'x', created_at: early }, text);
      await plant('signature_sync_logs', { detailed_errors: `[${config}]`, started_at: early }, text);
      await plant('mail_search_jobs', { search_by: 'sender', search_value: name, gmail_query: `from:${name}`, created_at: early }, text);
      await plant('mail_search_matches', { job_id: refs.search, mailbox: other.email, sender: `Them <${name}>`, subject: 's', created_at: early, state: 'found' }, 'x');
      await plant('login_activity', { user_email: name, login_timestamp: early }, 'x');
      await plant('email_attempts', { to_address: name, status: 'success', attempted_at: early }, 'x');
      await plant('user_initial_passwords', { user_email: name, created_at: early }, 'x');
    }
    await db.query(`INSERT INTO offboarding_templates (organization_id, name, notification_email_addresses) VALUES ($1, 'Tell', $2)`, [org, [p.email, other.email]]);
    await remove(p.id);
    await erase(p.id);

    const blanked = new Set(['user_lifecycle_logs', 'security_events', 'scheduled_user_actions'].flatMap((t) => PERSONAL_DATA[t]!.left!.map((c) => `${t}.${c}`)));
    for (const name of names) {
      expect([name, (await whereIs(name)).filter((at) => !at.startsWith('audit_logs.') && !blanked.has(at))]).toEqual([name, []]);
    }
    const bulk = (await db.query(`SELECT input_data FROM bulk_operations WHERE organization_id = $1`, [org])).rows;
    expect(bulk.length).toBeGreaterThanOrEqual(5);
    for (const { input_data } of bulk.filter((b: { input_data: { items?: unknown[] } }) => b.input_data.items)) {
      expect(input_data).toEqual({ items: [{ _redacted: 'erased person' }, { email: other.email }] });
    }
    expect((await db.query(`SELECT notification_email_addresses AS a FROM offboarding_templates WHERE organization_id = $1`, [org])).rows).toEqual([{ a: [other.email] }]);
    // Entries that name any of them are hidden; the stored rows are as they were.
    const entry = (await db.query(`SELECT changes_before FROM helios_audit_entries WHERE target_id = $1 AND action = 'person.email.update.requested'`, [p.id])).rows[0];
    expect(entry.changes_before).toEqual({ _redacted: 'erased person' });
    for (const name of names) {
      const id = (await db.query(`SELECT helios_audit_write($1, 'system', NULL, NULL, NULL, 'group.member.add', 'groups', 'group', 'g', 'G', NULL, $2, 'success') AS id`, [org, JSON.stringify({ member: name })])).rows[0].id;
      expect([name, (await db.query('SELECT changes_after FROM helios_audit_entries WHERE id = $1', [id])).rows[0].changes_after]).toEqual([name, { _redacted: 'erased person' }]);
    }
  });

  it('an address someone else has now: only what is from before they had it', async () => {
    const p = await person('first');
    await db.query(`UPDATE people SET created_at = '2026-01-01' WHERE id = $1`, [p.id]);
    const signIn = (when: string) => plant('login_activity', { user_email: p.email, login_timestamp: when, city: when.slice(0, 7) }, 'x');
    await signIn('2026-02-01T00:00:00Z');
    await remove(p.id);
    await db.query(`UPDATE people SET deleted_at = '2026-06-01' WHERE id = $1`, [p.id]);
    const next = await person('second', { email: p.email, account: false });
    await signIn('2026-07-01T00:00:00Z');
    await plant('user_initial_passwords', { user_email: p.email }, 'x');
    await erase(p.id);
    expect((await db.query('SELECT city FROM login_activity WHERE lower(user_email) = lower($1)', [p.email])).rows).toEqual([{ city: '2026-07' }]);
    expect((await db.query('SELECT 1 FROM user_initial_passwords WHERE user_email = $1', [p.email])).rows).toHaveLength(1);
    expect((await db.query('SELECT email FROM people WHERE id = $1', [next.id])).rows).toEqual([{ email: p.email }]);
    const id = (await db.query(`SELECT helios_audit_write($1, 'system', NULL, NULL, NULL, 'x.y', 'people', 'person', $2, $3, NULL, NULL, 'success') AS id`, [org, next.id, next.email])).rows[0].id;
    expect((await db.query('SELECT target_name FROM helios_audit_entries WHERE id = $1', [id])).rows).toEqual([{ target_name: next.email }]);
  });

  it('an address someone else had before them: what is from that time stays', async () => {
    const [before, p] = [await person('before'), await person('after')];
    await db.query(`SELECT helios_audit_write($1, 'system', NULL, NULL, NULL, 'person.email.update.requested', 'people', 'person', $2, 'b', $3, NULL, 'success')`,
      [org, before.id, JSON.stringify({ email: p.email })]);
    await plant('login_activity', { user_email: p.email, login_timestamp: '2026-02-01T00:00:00Z' }, 'x');
    await plant('login_activity', { user_email: p.email, login_timestamp: new Date(Date.now() + 1000) }, 'x');
    await remove(p.id);
    await erase(p.id);
    expect((await db.query('SELECT login_timestamp FROM login_activity WHERE user_email = $1', [p.email])).rows.map((r: { login_timestamp: Date }) => r.login_timestamp.toISOString())).toEqual(['2026-02-01T00:00:00.000Z']);
  });

  it('a private address two people share says nothing about either', async () => {
    const [p, other] = [await person('one'), await person('two')];
    const shared = `family-${tag}@home.example`;
    for (const { id } of [p, other]) await db.query(`INSERT INTO helios_person_details (person_id, alternate_email) VALUES ($1, $2)`, [id, shared]);
    await plant('email_attempts', { to_address: shared, status: 'success' }, 'x');
    await remove(p.id);
    await erase(p.id);
    expect((await db.query('SELECT 1 FROM email_attempts WHERE to_address = $1', [shared])).rows).toHaveLength(1);
    expect((await db.query('SELECT alternate_email FROM helios_person_details WHERE person_id = $1', [other.id])).rows).toEqual([{ alternate_email: shared }]);
  });

  it('work for others that is still to be done stays as it was asked for', async () => {
    const [p, other] = [await person('receiver'), await person('leaving')];
    const config = { drive_action: 'transfer_user', drive_transfer_to: p.email };
    await db.query(`INSERT INTO scheduled_user_actions (organization_id, user_id, action_type, scheduled_for, action_config) VALUES ($1, $2, 'offboard', now() + interval '1 day', $3)`, [org, other.id, config]);
    await remove(p.id);
    await erase(p.id);
    expect((await db.query('SELECT action_config FROM scheduled_user_actions WHERE user_id = $1', [other.id])).rows).toEqual([{ action_config: config }]);
  });

  it('the files of their recordings are listed for removal', async () => {
    const p = await person('voice');
    await plant('user_media', { user_id: p.id, storage_path: `media/${tag}/a.webm`, thumbnail_path: `media/${tag}/a.png` }, 'x');
    await remove(p.id);
    await erase(p.id);
    expect((await db.query('SELECT storage_path FROM helios_erased_files WHERE person_id = $1 ORDER BY 1', [p.id])).rows).toEqual([{ storage_path: `media/${tag}/a.png` }, { storage_path: `media/${tag}/a.webm` }]);
  });

  describe('refused, and nothing is changed', () => {
    const refused = async (id: string, constraint: string) => {
      const before = await whereIs(id);
      await expect(erase(id)).rejects.toMatchObject({ constraint });
      expect(await whereIs(id)).toEqual(before);
    };
    it('someone who is not deleted', async () => { await refused((await person('here')).id, 'helios_erase_not_deleted'); });
    it('someone on hold', async () => {
      const p = await person('held');
      await remove(p.id);
      await db.query(`INSERT INTO helios_person_holds (person_id, organization_id, reason, held_by) VALUES ($1, $2, 'A claim', $3)`, [p.id, org, owner]);
      await refused(p.id, 'helios_erase_on_hold');
    });
    it('someone an action is being carried out for', async () => {
      const p = await person('busy');
      await remove(p.id);
      await db.query(`INSERT INTO scheduled_user_actions (organization_id, user_id, action_type, scheduled_for, status) VALUES ($1, $2, 'offboard', now(), 'in_progress')`, [org, p.id]);
      await refused(p.id, 'helios_erase_action_running');
    });
    it('something fails half way: all or nothing', async () => {
      const p = await person('half');
      await plant('user_fun_facts', { user_id: p.id }, 'x');
      await remove(p.id);
      // Core refuses someone who is not an owner or an administrator, after everything else.
      await expect(db.query('SELECT helios_erase_person($1, $2)', [p.id, p.id])).rejects.toThrow(/only an active owner or admin/);
      expect((await db.query('SELECT (SELECT count(*)::int FROM user_fun_facts WHERE user_id = $1) AS facts, (SELECT count(*)::int FROM helios_erased_people WHERE person_id = $1) AS erased', [p.id])).rows).toEqual([{ facts: 1, erased: 0 }]);
    });
  });
});
