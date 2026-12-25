import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Mail, Search, Trash2, Undo2, AlertTriangle, Copy, Check, History } from 'lucide-react';
import './EmailSecurity.css';
import { api, ApiError, apiPage, messageOf } from '../config/api';
import { useToast } from '../contexts/ToastContext';
import { groupCopies, searchSummary, type MatchRow, type JobRow } from '../lib/mailSearch';

const BASE = '/api/v1/email-security';

/**
 * Mail Search (D-083): find a named message in every mailbox, then move chosen
 * copies to Trash or back. Every search and move is recorded in the audit log
 * by the server before it happens. Message bodies are never shown.
 */

type SearchBy = 'sender' | 'subject' | 'message_id';

interface Status {
  connected: boolean;
  scope_granted: boolean | null;
  scope: string;
}

const PLACEHOLDER: Record<SearchBy, string> = {
  sender: 'billing@example.com or example.com',
  subject: 'The subject line, or part of it',
  message_id: '<abc123@mail.example.com>',
};

export const EmailSecurity: React.FC = () => {
  const { showError, showSuccess } = useToast();
  const [status, setStatus] = useState<Status | null>(null);
  // A failed status read: said, never taken for "connected" or "not connected".
  const [statusError, setStatusError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [searchBy, setSearchBy] = useState<SearchBy>('sender');
  const [value, setValue] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [searching, setSearching] = useState(false);
  const [job, setJob] = useState<JobRow | null>(null);
  const [matches, setMatches] = useState<MatchRow[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [history, setHistory] = useState<JobRow[]>([]);
  const [confirm, setConfirm] = useState<'trash' | 'restore' | null>(null);
  const [reason, setReason] = useState('');
  const [moving, setMoving] = useState(false);
  const [copied, setCopied] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await api<Status>(`${BASE}/status`));
      setStatusError(null);
    } catch (err) {
      setStatus(null);
      setStatusError(messageOf(err, 'Could not check Mail Search.'));
    }
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      // The most recent searches: the first page, newest first.
      setHistory((await apiPage<JobRow>(`${BASE}/searches?limit=25`)).data);
      setHistoryError(null);
    } catch (err) {
      // The list is a convenience; the search itself still works. Say it is missing.
      setHistoryError(messageOf(err, 'Recent searches could not be loaded.'));
    }
  }, []);

  useEffect(() => {
    loadStatus();
    loadHistory();
  }, [loadStatus, loadHistory]);

  const show = (data: { job: JobRow; matches: MatchRow[] }) => {
    setJob(data.job);
    setMatches(data.matches || []);
    setSelected(new Set());
  };

  const runSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    setSearching(true);
    try {
      const data = await api<{ job: JobRow; matches: MatchRow[] }>(`${BASE}/searches`, {
        method: 'POST',
        json: { search_by: searchBy, value, date_from: dateFrom || null, date_to: dateTo || null },
      });
      show(data);
      loadHistory();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'scope_not_granted') loadStatus();
      showError(messageOf(err, 'The search could not be run.'));
    } finally {
      setSearching(false);
    }
  };

  const openJob = async (id: string) => {
    try {
      show(await api<{ job: JobRow; matches: MatchRow[] }>(`${BASE}/searches/${encodeURIComponent(id)}`));
    } catch (err) {
      showError(messageOf(err, 'Could not load the search.'));
    }
  };

  const groups = useMemo(() => groupCopies(matches), [matches]);
  const chosen = matches.filter((m) => selected.has(m.id));
  const canTrash = chosen.filter((m) => m.state !== 'trashed');
  const canRestore = chosen.filter((m) => m.state === 'trashed');

  const toggle = (ids: string[], on: boolean) => {
    const next = new Set(selected);
    for (const id of ids) {
      if (on) next.add(id);
      else next.delete(id);
    }
    setSelected(next);
  };

  const move = async () => {
    if (!job || !confirm) return;
    const ids = (confirm === 'trash' ? canTrash : canRestore).map((m) => m.id);
    setMoving(true);
    try {
      const data = await api<{ job: JobRow; matches: MatchRow[]; moved: number; failed?: unknown[] }>(
        `${BASE}/searches/${encodeURIComponent(job.id)}/${confirm}`,
        { method: 'POST', json: { match_ids: ids, reason } },
      );
      show(data);
      const failed = data.failed?.length || 0;
      const verb = confirm === 'trash' ? 'moved to Trash' : 'moved back from Trash';
      if (failed > 0) showError(`${data.moved} ${data.moved === 1 ? 'copy' : 'copies'} ${verb}; ${failed} could not be. See the list.`);
      else showSuccess(`${data.moved} ${data.moved === 1 ? 'copy' : 'copies'} ${verb}.`);
      setConfirm(null);
      setReason('');
    } catch (err) {
      showError(messageOf(err, 'Nothing was moved.'));
    } finally {
      setMoving(false);
    }
  };

  const copyScope = async () => {
    if (!status?.scope) return;
    try {
      await navigator.clipboard.writeText(status.scope);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked: the scope is on screen to copy by hand.
    }
  };

  const ready = status?.connected === true && status.scope_granted === true;
  const confirmCount = confirm === 'trash' ? canTrash.length : canRestore.length;

  return (
    <div className="mail-search-page">
      <header className="mail-search-header">
        <Mail size={20} aria-hidden="true" />
        <div>
          <h1>Mail Search</h1>
          <p>
            Find a message in every mailbox and move the copies to Trash, where Gmail keeps them for 30 days.
            Every search and every move is recorded in the audit log. Message bodies are never shown.
          </p>
        </div>
      </header>

      {statusError && (
        <div className="mail-search-notice" role="alert">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>{statusError} Mail Search cannot be used until its status is known.</span>
          <button type="button" className="btn-secondary" onClick={loadStatus}>Retry</button>
        </div>
      )}

      {status && !status.connected && (
        <div className="mail-search-notice" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>Connect Google Workspace in Settings first.</span>
        </div>
      )}

      {status?.connected && status.scope_granted === false && (
        <div className="mail-search-notice" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <div>
            <p>
              <strong>Mail Search is off: its Google permission is not granted.</strong> It is the only Helios feature
              that reaches mail, so it is never granted by default. It lets Helios search mailboxes for a message you
              name and move it to Trash or back. It cannot delete mail permanently.
            </p>
            <p>
              To turn it on, add this permission to Helios's client in Google Admin, Security, API controls,
              Domain-wide delegation:
            </p>
            <p className="mail-search-scope">
              <code>{status.scope}</code>
              <button type="button" className="btn-secondary" onClick={copyScope}>
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                {copied ? ' Copied' : ' Copy'}
              </button>
            </p>
          </div>
        </div>
      )}

      {status?.connected && status.scope_granted === null && (
        <div className="mail-search-notice" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>Helios could not check the Mail Search permission with Google. A search will say if it is missing.</span>
        </div>
      )}

      <form className="mail-search-form" onSubmit={runSearch}>
        <label>
          <span>Search by</span>
          <select value={searchBy} onChange={(e) => setSearchBy(e.target.value as SearchBy)}>
            <option value="sender">Sender</option>
            <option value="subject">Subject</option>
            <option value="message_id">Message ID</option>
          </select>
        </label>
        <label className="mail-search-value">
          <span>{searchBy === 'sender' ? 'Sender address or domain' : searchBy === 'subject' ? 'Subject' : 'Message-ID header'}</span>
          <input type="text" value={value} onChange={(e) => setValue(e.target.value)} placeholder={PLACEHOLDER[searchBy]} required minLength={3} maxLength={200} />
        </label>
        <label>
          <span>From (optional)</span>
          <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
        </label>
        <label>
          <span>To (optional)</span>
          <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
        </label>
        <button type="submit" className="btn-primary" disabled={searching || !ready || value.trim().length < 3}>
          <Search size={16} aria-hidden="true" /> {searching ? 'Searching every mailbox…' : 'Search'}
        </button>
      </form>

      {job && (
        <section className="mail-search-results" aria-label="Search results">
          <p className="mail-search-summary">{searchSummary(job)}</p>
          {job.status === 'partial' && (
            <p className="mail-search-warning">
              <AlertTriangle size={14} aria-hidden="true" /> {job.mailboxes_failed} {job.mailboxes_failed === 1 ? 'mailbox' : 'mailboxes'} could not be searched. Run the search again before relying on it.
            </p>
          )}
          {job.truncated && (
            <p className="mail-search-warning">
              <AlertTriangle size={14} aria-hidden="true" /> At least one mailbox held more matches than Helios lists for one search. Narrow the search (a date range, or the Message-ID) to see them all.
            </p>
          )}

          {groups.length > 0 && (
            <>
              <div className="mail-search-actions">
                <button type="button" className="btn-secondary" onClick={() => toggle(matches.map((m) => m.id), selected.size !== matches.length)}>
                  {selected.size === matches.length ? 'Clear selection' : 'Select every copy'}
                </button>
                <button type="button" className="mail-search-danger" disabled={canTrash.length === 0} onClick={() => setConfirm('trash')}>
                  <Trash2 size={16} aria-hidden="true" /> Move {canTrash.length || ''} to Trash
                </button>
                <button type="button" className="btn-secondary" disabled={canRestore.length === 0} onClick={() => setConfirm('restore')}>
                  <Undo2 size={16} aria-hidden="true" /> Move {canRestore.length || ''} back
                </button>
              </div>

              {groups.map((g) => {
                const ids = g.copies.map((c) => c.id);
                const all = ids.every((id) => selected.has(id));
                return (
                  <article key={g.key} className="mail-search-message">
                    <header>
                      <label className="mail-search-check">
                        <input type="checkbox" checked={all} onChange={(e) => toggle(ids, e.target.checked)} aria-label={`Select every copy of ${g.subject || 'this message'}`} />
                      </label>
                      <div>
                        <h3>{g.subject || '(no subject)'}</h3>
                        <p>{g.sender || 'Unknown sender'}{g.date ? ` · ${g.date}` : ''}</p>
                        <p className="mail-search-sub">{g.copies.length} {g.copies.length === 1 ? 'copy' : 'copies'}{g.trashed > 0 ? ` · ${g.trashed} in Trash` : ''}</p>
                      </div>
                    </header>
                    <ul>
                      {g.copies.map((c) => (
                        <li key={c.id}>
                          <label className="mail-search-check">
                            <input type="checkbox" checked={selected.has(c.id)} onChange={(e) => toggle([c.id], e.target.checked)} aria-label={`Select the copy in ${c.mailbox}`} />
                            <span>{c.mailbox}</span>
                          </label>
                          <span className={`mail-search-state is-${c.state}`}>
                            {c.state === 'trashed' ? 'In Trash' : c.state === 'restored' ? 'Moved back' : 'In mailbox'}
                          </span>
                          {c.last_error && <span className="mail-search-error">Last move failed: {c.last_error}</span>}
                        </li>
                      ))}
                    </ul>
                  </article>
                );
              })}
            </>
          )}
        </section>
      )}

      {historyError && (
        <p className="mail-search-warning" role="alert">
          <AlertTriangle size={14} aria-hidden="true" /> {historyError}
        </p>
      )}

      {history.length > 0 && (
        <section className="mail-search-history" aria-label="Recent searches">
          <h2><History size={16} aria-hidden="true" /> Recent searches</h2>
          <ul>
            {history.map((h) => (
              <li key={h.id}>
                <button type="button" onClick={() => openJob(h.id)}>
                  <span>{new Date(h.created_at).toLocaleString()}</span>
                  <span>{h.search_by === 'message_id' ? 'Message ID' : h.search_by === 'sender' ? 'Sender' : 'Subject'}: {h.search_value}</span>
                  <span>{h.match_count} {h.match_count === 1 ? 'copy' : 'copies'}{h.status === 'partial' ? ' (incomplete)' : h.status === 'failed' ? ' (failed)' : ''}</span>
                  <span className="mail-search-sub">{h.created_by_email || ''}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {confirm && (
        <div className="mail-search-overlay" role="dialog" aria-modal="true" aria-label={confirm === 'trash' ? 'Move to Trash' : 'Move back'} onClick={() => !moving && setConfirm(null)}>
          <div className="mail-search-dialog" onClick={(e) => e.stopPropagation()}>
            <h3>{confirm === 'trash' ? `Move ${confirmCount} ${confirmCount === 1 ? 'copy' : 'copies'} to Trash?` : `Move ${confirmCount} ${confirmCount === 1 ? 'copy' : 'copies'} back?`}</h3>
            <p>
              {confirm === 'trash'
                ? 'Each copy leaves the person\'s inbox and stays in their Trash for 30 days, where it can be moved back. Nothing is deleted permanently.'
                : 'Each copy returns to where it was before it was moved to Trash.'}
            </p>
            <label>
              <span>Why (kept in the audit log)</span>
              <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} placeholder={confirm === 'trash' ? 'Phishing reported by finance' : 'Not phishing after all'} autoFocus />
            </label>
            <div className="mail-search-dialog-actions">
              <button type="button" className="btn-secondary" onClick={() => setConfirm(null)} disabled={moving}>Cancel</button>
              <button type="button" className={confirm === 'trash' ? 'mail-search-danger' : 'btn-primary'} onClick={move} disabled={moving || reason.trim().length < 3}>
                {moving ? 'Moving…' : confirm === 'trash' ? 'Move to Trash' : 'Move back'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default EmailSecurity;
