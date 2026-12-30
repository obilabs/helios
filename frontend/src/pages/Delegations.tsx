import { useEffect, useState } from 'react';
import { RefreshCw, UserPlus, X, Mail, AlertTriangle } from 'lucide-react';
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
interface Delegate { email: string; verification_status: string; }
interface MailboxDelegation { mailbox: string; delegates: Delegate[]; }

export default function Delegations() {
  const [rows, setRows] = useState<MailboxDelegation[]>([]);
  const [checked, setChecked] = useState(0);
  const [notChecked, setNotChecked] = useState<NonNullable<DelegationList['errors']>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mailbox, setMailbox] = useState('');
  const [delegateEmail, setDelegateEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<{ mailbox: string; delegate: string } | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await loadDelegations();
      setRows(list.delegations || []);
      setChecked(list.mailboxes_checked || 0);
      setNotChecked(list.errors || []);
    } catch (e: unknown) {
      setError(messageOf(e, 'Failed to load delegations'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const add = async () => {
    if (!mailbox.trim() || !delegateEmail.trim()) return;
    setBusy(true);
    setError(null);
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
      await load();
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
    try {
      const res = await authFetch(apiPath('/organization/delegations'), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mailbox: mb, delegate_email: del } satisfies DelegationChange),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(errorText(json.error, 'Failed to remove delegate'));
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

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

      <div className="deleg-add">
        <input className="deleg-input" placeholder="Mailbox (e.g. todd@example.org)" value={mailbox} onChange={(e) => setMailbox(e.target.value)} />
        <input className="deleg-input" placeholder="Delegate email (who gets access)" value={delegateEmail} onChange={(e) => setDelegateEmail(e.target.value)} />
        <button className="btn-primary" onClick={add} disabled={busy || !mailbox.trim() || !delegateEmail.trim()}>
          <UserPlus size={16} /> Add delegate
        </button>
      </div>

      {loading ? (
        <div className="deleg-loading">Checking mailboxes…</div>
      ) : error && checked === 0 ? null : rows.length === 0 ? (
        <div className="deleg-empty"><Mail size={20} /> No mailboxes have delegates{checked ? ` (checked ${checked})` : ''}. Add one above.</div>
      ) : (
        <div className="deleg-list">
          <div className="deleg-count">{rows.length} mailbox{rows.length === 1 ? '' : 'es'} with delegates, of {checked} checked</div>
          {rows.map((r) => (
            <div className="deleg-row" key={r.mailbox}>
              <div className="deleg-mailbox">{r.mailbox}</div>
              <div className="deleg-chips">
                {r.delegates.map((d) => (
                  <span className="deleg-chip" key={d.email}>
                    {d.email}
                    <span className={`deleg-status ${d.verification_status === 'accepted' ? 'ok' : ''}`}>{d.verification_status}</span>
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
