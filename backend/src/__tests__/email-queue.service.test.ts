/**
 * Outgoing email queue (services/email-queue.service.ts).
 *
 *  - A failed send is tried again, and sent when the provider is back.
 *  - After the attempt cap it is shown as failed, and an admin can retry it.
 *  - The same email for the same person is not queued twice.
 *  - A queued email holds what it is for, never a body, a link, a token or a
 *    password; the setup link's token is minted only when the email goes out.
 *  - The pause switch holds everything; the sending limit holds the excess.
 *  - "Email not set up" is not retried on its own; an admin retries it.
 *
 * pg-boss is replaced by a small in-memory stand-in that follows its rules
 * for the calls this module makes (exclusive policy per key, retry_count and
 * retry_limit, retry -> failed at the cap, cancel, resume, retry). The
 * database is the usual in-memory stand-in.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Clock and pg-boss stand-in
// ---------------------------------------------------------------------------

let now = Date.parse('2026-12-07T10:00:00Z');
const clock = () => new Date(now);

type State = 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed';
interface FakeJob {
  id: string;
  data: any;
  state: State;
  retryCount: number;
  retryLimit: number;
  startAfter: Date;
  startedOn: Date | null;
  createdOn: Date;
  completedOn: Date | null;
  singletonKey: string | null;
  output: any;
  priority: number;
}

let jobs: Map<string, FakeJob>;
let nextId = 1;
const WAITING: State[] = ['created', 'retry', 'active'];

function uniqueViolation(): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint "job_i6"'), { code: '23505' });
}
function keyTaken(key: string | null, exceptId?: string): boolean {
  return [...jobs.values()].some((j) => j.id !== exceptId && j.singletonKey === key && WAITING.includes(j.state));
}

const engine = {
  send: jest.fn(async (data: any, o: { singletonKey: string; priority: number; retryLimit: number }) => {
    if (keyTaken(o.singletonKey)) return null;
    const id = `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;
    jobs.set(id, {
      id, data: JSON.parse(JSON.stringify(data)), state: 'created', retryCount: 0, retryLimit: o.retryLimit,
      startAfter: clock(), startedOn: null, createdOn: clock(), completedOn: null, singletonKey: o.singletonKey,
      output: null, priority: o.priority,
    });
    return id;
  }),
  fetch: jest.fn(async (n: number) => {
    const due = [...jobs.values()]
      .filter((j) => (j.state === 'created' || j.state === 'retry') && j.startAfter.getTime() <= now)
      .sort((a, b) => b.priority - a.priority || a.createdOn.getTime() - b.createdOn.getTime())
      .slice(0, n);
    for (const j of due) {
      if (j.startedOn) j.retryCount++;
      j.state = 'active';
      j.startedOn = clock();
    }
    return due.map((j) => ({ ...j }));
  }),
  complete: jest.fn(async (id: string, output: any) => {
    const j = jobs.get(id)!;
    j.state = 'completed'; j.output = output; j.completedOn = clock();
  }),
  fail: jest.fn(async (id: string, output: any) => {
    const j = jobs.get(id)!;
    j.output = output;
    if (j.retryCount < j.retryLimit) {
      j.state = 'retry';
      j.startAfter = new Date(now + 30_000 * 2 ** j.retryCount);
    } else {
      j.state = 'failed'; j.completedOn = clock();
    }
  }),
  cancel: jest.fn(async (ids: string[]) => {
    for (const id of ids) {
      const j = jobs.get(id)!;
      if (['created', 'retry', 'active'].includes(j.state)) { j.state = 'cancelled'; j.completedOn = clock(); }
    }
  }),
  resume: jest.fn(async (id: string) => {
    const j = jobs.get(id)!;
    if (j.state !== 'cancelled') return;
    if (keyTaken(j.singletonKey, id)) throw uniqueViolation();
    j.state = 'created'; j.completedOn = null;
  }),
  retry: jest.fn(async (id: string) => {
    const j = jobs.get(id)!;
    if (j.state !== 'failed') return;
    if (keyTaken(j.singletonKey, id)) throw uniqueViolation();
    j.state = 'retry'; j.retryLimit++; j.completedOn = null;
  }),
  find: jest.fn(async (o: { id?: string; key?: string; data?: any }) =>
    [...jobs.values()]
      .filter((j) => (o.id === undefined || j.id === o.id) && (o.key === undefined || j.singletonKey === o.key))
      .filter((j) => !o.data || Object.entries(o.data).every(([k, v]) => j.data?.[k] === v))
      .map((j) => ({ ...j })),
  ),
};

// ---------------------------------------------------------------------------
// Database stand-in
// ---------------------------------------------------------------------------

let gate: { paused: boolean; rate: number; recent: number };
let people: Record<string, { email: string; first_name: string; status: string; deleted_at: Date | null }>;
let tokens: Array<{ account_id: string; token_hash: string }>;
let sql: Array<{ text: string; params: unknown[] }>;

const mockQuery = jest.fn(async (text: string, params: unknown[] = []): Promise<{ rows: any[]; rowCount?: number }> => {
  sql.push({ text, params });
  const s = text.replace(/\s+/g, ' ').trim();
  if (s.includes('bool_or(s.queue_paused_at IS NOT NULL)')) return { rows: [{ paused: gate.paused, rate: gate.rate, recent: gate.recent }] };
  if (s.startsWith('SELECT (queue_paused_at IS NOT NULL) AS queue_paused, queue_paused_at')) {
    return { rows: [{ queue_paused: gate.paused, queue_paused_at: null, queue_rate_per_minute: gate.rate }] };
  }
  if (s.startsWith('UPDATE email_settings')) {
    if (typeof params[1] === 'boolean') gate.paused = params[1];
    if (typeof params[2] === 'number') gate.rate = params[2];
    return { rows: [{ organization_id: params[0] }], rowCount: 1 };
  }
  if (s.includes('FROM person_directory WHERE id = $1')) {
    const p = people[params[0] as string];
    return { rows: p ? [{ ...p, account_status: p.status, person_deleted_at: p.deleted_at }] : [] };
  }
  if (s.startsWith('INSERT INTO password_setup_tokens')) {
    tokens.push({ account_id: params[0] as string, token_hash: params[1] as string });
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('DELETE FROM password_setup_tokens WHERE token_hash = $1')) {
    tokens = tokens.filter((t) => t.token_hash !== params[0]);
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('DELETE FROM password_setup_tokens WHERE account_id = $1')) {
    tokens = tokens.filter((t) => !(t.account_id === params[0] && t.token_hash !== params[1]));
    return { rows: [], rowCount: 1 };
  }
  if (s.includes('FROM organizations')) return { rows: [{ name: 'Example Co' }] };
  return { rows: [], rowCount: 0 };
});

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.unstable_mockModule('../utils/logger.js', () => ({ logger }));
jest.unstable_mockModule('../config/public-address.js', () => ({ appUrl: () => 'https://helios.example.com' }));
const mockSendEmail = jest.fn<(req: any) => Promise<any>>();
jest.unstable_mockModule('../services/email-delivery.service.js', () => ({ sendEmail: mockSendEmail }));
jest.unstable_mockModule('pg-boss', () => ({ PgBoss: class {} }));

const queue = await import('../services/email-queue.service.js');
const { PasswordSetupService } = await import('../services/password-setup.service.js');
const { PRIORITY_CONFIG } = await import('../lib/email-queue-policy.js');

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '33333333-3333-4333-8333-333333333333';
const sha256 = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');

/** A purpose whose sends follow a script: one outcome per attempt. */
const script: Array<{ sent: true } | { sent: false; code: string; message: string }> = [];
const scripted = jest.fn(async () => script.shift() ?? { sent: false, code: 'smtp-error', message: 'Connection refused' });
queue.registerEmailIntent('test_notice', scripted);
const fail = { sent: false as const, code: 'smtp-error', message: 'Connection refused' };

