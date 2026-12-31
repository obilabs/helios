import { useEffect, useRef, useState } from 'react';
import { RefreshCw, UserPlus, X, Mail, AlertTriangle, CheckCircle } from 'lucide-react';
import { authFetch, apiPath, messageOf } from '../config/api';
import { loadDelegations, type DelegationChange, type DelegationList } from '../lib/organizationSettings';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import './Delegations.css';
import { errorText } from '../lib/errorText';

/**
 * Org-wide Gmail delegation overview: which mailboxes have delegates (who can
 * read + send as whom) across the workspace, with inline add/remove. Delegation
 * grants mailbox access WITHOUT sharing the password — the safe way to let
 * someone cover an inbox (e.g. read a migrated user's mail).
 */
/** `verification_status` is Gmail's, so a delegate added here has none until the list is read again. */
interface Delegate { email: string; verification_status?: string; }
interface MailboxDelegation { mailbox: string; delegates: Delegate[]; }

/** What an empty list means: only the mailboxes that were read are known to have no delegates. */
function nothingListed(checked: number, notChecked: number): string {
  if (checked > 0) return `No delegates on the ${checked} ${checked === 1 ? 'mailbox' : 'mailboxes'} that could be checked. Add one above.`;
  return notChecked > 0
    ? 'No mailbox could be checked, so it is not known which have delegates.'
    : 'There is no mailbox to check: nobody in Helios is linked to a Google Workspace account.';
}

