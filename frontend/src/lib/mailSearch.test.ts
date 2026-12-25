import { describe, it, expect } from 'vitest';
import { groupCopies, searchSummary, type MatchRow, type JobRow } from './mailSearch';

const row = (over: Partial<MatchRow>): MatchRow => ({
  id: over.id ?? 'x', mailbox: 'a@example.test', gmail_message_id: 'g', rfc822_message_id: '<m1@example.test>',
  sender: 'Bad <bad@evil.example>', subject: 'Invoice', message_date: 'Mon, 1 Dec 2026', state: 'found',
  last_error: null, trashed_at: null, restored_at: null, ...over,
});

const job = (over: Partial<JobRow>): JobRow => ({
  id: 'j', created_at: '2026-12-02T00:00:00Z', created_by_email: null, search_by: 'subject', search_value: 'Invoice',
  date_from: null, date_to: null, status: 'completed', mailboxes_searched: 12, mailboxes_failed: 0, match_count: 3,
  truncated: false, error_message: null, ...over,
});

describe('groupCopies', () => {
  it('puts copies of one message together by its Message-ID and counts those in Trash', () => {
    const g = groupCopies([
      row({ id: '1', mailbox: 'a@example.test' }),
      row({ id: '2', mailbox: 'b@example.test', subject: 'Fwd: Invoice', state: 'trashed' }),
      row({ id: '3', rfc822_message_id: '<m2@example.test>', subject: 'Other' }),
    ]);
    expect(g).toHaveLength(2);
    expect(g[0].copies.map((c) => c.id)).toEqual(['1', '2']);
    expect(g[0].trashed).toBe(1);
    expect(g[0].date).toBe('Mon, 1 Dec 2026');
  });

  it('without a Message-ID, groups only when sender, subject and date all agree', () => {
    const g = groupCopies([
      row({ id: '1', rfc822_message_id: null }),
      row({ id: '2', rfc822_message_id: null }),
      row({ id: '3', rfc822_message_id: null, message_date: 'Tue, 2 Dec 2026' }),
    ]);
    expect(g.map((x) => x.copies.length)).toEqual([2, 1]);
  });
});

describe('searchSummary', () => {
  it('says how many mailboxes were searched and what was found', () => {
    expect(searchSummary(job({}))).toBe('Searched 12 mailboxes. Found 3 copies.');
    expect(searchSummary(job({ match_count: 1 }))).toBe('Searched 12 mailboxes. Found 1 copy.');
    expect(searchSummary(job({ match_count: 0, mailboxes_searched: 1 }))).toBe('Searched 1 mailbox. No copies found.');
    expect(searchSummary(job({ status: 'failed', error_message: 'Google refused' }))).toBe('The search failed: Google refused');
  });
});