function notice(person = USER, extra: Partial<Parameters<typeof queue.enqueueEmail>[0]> = {}) {
  return queue.enqueueEmail({
    organizationId: ORG,
    purpose: 'test_notice',
    to: 'manager@example.org',
    subjectUserId: person,
    inputs: { kind: 'task_assigned' },
    dedupeKey: `test_notice:${person}`,
    priority: 'high',
    ...extra,
  });
}

beforeEach(() => {
  now = Date.parse('2026-12-07T10:00:00Z');
  // The service compares job times with Date.now(); keep it on the same clock
  // as the stand-in, or the 72-hour window test starts failing three days after
  // the fixed date above.
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  jobs = new Map();
  gate = { paused: false, rate: 30, recent: 0 };
  people = { [USER]: { email: 'ava@example.com', first_name: 'Ava', status: 'invited', deleted_at: null } };
  tokens = [];
  sql = [];
  script.length = 0;
  mockSendEmail.mockReset();
  mockSendEmail.mockResolvedValue({ success: true });
  queue.useEmailQueueEngineForTests(engine as any);
});

describe('retries', () => {
  it('tries a failed send again after the backoff, and sends it', async () => {
    script.push(fail, { sent: true });
    const first = await notice();
    expect(first).toMatchObject({ state: 'queued', reason: 'retrying', lastError: 'Connection refused' });
    expect(queue.queuedReasonText(first as any)).toBe('the first try failed (Connection refused), and Helios will try again');

    // Not before its time.
    expect(await queue.processDueEmails()).toBe(0);
    now += 60_000;
    expect(await queue.processDueEmails()).toBe(1);

    expect(scripted).toHaveBeenCalledTimes(2);
    const [job] = [...jobs.values()];
    expect(job.state).toBe('completed');
    const overview = await queue.getQueueOverview(ORG);
    expect(overview.counts).toMatchObject({ sent: 1, pending: 0, failed: 0 });
    expect(overview.items).toEqual([]);
  });

  it('gives up after the attempt cap, shows it as failed, and an admin can retry it', async () => {
    scripted.mockClear();
    const outcome = await notice();
    expect(outcome.state).toBe('queued');
    for (let i = 0; i < 20; i++) {
      now += 2 * 60 * 60 * 1000;
      await queue.processDueEmails();
    }
    const cap = PRIORITY_CONFIG.high.maxAttempts;
    expect(scripted).toHaveBeenCalledTimes(cap);

    const overview = await queue.getQueueOverview(ORG);
    expect(overview.counts.failed).toBe(1);
    expect(overview.items[0]).toMatchObject({
      status: 'failed', attempts: cap, max_attempts: cap, last_error: 'Connection refused', to_email: 'manager@example.org',
    });

    script.push({ sent: true });
    const retried = await queue.retryQueuedEmail(ORG, overview.items[0].id);
    expect(retried).toEqual({ result: 'ok', outcome: { state: 'sent', queueId: overview.items[0].id } });
    expect(scripted).toHaveBeenCalledTimes(cap + 1);
  });
});