export default function Delegations() {
  const [rows, setRows] = useState<MailboxDelegation[]>([]);
  /** The list has been read at least once. */
  const [listed, setListed] = useState(false);
  const [checked, setChecked] = useState(0);
  /** The mailboxes the last list had. A row besides these was added here, and Helios may not have checked its mailbox. */
  const [fromList, setFromList] = useState<ReadonlySet<string>>(new Set());
  const [notChecked, setNotChecked] = useState<NonNullable<DelegationList['errors']>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** The last change made here, said even when there is no list to see it in. */
  const [done, setDone] = useState<string | null>(null);
  const [mailbox, setMailbox] = useState('');
  const [delegateEmail, setDelegateEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<{ mailbox: string; delegate: string } | null>(null);

  /** Changes made here so far: a list that was being read meanwhile may not have them. */
  const changes = useRef(0);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      let list: DelegationList;
      let before: number;
      do {
        before = changes.current;
        list = await loadDelegations();
      } while (changes.current !== before);
      setListed(true);
      setRows(list.delegations || []);
      setFromList(new Set((list.delegations || []).map((r) => r.mailbox)));
      setChecked(list.mailboxes_checked || 0);
      setNotChecked(list.errors || []);
    } catch (e: unknown) {
      setError(messageOf(e, 'Failed to load delegations'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  /** Shows a change that was made. Reading every mailbox again takes long, so only Refresh does that. */
  const show = (mb: string, change: (delegates: Delegate[]) => Delegate[]) => {
    changes.current++;
    setRows((now) => {
      const current = now.find((r) => r.mailbox === mb);
      const next = { mailbox: mb, delegates: change(current?.delegates ?? []) };
      return (current ? now.map((r) => (r === current ? next : r)) : [...now, next]).filter((r) => r.delegates.length > 0);
    });
  };

  const add = async () => {
    if (!mailbox.trim() || !delegateEmail.trim()) return;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const res = await authFetch(apiPath('/organization/delegations'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mailbox: mailbox.trim(), delegate_email: delegateEmail.trim() } satisfies DelegationChange),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(errorText(json.error, 'Failed to add delegate'));
      setMailbox('');
      setDelegateEmail('');
      const added = json.data as DelegationChange;
      show(added.mailbox, (delegates) => [...delegates.filter((d) => d.email !== added.delegate_email), { email: added.delegate_email }]);
      setDone(`${added.delegate_email} was added as a delegate on ${added.mailbox}.`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const remove = (mb: string, del: string) => {
    setPendingRemove({ mailbox: mb, delegate: del });
  };

  const confirmRemove = async () => {
    if (!pendingRemove) return;
    const { mailbox: mb, delegate: del } = pendingRemove;
    setPendingRemove(null);
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const res = await authFetch(apiPath('/organization/delegations'), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mailbox: mb, delegate_email: del } satisfies DelegationChange),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(errorText(json.error, 'Failed to remove delegate'));
      show(mb, (delegates) => delegates.filter((d) => d.email !== del));
      setDone(`${del} was removed as a delegate on ${mb}.`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const listedRows = rows.filter((r) => fromList.has(r.mailbox)).length;
  const addedRows = rows.length - listedRows;

  return (
    <div className="delegations-page">
      <div className="page-header">
        <div>
          <h1>Email Delegations</h1>
          <p className="page-subtitle">Gmail mailboxes with delegated access across the workspace — who can read and send as whom. Delegation grants mailbox access without sharing the password.</p>
        </div>
        <button className="btn-secondary" onClick={load} disabled={loading}>
          <RefreshCw size={16} className={loading ? 'spin' : ''} /> Refresh
        </button>
      </div>

      {error && <div className="deleg-error"><AlertTriangle size={16} /> {error}</div>}
      {done && (
        <div className="deleg-done" role="status">
          <CheckCircle size={16} /> {done}{!listed && !loading ? ' The list has not been read: Refresh tries again.' : ''}
        </div>
      )}

      <div className="deleg-add">
        <input className="deleg-input" placeholder="Mailbox (e.g. todd@example.org)" value={mailbox} onChange={(e) => setMailbox(e.target.value)} />
        <input className="deleg-input" placeholder="Delegate email (who gets access)" value={delegateEmail} onChange={(e) => setDelegateEmail(e.target.value)} />
        <button className="btn-primary" onClick={add} disabled={busy || !mailbox.trim() || !delegateEmail.trim()}>
          <UserPlus size={16} /> Add delegate
        </button>
      </div>

      {loading ? (
        <div className="deleg-loading">Checking mailboxes…</div>
      ) : !listed ? null : rows.length === 0 ? (
        <div className="deleg-empty"><Mail size={20} /> {nothingListed(checked, notChecked.length)}</div>
      ) : (
        <div className="deleg-list">
          <div className="deleg-count">{listedRows} mailbox{listedRows === 1 ? '' : 'es'} with delegates, of {checked} checked{addedRows > 0 ? `; ${addedRows} more added here` : ''}</div>
          {rows.map((r) => (
            <div className="deleg-row" key={r.mailbox}>
              <div className="deleg-mailbox">{r.mailbox}</div>
              <div className="deleg-chips">
                {r.delegates.map((d) => (
                  <span className="deleg-chip" key={d.email}>
                    {d.email}
                    {d.verification_status && <span className={`deleg-status ${d.verification_status === 'accepted' ? 'ok' : ''}`}>{d.verification_status}</span>}
                    <button className="deleg-remove" title="Remove delegate" onClick={() => remove(r.mailbox, d.email)} disabled={busy}><X size={12} /></button>
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {!loading && notChecked.length > 0 && (
        <details className="deleg-not-checked">
          <summary>{notChecked.length} mailbox{notChecked.length === 1 ? '' : 'es'} could not be checked</summary>
          <ul>
            {notChecked.map((n) => <li key={n.mailbox}>{n.mailbox}: {n.error}</li>)}
          </ul>
        </details>
      )}

      {/* Remove Delegate Confirmation */}
      <ConfirmDialog
        isOpen={pendingRemove !== null}
        title="Remove Delegate"
        message={pendingRemove ? `Remove ${pendingRemove.delegate} as a delegate on ${pendingRemove.mailbox}?` : ''}
        variant="danger"
        confirmText="Remove"
        onConfirm={() => { void confirmRemove(); }}
        onCancel={() => setPendingRemove(null)}
      />
    </div>
  );
}
