import { describe, it, expect } from 'vitest';
import { groupCopies, searchSummary, type MatchRow, type JobRow } from './mailSearch';

const row = (over: Partial<MatchRow>): MatchRow => ({
  id: over.id ?? 'x', mailbox: 'a@example.test', gmailMessageId: 'g', rfc822MessageId: '<m1@example.test>',
  sender: 'Bad <bad@evil.example>', subject: 'Invoice', messageDate: 'Mon, 1 Dec 2026', state: 'found',
  lastError: null, trashedAt: null, restoredAt: null, ...over,
});

const job = (over: Partial<JobRow>): JobRow => ({
  id: 'j', createdAt: '2026-12-02T00:00:00Z', createdByEmail: null, searchBy: 'subject', searchValue: 'Invoice',
  dateFrom: null, dateTo: null, status: 'completed', mailboxesSearched: 12, mailboxesFailed: 0, matchCount: 3,
  truncated: false, errorMessage: null, ...over,
});

describe('groupCopies', () => {
  it('puts copies of one message together by its Message-ID and counts those in Trash', () => {
    const g = groupCopies([
      row({ id: '1', mailbox: 'a@example.test' }),
      row({ id: '2', mailbox: 'b@example.test', state: 'trashed' }),
      row({ id: '3', rfc822MessageId: '<m2@example.test>', subject: 'Other' }),
    ]);
    expect(g).toHaveLength(2);
    expect(g[0].copies.map((c) => c.id)).toEqual(['1', '2']);
    expect(g[0].trashed).toBe(1);
  });

  it('without a Message-ID, groups only when sender, subject and date all agree', () => {
    const g = groupCopies([
      row({ id: '1', rfc822MessageId: null }),
      row({ id: '2', rfc822MessageId: null }),
      row({ id: '3', rfc822MessageId: null, messageDate: 'Tue, 2 Dec 2026' }),
    ]);
    expect(g.map((x) => x.copies.length)).toEqual([2, 1]);
  });
});

describe('searchSummary', () => {
  it('says how many mailboxes were searched and what was found', () => {
    expect(searchSummary(job({}))).toBe('Searched 12 mailboxes. Found 3 copies.');
    expect(searchSummary(job({ matchCount: 0, mailboxesSearched: 1 }))).toBe('Searched 1 mailbox. No copies found.');
    expect(searchSummary(job({ status: 'failed', errorMessage: 'Google refused' }))).toBe('The search failed: Google refused');
  });
});