describe('no storms', () => {
  it('does not queue the same email for the same person twice', async () => {
    gate.paused = true;
    const first = await notice();
    const again = await notice();
    expect(first).toMatchObject({ state: 'queued', reason: 'paused' });
    expect(again).toEqual({ state: 'duplicate', queueId: first.queueId, existingStatus: 'pending' });
    expect(jobs.size).toBe(1);

    // Someone else is a different key.
    const other = await notice('44444444-4444-4444-8444-444444444444');
    expect(other.state).toBe('queued');
    expect(jobs.size).toBe(2);
  });

  it('with skipIfSentWithinHours, a recently sent email counts as done', async () => {
    script.push({ sent: true }, { sent: true });
    expect((await notice()).state).toBe('sent');
    const rerun = await notice(USER, { skipIfSentWithinHours: 72 });
    expect(rerun).toMatchObject({ state: 'duplicate', existingStatus: 'sent' });
    // An admin asking again (no window) gets a new one.
    expect((await notice()).state).toBe('sent');
    expect(scripted).toHaveBeenCalledTimes(2);
  });

  it('pause holds every waiting email until it is resumed', async () => {
    script.push({ sent: true });
    await queue.setQueueControls(ORG, { paused: true }, null);
    const outcome = await notice();
    expect(outcome).toMatchObject({ state: 'queued', reason: 'paused' });
    now += 60 * 60 * 1000;
    expect(await queue.processDueEmails()).toBe(0);
    expect(scripted).not.toHaveBeenCalled();
    expect(engine.fetch).not.toHaveBeenCalled();

    await queue.setQueueControls(ORG, { paused: false }, null);
    expect(await queue.processDueEmails()).toBe(1);
    expect([...jobs.values()][0].state).toBe('completed');
  });

  it('holds what is over the sending limit', async () => {
    gate.recent = 30;
    const outcome = await notice();
    expect(outcome).toMatchObject({ state: 'queued', reason: 'rate-limited' });
    expect(scripted).not.toHaveBeenCalled();
  });

  it('an admin can cancel waiting emails, one or all', async () => {
    gate.paused = true;
    const a = await notice();
    await notice('44444444-4444-4444-8444-444444444444');
    expect(await queue.cancelQueuedEmail(ORG, a.queueId!)).toBe(true);
    expect(await queue.cancelAllWaiting(ORG)).toBe(1);
    gate.paused = false;
    expect(await queue.processDueEmails()).toBe(0);
    expect((await queue.getQueueOverview(ORG)).counts).toMatchObject({ cancelled: 2, pending: 0 });
  });
});

