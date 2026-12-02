/**
 * Mail Search screen rules, kept apart from the page so they are tested: copies
 * of one message are grouped together, and the summary says plainly what was
 * searched and what was found.
 */

export interface MatchRow {
  id: string;
  mailbox: string;
  gmailMessageId: string;
  rfc822MessageId: string | null;
  sender: string | null;
  subject: string | null;
  messageDate: string | null;
  state: 'found' | 'trashed' | 'restored';
  lastError: string | null;
  trashedAt: string | null;
  restoredAt: string | null;
}

export interface JobRow {
  id: string;
  createdAt: string;
  createdByEmail: string | null;
  searchBy: 'sender' | 'subject' | 'messageId';
  searchValue: string;
  dateFrom: string | null;
  dateTo: string | null;
  status: 'running' | 'completed' | 'partial' | 'failed';
  mailboxesSearched: number;
  mailboxesFailed: number;
  matchCount: number;
  truncated: boolean;
  errorMessage: string | null;
}

export interface MessageGroup {
  key: string;
  subject: string | null;
  sender: string | null;
  date: string | null;
  copies: MatchRow[];
  trashed: number;
}

/**
 * One group per message. The Message-ID header identifies a message across
 * mailboxes; without it (rare), sender and subject stand in, so copies are never
 * merged across different messages by accident of a missing header alone.
 */
export function groupCopies(matches: MatchRow[]): MessageGroup[] {
  const groups = new Map<string, MessageGroup>();
  for (const m of matches) {
    const key = m.rfc822MessageId ? `id:${m.rfc822MessageId}` : `hdr:${m.sender ?? ''}|${m.subject ?? ''}|${m.messageDate ?? ''}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, subject: m.subject, sender: m.sender, date: m.messageDate, copies: [], trashed: 0 };
      groups.set(key, g);
    }
    g.copies.push(m);
    if (m.state === 'trashed') g.trashed++;
  }
  return [...groups.values()];
}

export function searchSummary(job: JobRow): string {
  if (job.status === 'failed') return `The search failed${job.errorMessage ? `: ${job.errorMessage}` : '.'}`;
  if (job.status === 'running') return 'Searching…';
  const boxes = `${job.mailboxesSearched} ${job.mailboxesSearched === 1 ? 'mailbox' : 'mailboxes'}`;
  if (job.matchCount === 0) return `Searched ${boxes}. No copies found.`;
  return `Searched ${boxes}. Found ${job.matchCount} ${job.matchCount === 1 ? 'copy' : 'copies'}.`;
}
