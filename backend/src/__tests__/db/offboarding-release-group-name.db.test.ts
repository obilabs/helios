/**
 * The offboarding template's group name for a released address, through the
 * real router and a real database (CI "Seed Schema Contract" job). Skipped
 * unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Proves the column exists, that an empty value stores the default, that a
 * pattern round-trips through create, read and update, and that a value too
 * long for the column is refused with a 400 error reply.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const person = randomUUID();
const tag = org.slice(0, 8);

jest.unstable_mockModule('../../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: person, organizationId: org, role: 'user', permissions: ['admin:full'] };
    next();
  },
}));

const { db } = await import('../../database/connection.js');
const { default: lifecycleRoutes } = await import('../../routes/lifecycle.routes.js');
const { DEFAULT_RELEASE_GROUP_NAME } = await import('../../lib/released-address-group-name.js');
const { scheduledActionService } = await import('../../services/scheduled-action.service.js');
const { userOffboardingService } = await import('../../services/user-offboarding.service.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/lifecycle', lifecycleRoutes);
  return a;
}
const T = '/api/v1/lifecycle/offboarding-templates';

// One cleanup for both blocks below: closing the pool inside the first block
// would leave the second without a connection.
afterAll(async () => {
  if (process.env['HELIOS_DB_TESTS'] !== '1') return;
  await db.query('DELETE FROM scheduled_user_actions WHERE organization_id = $1', [org]);
  await db.query('DELETE FROM user_lifecycle_logs WHERE organization_id = $1', [org]);
  await db.query('DELETE FROM offboarding_templates WHERE organization_id = $1', [org]);
  await db.close();
});

run('Offboarding template: group name for a released address (real database)', () => {
  beforeAll(async () => {
    await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [org, `Release group ${tag}`]);
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', 'Pat', 'Test', $3)`,
      [person, org, `pat-${tag}@release.example`],
    );
  });


  it('stores the default when the field is missing or empty', async () => {
    const missing = await request(app()).post(T).send({ name: `Missing ${tag}` });
    expect(missing.status).toBe(201);
    expect(missing.body.data.email_release_group_name).toBe('{{full_name}} (offboarded)');

    const empty = await request(app()).post(T).send({ name: `Empty ${tag}`, email_release_group_name: '   ' });
    expect(empty.status).toBe(201);
    const row = await db.query('SELECT email_release_group_name FROM offboarding_templates WHERE id = $1', [empty.body.data.id]);
    expect(row.rows[0].email_release_group_name).toBe('{{full_name}} (offboarded)');
  });

  it('a pattern round-trips through create, read and update; empty on update means the default', async () => {
    const made = await request(app()).post(T).send({ name: `Custom ${tag}`, email_release_group_name: ' Mail for {{first_name}} ' });
    expect(made.status).toBe(201);
    const id = made.body.data.id;
    expect(made.body.data.email_release_group_name).toBe('Mail for {{first_name}}');

    const read = await request(app()).get(`${T}/${id}`);
    expect(read.body.data.email_release_group_name).toBe('Mail for {{first_name}}');

    const changed = await request(app()).put(`${T}/${id}`).send({ email_release_group_name: '{{last_name}} archive' });
    expect(changed.status).toBe(200);
    expect(changed.body.data.email_release_group_name).toBe('{{last_name}} archive');

    const cleared = await request(app()).put(`${T}/${id}`).send({ email_release_group_name: '' });
    expect(cleared.body.data.email_release_group_name).toBe('{{full_name}} (offboarded)');
  });

  it('refuses a name longer than the column, and writes nothing', async () => {
    const tooLong = 'x'.repeat(101);
    const created = await request(app()).post(T).send({ name: `Too long ${tag}`, email_release_group_name: tooLong });
    expect(created.status).toBe(400);
    expect(created.body.error).toMatchObject({ code: 'invalid_release_group_name' });
    const rows = await db.query('SELECT 1 FROM offboarding_templates WHERE organization_id = $1 AND name = $2', [org, `Too long ${tag}`]);
    expect(rows.rows).toHaveLength(0);

    const made = await request(app()).post(T).send({ name: `Keep ${tag}`, email_release_group_name: 'Kept' });
    const updated = await request(app()).put(`${T}/${made.body.data.id}`).send({ email_release_group_name: tooLong });
    expect(updated.status).toBe(400);
    const row = await db.query('SELECT email_release_group_name FROM offboarding_templates WHERE id = $1', [made.body.data.id]);
    expect(row.rows[0].email_release_group_name).toBe('Kept');
  });

  it('the column default is the backend constant, so a row written without the field gets the same name', async () => {
    const id = randomUUID();
    await db.query('INSERT INTO offboarding_templates (id, organization_id, name) VALUES ($1, $2, $3)', [id, org, `Bare ${tag}`]);
    const row = await db.query('SELECT email_release_group_name FROM offboarding_templates WHERE id = $1', [id]);
    expect(row.rows[0].email_release_group_name).toBe(DEFAULT_RELEASE_GROUP_NAME);
  });
});

// A scheduled offboarding that completed with things it did not do (a group
// setting Google did not take) keeps those lines on the action, and the API
// returns them, as run-now shows them under "Not done by this run".
run('Scheduled action: what a completed run did not do is kept (real database)', () => {
  const lines = ['The group on old@release.example was not set to "Who can join group: Invited users only". Google: x', 'Second line'];

  async function dueAction(): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO scheduled_user_actions (id, organization_id, action_type, scheduled_for, target_email, status)
       VALUES ($1, $2, 'offboard', NOW() + interval '7 days', $3, 'in_progress')`,
      [id, org, `target-${id.slice(0, 8)}@release.example`],
    );
    return id;
  }

  it('completed with lines: stored, and the action read through the API returns them', async () => {
    const id = await dueAction();
    const action = await scheduledActionService.getAction(id, org);
    await (scheduledActionService as any).recordOutcome(action, { success: true, notDone: lines });
    const row = await db.query('SELECT status, error_message FROM scheduled_user_actions WHERE id = $1', [id]);
    expect(row.rows[0]).toEqual({ status: 'completed', error_message: lines.join('\n') });
    const read = await request(app()).get(`/api/v1/lifecycle/scheduled-actions/${id}`);
    expect(read.status).toBe(200);
    expect(read.body.data).toMatchObject({ status: 'completed', error_message: lines.join('\n') });
  });

  it('completed cleanly: no message stored', async () => {
    const id = await dueAction();
    const action = await scheduledActionService.getAction(id, org);
    await (scheduledActionService as any).recordOutcome(action, { success: true, notDone: [] });
    const row = await db.query('SELECT status, error_message FROM scheduled_user_actions WHERE id = $1', [id]);
    expect(row.rows[0]).toEqual({ status: 'completed', error_message: null });
  });

  it('a real failure with no retries left is stored as failed with its error, as before', async () => {
    const id = await dueAction();
    const action = await scheduledActionService.getAction(id, org);
    await (scheduledActionService as any).recordOutcome({ ...action, retry_count: action!.max_retries }, { success: false, error: 'Release address failed: x' });
    const row = await db.query('SELECT status, error_message FROM scheduled_user_actions WHERE id = $1', [id]);
    expect(row.rows[0]).toEqual({ status: 'failed', error_message: 'Release address failed: x' });
  });
});

// The release step resumes only from its own log record, read from the real
// table by the account's Google id.
run('Release step: the record a later run reads (real database)', () => {
  const record = (googleId: string, current: string) => (userOffboardingService as any).releaseRecord(org, googleId, current);
  async function log(status: string, details: Record<string, unknown>, minutesAgo: number) {
    await db.query(
      `INSERT INTO user_lifecycle_logs (organization_id, action_type, action_step, status, details, executed_at)
       VALUES ($1, 'offboard', 'release_address', $2, $3, NOW() - make_interval(mins => $4))`,
      [org, status, JSON.stringify(details), minutesAgo],
    );
  }

  it('reads none, unfinished, finished and elsewhere from the stored rows', async () => {
    const g = `g-${tag}`;
    const OLD = `todd-${tag}@release.example`;
    const NEW = `deprovisioned.todd-${tag}@release.example`;
    expect(await record(g, NEW)).toEqual({ kind: 'none' });

    // A refused rename records no new address and does not count.
    await log('failed', { google_workspace_id: g }, 30);
    expect(await record(g, NEW)).toEqual({ kind: 'none' });

    await log('failed', { google_workspace_id: g, old_email: OLD, new_email: NEW, renamed: true }, 20);
    expect(await record(g, NEW)).toEqual({ kind: 'unfinished', oldEmail: OLD, groupEmail: null, leftUndone: false });
    // Another account's record is never read.
    expect(await record(`other-${tag}`, NEW)).toEqual({ kind: 'none' });

    await log('warning', { google_workspace_id: g, old_email: OLD, new_email: NEW, group_email: OLD }, 10);
    expect(await record(g, NEW)).toEqual({ kind: 'finished', oldEmail: OLD, groupEmail: OLD, leftUndone: true });

    // A later run that only found it released does not settle what was left undone.
    await log('success', { google_workspace_id: g, old_email: OLD, new_email: NEW, group_email: OLD, already_released: true }, 5);
    expect(await record(g, NEW)).toEqual({ kind: 'finished', oldEmail: OLD, groupEmail: OLD, leftUndone: true });

    // Renamed outside Helios since a finished release (a re-hire): a new start.
    expect(await record(g, `someone-${tag}@release.example`)).toEqual({ kind: 'none' });
  });

  it('a pending row written at the rename reads as unfinished; settled, it reads as finished, still one row', async () => {
    const { lifecycleLogService } = await import('../../services/lifecycle-log.service.js');
    const g = `p-${tag}`;
    const OLD = `pat-${tag}@release.example`;
    const NEW = `deprovisioned.pat-${tag}@release.example`;
    const pending = await lifecycleLogService.createLog(org, {
      actionType: 'offboard', actionStep: 'release_address', status: 'pending',
      details: { google_workspace_id: g, old_email: OLD, new_email: NEW, renamed: true, phase: 'renamed' },
    });
    expect(await record(g, NEW)).toEqual({ kind: 'unfinished', oldEmail: OLD, groupEmail: null, leftUndone: false });
    // While that release is half done, an address no record gave is refused.
    expect(await record(g, `elsewhere-${tag}@release.example`)).toEqual({ kind: 'elsewhere', newEmail: NEW, oldEmail: OLD });

    await lifecycleLogService.updateLog(org, pending.id, {
      status: 'success', errorMessage: null, durationMs: 1234, stepOrder: 3,
      details: { google_workspace_id: g, old_email: OLD, new_email: NEW, renamed: true, group_email: OLD, group_member_added: true },
    });
    expect(await record(g, NEW)).toEqual({ kind: 'finished', oldEmail: OLD, groupEmail: OLD, leftUndone: false });
    const rows = await db.query(
      `SELECT status, duration_ms, step_order FROM user_lifecycle_logs WHERE organization_id = $1 AND details->>'google_workspace_id' = $2`, [org, g]);
    expect(rows.rows).toEqual([{ status: 'success', duration_ms: 1234, step_order: 3 }]);
  });
});