describe('email not set up', () => {
  it('is not retried on its own; an admin retries it once it is set up', async () => {
    script.push({ sent: false, code: 'email-not-configured', message: 'Email is not configured.' });
    const outcome = await notice();
    expect(outcome).toMatchObject({ state: 'failed', code: 'email-not-configured' });
    for (let i = 0; i < 5; i++) {
      now += 2 * 60 * 60 * 1000;
      await queue.processDueEmails();
    }
    expect(scripted).toHaveBeenCalledTimes(1);

    script.push({ sent: true });
    const retried = await queue.retryQueuedEmail(ORG, outcome.queueId!);
    expect(retried).toMatchObject({ result: 'ok', outcome: { state: 'sent' } });
  });

  it('Retry is refused while an equal email is already waiting', async () => {
    script.push({ sent: false, code: 'email-not-configured', message: 'x' });
    const dead = await notice();
    gate.paused = true;
    await notice();
    expect(await queue.retryQueuedEmail(ORG, dead.queueId!)).toEqual({ result: 'duplicate' });
  });
});

describe('intent, not message', () => {
  it('refuses inputs that look like a message or a secret', async () => {
    for (const inputs of [
      { html: '<p>Hi</p>' },
      { subject: 'Welcome' },
      { password: 'x' },
      { setupToken: 'abc' },
      { nested: { body: 'text' } },
      { note: 'https://helios.example.com/setup-password#token=abc' },
    ]) {
      const outcome = await notice(USER, { inputs });
      expect(outcome).toMatchObject({ state: 'failed', code: 'invalid-intent' });
    }
    expect(jobs.size).toBe(0);
  });

  it('a queued setup email holds no body, link, token or password', async () => {
    gate.paused = true;
    const outcome = await PasswordSetupService.sendPasswordSetupEmail(USER, ORG, 'ava.home@example.org', 48, 'admin-1');
    expect(outcome).toMatchObject({ state: 'queued', reason: 'paused' });

    const [job] = [...jobs.values()];
    expect(job.data).toEqual({
      organizationId: ORG,
      purpose: 'password_setup',
      to: 'ava.home@example.org',
      subjectUserId: USER,
      inputs: { expiryHours: 48 },
      requestedBy: 'admin-1',
    });
    const stored = JSON.stringify(job);
    expect(stored).not.toMatch(/token|setup-password|https?:|<|password_hash/i);
    // Nothing was minted while it waits.
    expect(tokens).toEqual([]);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("mints the setup link's token only when the email goes out", async () => {
    gate.paused = true;
    await PasswordSetupService.sendPasswordSetupEmail(USER, ORG, 'ava.home@example.org', 48, 'admin-1');
    expect(sql.some((q) => q.text.includes('INSERT INTO password_setup_tokens'))).toBe(false);

    now += 5 * 60 * 1000;
    gate.paused = false;
    expect(await queue.processDueEmails()).toBe(1);

    expect(tokens).toHaveLength(1);
    const sent = mockSendEmail.mock.calls[0][0];
    expect(sent).toMatchObject({ to: 'ava.home@example.org', purpose: 'password_setup' });
    const token = String(sent.text).match(/#token=([0-9a-f]{64})/)![1];
    expect(tokens[0]).toEqual({ account_id: USER, token_hash: sha256(token) });
    // The job still holds no part of it.
    expect(JSON.stringify([...jobs.values()])).not.toContain(token);
  });

  it('a failed send removes the link it made; the retry makes a new one', async () => {
    mockSendEmail.mockResolvedValueOnce({ success: false, error: { code: 'smtp-error', message: 'Connection refused' } });
    const outcome = await PasswordSetupService.sendPasswordSetupEmail(USER, ORG, 'ava.home@example.org', 48);
    expect(outcome).toMatchObject({ state: 'queued', reason: 'retrying' });
    expect(tokens).toEqual([]);

    now += 60_000;
    await queue.processDueEmails();
    expect(tokens).toHaveLength(1);
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    const first = String(mockSendEmail.mock.calls[0][0].text).match(/#token=([0-9a-f]{64})/)![1];
    const second = String(mockSendEmail.mock.calls[1][0].text).match(/#token=([0-9a-f]{64})/)![1];
    expect(first).not.toBe(second);
    expect(tokens[0].token_hash).toBe(sha256(second));
  });

  it('sends nothing to a person who was deleted or suspended while the email waited', async () => {
    gate.paused = true;
    await PasswordSetupService.sendPasswordSetupEmail(USER, ORG, 'ava.home@example.org', 48);
    people[USER].status = 'suspended';
    gate.paused = false;
    await queue.processDueEmails();

    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(tokens).toEqual([]);
    const overview = await queue.getQueueOverview(ORG);
    expect(overview.items[0]).toMatchObject({ status: 'cancelled', last_error_code: 'no-longer-applies' });
  });
});
