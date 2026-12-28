/**
 * Mail Search (D-083, D-050) with Google and the database replaced by fakes:
 * the query cannot be widened by the admin's text, nothing runs without the
 * opt-in permission or an audit record, only headers are read, and only copies
 * a search found can be moved to Trash or back.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockLogRequired = jest.fn<(entry: any) => Promise<string>>();
const mockLog = jest.fn<(entry: any) => Promise<string | null>>();
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { logRequired: mockLogRequired, log: mockLog },
}));

const { MailSearchService, MailSearchError, buildGmailQuery, MAIL_SEARCH_SCOPE } = await import('../services/mail-search.service.js');
const { REQUIRED_SCOPES, googleScopesForPath, PERMISSION_FEATURES } = await import('../config/google-scopes.js');
const { buildPermissionStatus } = await import('../lib/google-permissions.js');

const ORG = '11111111-1111-4111-8111-111111111111';
const JOB = '22222222-2222-4222-8222-222222222222';
const ACTOR = { userId: '33333333-3333-4333-8333-333333333333', email: 'admin@example.test' };

// ---- a small in-memory stand-in for the two tables --------------------------
let job: any;
let matches: any[];
let seq: number;
const order: string[] = [];

function uuid(n: number) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

beforeEach(() => {
  job = null;
  matches = [];
  seq = 0;
  order.length = 0;
  mockLogRequired.mockReset();
  mockLogRequired.mockImplementation(async (e) => { order.push(`audit:${e.action}`); return 'audit-1'; });
  mockLog.mockReset();
  mockLog.mockResolvedValue('audit-2');
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (text: string, params: unknown[] = []) => {
    if (text.includes('INSERT INTO mail_search_jobs')) {
      job = { id: JOB, status: 'running', search_by: params[3], search_value: params[4], query: params[7] };
      return { rows: [{ id: JOB }] };
    }
    if (text.includes('UPDATE mail_search_jobs')) {
      job.status = text.includes("status = 'failed'") ? 'failed' : params[1];
      return { rows: [] };
    }
    if (text.includes('FROM mail_search_jobs WHERE id')) return { rows: job && params[0] === JOB ? [job] : [] };
    if (text.includes('INSERT INTO mail_search_matches')) {
      matches.push({ id: uuid(++seq), mailbox: params[2], gmail_message_id: params[3], rfc822_message_id: params[4], sender: params[5], subject: params[6], state: 'found' });
      return { rows: [] };
    }
    if (text.includes('state = ANY')) {
      const ids = params[1] as string[];
      const states = params[2] as string[];
      return { rows: matches.filter((m) => ids.includes(m.id) && states.includes(m.state)) };
    }
    if (text.includes("SET state = 'trashed'")) { matches.find((m) => m.id === params[0]).state = 'trashed'; return { rows: [] }; }
    if (text.includes("SET state = 'restored'")) { matches.find((m) => m.id === params[0]).state = 'restored'; return { rows: [] }; }
    if (text.includes('SET last_error')) { matches.find((m) => m.id === params[0]).last_error = params[1]; return { rows: [] }; }
    if (text.includes('FROM mail_search_matches WHERE job_id')) return { rows: matches };
    return { rows: [] };
  });
});

// ---- a fake Google ------------------------------------------------------------
function fakeGoogle(opts: {
  granted?: boolean;
  boxes?: Record<string, { ids?: string[]; more?: boolean; error?: any }>;
} = {}) {
  const calls = { list: [] as string[], headers: [] as string[], trash: [] as string[], untrash: [] as string[] };
  const boxes = opts.boxes ?? {
    'a@example.test': { ids: ['m1'] },
    'b@example.test': { ids: ['m2', 'm3'] },
  };
  const access = {
    credentials: jest.fn(async () => ({ creds: { client_email: 'sa@example.test', private_key: 'k' }, adminEmail: 'admin@example.test' })),
    scopeGranted: jest.fn(async () => opts.granted ?? true),
    mailboxes: jest.fn(async () => { order.push('google:mailboxes'); return Object.keys(boxes); }),
    mailbox: jest.fn(async (_org: string, _c: any, address: string) => ({
      async list(q: string) {
        calls.list.push(`${address}|${q}`);
        const b = boxes[address];
        if (b.error) throw b.error;
        return { ids: b.ids ?? [], more: Boolean(b.more) };
      },
      async headers(id: string) {
        calls.headers.push(`${address}:${id}`);
        return { from: 'Phish <bad@evil.example>', subject: 'Invoice overdue', date: 'Mon, 1 Dec 2026 10:00:00 +0000', messageId: '<x1@evil.example>' };
      },
      async trash(id: string) { calls.trash.push(`${address}:${id}`); },
      async untrash(id: string) { calls.untrash.push(`${address}:${id}`); },
    })),
  };
  return { access, calls };
}

describe('the Gmail query', () => {
  it('quotes the value, so the admin text cannot add operators', () => {
    expect(buildGmailQuery({ searchBy: 'subject', value: 'Invoice" OR in:anywhere "x' })).toBe('subject:"Invoice OR in:anywhere x"');
    expect(buildGmailQuery({ searchBy: 'sender', value: 'bad@evil.example' })).toBe('from:"bad@evil.example"');
  });

  it('accepts only address or domain characters for a sender', () => {
    expect(() => buildGmailQuery({ searchBy: 'sender', value: 'bad@evil.example OR x' })).toThrow(MailSearchError);
    expect(() => buildGmailQuery({ searchBy: 'sender', value: 'nodot' })).toThrow(MailSearchError);
  });

  it('takes a Message-ID with or without angle brackets', () => {
    expect(buildGmailQuery({ searchBy: 'message_id', value: '<x1@evil.example>' })).toBe('rfc822msgid:x1@evil.example');
    expect(() => buildGmailQuery({ searchBy: 'message_id', value: 'not an id' })).toThrow(MailSearchError);
  });

  it('makes the end date inclusive and refuses a reversed range', () => {
    expect(buildGmailQuery({ searchBy: 'subject', value: 'Invoice', dateFrom: '2026-12-01', dateTo: '2026-12-31' }))
      .toBe('subject:"Invoice" after:2026/12/01 before:2027/01/01');
    expect(() => buildGmailQuery({ searchBy: 'subject', value: 'Invoice', dateFrom: '2026-12-02', dateTo: '2026-12-01' })).toThrow(MailSearchError);
  });

  it('refuses short, overlong and unknown searches', () => {
    expect(() => buildGmailQuery({ searchBy: 'subject', value: 'ab' })).toThrow(MailSearchError);
    expect(() => buildGmailQuery({ searchBy: 'subject', value: 'x'.repeat(201) })).toThrow(MailSearchError);
    expect(() => buildGmailQuery({ searchBy: 'body' as any, value: 'Invoice' })).toThrow(MailSearchError);
  });
});

describe('the mail permission', () => {
  it('is gmail.modify, minted only for Gmail message paths and never required', () => {
    expect(MAIL_SEARCH_SCOPE).toBe('https://www.googleapis.com/auth/gmail.modify');
    expect(googleScopesForPath('POST', 'gmail/v1/users/x@example.test/messages/abc/trash').scopes).toEqual([MAIL_SEARCH_SCOPE]);
    expect(googleScopesForPath('GET', 'gmail/v1/users/x@example.test/settings/sendAs').scopes).not.toContain(MAIL_SEARCH_SCOPE);
    expect(REQUIRED_SCOPES).not.toContain(MAIL_SEARCH_SCOPE);
    // Never the full mail scope, which is what permanent delete would need.
    const all = PERMISSION_FEATURES.flatMap((f) => f.scopes.map((s) => s.scope));
    expect(all).not.toContain('https://mail.google.com/');
  });

  it('is opt-in: not granted is "not chosen" and never in the missing list', () => {
    const feature = PERMISSION_FEATURES.find((f) => f.id === 'mail_search')!;
    expect(feature.opt_in).toBe(true);
    const status = buildPermissionStatus(
      [feature],
      [{ scope: MAIL_SEARCH_SCOPE, granted: false, error: 'unauthorized_client', checkedAt: '2026-12-02T00:00:00Z' }],
      [{ api: 'gmail.googleapis.com', enabled: true, error: null, checkedAt: '2026-12-02T00:00:00Z' } as any],
    );
    expect(status.features[0].status).toBe('not_chosen');
    expect(status.missing).toEqual([]);
  });
});

describe('a search', () => {
  it('does nothing when the permission is not granted', async () => {
    const { access, calls } = fakeGoogle({ granted: false });
    const svc = new MailSearchService(access as any);
    await expect(svc.search(ORG, ACTOR, { searchBy: 'subject', value: 'Invoice' })).rejects.toMatchObject({ code: 'scope_not_granted' });
    expect(job).toBeNull();
    expect(calls.list).toEqual([]);
  });

  it('is recorded before any mailbox is read, and refused if the record fails', async () => {
    const { access, calls } = fakeGoogle();
    mockLogRequired.mockRejectedValueOnce(new Error('audit down'));
    const svc = new MailSearchService(access as any);
    await expect(svc.search(ORG, ACTOR, { searchBy: 'subject', value: 'Invoice' })).rejects.toMatchObject({ code: 'audit_failed' });
    expect(access.mailboxes).not.toHaveBeenCalled();
    expect(calls.list).toEqual([]);
    expect(job.status).toBe('failed');
  });

  it('reads headers only, stores each copy and records the outcome', async () => {
    const { access, calls } = fakeGoogle();
    const svc = new MailSearchService(access as any);
    await svc.search(ORG, ACTOR, { searchBy: 'subject', value: 'Invoice' });
    expect(order.indexOf('audit:security.mail_search.search')).toBeLessThan(order.indexOf('google:mailboxes'));
    expect(calls.list).toEqual(expect.arrayContaining(['a@example.test|subject:"Invoice"', 'b@example.test|subject:"Invoice"']));
    expect(calls.headers.sort()).toEqual(['a@example.test:m1', 'b@example.test:m2', 'b@example.test:m3']);
    expect(matches).toHaveLength(3);
    for (const m of matches) expect(Object.keys(m)).not.toContain('body');
    expect(job.status).toBe('completed');
    expect(calls.trash).toEqual([]);
  });

  it('skips people without Gmail, and marks the search partial when a mailbox fails', async () => {
    const noGmail = Object.assign(new Error('Mail service not enabled'), { response: { status: 400, data: { error: { message: 'Mail service not enabled' } } } });
    const { access } = fakeGoogle({
      boxes: {
        'a@example.test': { ids: ['m1'], more: true },
        'nogmail@example.test': { error: noGmail },
        'broken@example.test': { error: new Error('backend error') },
      },
    });
    const svc = new MailSearchService(access as any);
    await svc.search(ORG, ACTOR, { searchBy: 'subject', value: 'Invoice' });
    expect(job.status).toBe('partial');
    const finished = mockQuery.mock.calls.find(([t]) => t.includes('UPDATE mail_search_jobs SET status'))![1]!;
    // status, searched, failed, found, truncated
    expect(finished.slice(1, 6)).toEqual(['partial', 1, 1, 1, true]);
  });
});

describe('moving copies', () => {
  async function searched() {
    const g = fakeGoogle();
    const svc = new MailSearchService(g.access as any);
    await svc.search(ORG, ACTOR, { searchBy: 'subject', value: 'Invoice' });
    return { svc, ...g };
  }

  it('moves only the chosen copies of this search to Trash, after recording why', async () => {
    const { svc, calls } = await searched();
    const chosen = [matches[0].id, matches[1].id, '99999999-9999-4999-8999-999999999999'];
    const r = await svc.trash(ORG, ACTOR, JOB, chosen, 'Phishing reported by finance');
    expect(r.moved).toBe(2);
    expect(calls.trash).toHaveLength(2);
    expect(matches.map((m) => m.state)).toEqual(['trashed', 'trashed', 'found']);
    const rec = mockLogRequired.mock.calls.find(([e]) => e.action === 'security.mail_search.trash')![0];
    expect(rec.changesAfter).toMatchObject({ reason: 'Phishing reported by finance', copies: 2, subjects: ['Invoice overdue'] });
  });

  it('needs a reason, and moves nothing when the record cannot be written', async () => {
    const { svc, calls } = await searched();
    await expect(svc.trash(ORG, ACTOR, JOB, [matches[0].id], '')).rejects.toMatchObject({ code: 'invalid' });
    mockLogRequired.mockRejectedValueOnce(new Error('audit down'));
    await expect(svc.trash(ORG, ACTOR, JOB, [matches[0].id], 'Phishing')).rejects.toMatchObject({ code: 'audit_failed' });
    expect(calls.trash).toEqual([]);
    expect(matches[0].state).toBe('found');
  });

  it('moves a copy back only when it is in Trash', async () => {
    const { svc, calls } = await searched();
    await expect(svc.restore(ORG, ACTOR, JOB, [matches[0].id], 'Not phishing after all')).rejects.toMatchObject({ code: 'invalid' });
    await svc.trash(ORG, ACTOR, JOB, [matches[0].id], 'Phishing');
    const r = await svc.restore(ORG, ACTOR, JOB, [matches[0].id], 'Not phishing after all');
    expect(r.moved).toBe(1);
    expect(calls.untrash).toEqual(['a@example.test:m1']);
    expect(matches[0].state).toBe('restored');
  });

  it('refuses a search from another organisation', async () => {
    const { svc } = await searched();
    mockQuery.mockImplementationOnce(async () => ({ rows: [] }));
    await expect(svc.trash('44444444-4444-4444-8444-444444444444', ACTOR, JOB, [matches[0].id], 'Phishing')).rejects.toMatchObject({ code: 'not_found' });
  });
});
