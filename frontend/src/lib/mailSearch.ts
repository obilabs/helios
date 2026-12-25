/**
 * Mail Search screen rules, kept apart from the page so they are tested: copies
 * of one message are grouped together, and the summary says plainly what was
 * searched and what was found.
 */

export interface MatchRow {
  id: string;
  mailbox: string;
  gmail_message_id: string;
  rfc822_message_id: string | null;
  sender: string | null;
  subject: string | null;
  message_date: string | null;
  state: 'found' | 'trashed' | 'restored';
  last_error: string | null;
  trashed_at: string | null;
  restored_at: string | null;
}

export interface JobRow {
  id: string;
  created_at: string;
  created_by_email: string | null;
  search_by: 'sender' | 'subject' | 'message_id';
  search_value: string;
  date_from: string | null;
  date_to: string | null;
  status: 'running' | 'completed' | 'partial' | 'failed';
  mailboxes_searched: number;
  mailboxes_failed: number;
  match_count: number;
  truncated: boolean;
  error_message: string | null;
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
    const key = m.rfc822_message_id ? `id:${m.rfc822_message_id}` : `hdr:${m.sender ?? ''}|${m.subject ?? ''}|${m.message_date ?? ''}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, subject: m.subject, sender: m.sender, date: m.message_date, copies: [], trashed: 0 };
      groups.set(key, g);
    }
    g.copies.push(m);
    if (m.state === 'trashed') g.trashed++;
  }
  return [...groups.values()];
}

export function searchSummary(job: JobRow): string {
  if (job.status === 'failed') return `The search failed${job.error_message ? `: ${job.error_message}` : '.'}`;
  if (job.status === 'running') return 'Searching…';
  const boxes = `${job.mailboxes_searched} ${job.mailboxes_searched === 1 ? 'mailbox' : 'mailboxes'}`;
  if (job.match_count === 0) return `Searched ${boxes}. No copies found.`;
  return `Searched ${boxes}. Found ${job.match_count} ${job.match_count === 1 ? 'copy' : 'copies'}.`;
}
