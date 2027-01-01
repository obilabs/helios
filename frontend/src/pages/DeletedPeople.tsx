/**
 * Deleted people: the one screen that shows them. Find someone, read what
 * Helios holds and the log, restore them, keep them, or erase them.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { AuditLog } from '@obilabs/core';
import { messageOf } from '../config/api';
import { Modal } from '../components/ui/Modal';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { useToast } from '../contexts/ToastContext';
import { auditResultBadge } from '../lib/auditResult';
import { restorePerson } from '../lib/people';
import {
  erasePerson, holdPerson, listDeletedPeople, nameOf, PROVIDER, readDeletedPerson, readDeletedPersonLog, releasePerson,
  type DeletedPerson, type DeletedPersonDetails, type LinkedAccount,
} from '../lib/deletedPeople';
import './Pages.css';
import './DeletedPeople.css';

const day = (at: string) => new Date(at).toLocaleDateString();
const time = (at: string) => new Date(at).toLocaleString();

/** How a linked account stood when Helios last saw it. */
const standing = (a: LinkedAccount): string =>
  `${PROVIDER[a.source]}: ${a.state === 'deleted' ? 'deleted there' : a.state === 'suspended' ? 'suspended, not deleted' : 'not deleted'}`;

function EraseForm({ person, onDone, onCancel }: { person: DeletedPersonDetails; onDone: (filesLeft: number) => void; onCancel: () => void }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { confirm_with: wanted, accounts_left: left } = person.erase;
  const providers = [...new Set(left.map((a) => PROVIDER[a.source]))].join(' and ');

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onDone((await erasePerson(person.id, typed, left.length > 0)).files_left);
    } catch (err) {
      setError(messageOf(err, 'Helios could not erase this person.'));
      setBusy(false);
    }
  };

  return (
    <form className="deleted-panel" onSubmit={submit}>
      <p>
        This removes what Helios holds about {nameOf(person)}: their profile, recordings, sign-ins, snapshots and requests. It cannot be undone,
        and they can no longer be restored. Their entries stay in the audit log and read &quot;Deleted user&quot;.
      </p>
      {left.length > 0 && (
        <div role="alert">
          <strong>Helios does not know their account to be deleted at {providers}.</strong>
          <ul>{left.map((a) => <li key={`${a.source}${a.email}`}>{a.email ?? 'No address'} ({standing(a)})</li>)}</ul>
          <p>Erasing them here does not delete it there. If it is still there, the next sync adds them to Helios again, as a new person. To prevent that, delete the account at {providers} first.</p>
        </div>
      )}
      <label>
        Type <strong>{wanted}</strong> to confirm
        <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
      </label>
      {error && <p role="alert" className="deleted-problem">{error}</p>}
      <div className="deleted-actions">
        <button type="button" className="btn-secondary" onClick={onCancel} disabled={busy}>Cancel</button>
        <button type="submit" className="btn-secondary deleted-danger" disabled={busy || typed.trim().toLowerCase() !== wanted.trim().toLowerCase()}>
          {busy ? 'Erasing...' : 'Erase permanently'}
        </button>
      </div>
    </form>
  );
}

function PersonLog({ id }: { id: string }) {
  const [entries, setEntries] = useState<AuditLog[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (cursor: string | null) => {
    try {
      const page = await readDeletedPersonLog(id, cursor);
      setEntries((had) => (cursor ? [...(had ?? []), ...page.data] : page.data));
      setNext(page.next_cursor);
      setError(null);
    } catch (e) {
      setError(messageOf(e, 'The log could not be loaded.'));
    }
  }, [id]);
  useEffect(() => { void load(null); }, [load]);

  return (
    <section>
      <h3>Log</h3>
      {error && <p role="alert" className="deleted-problem">{error}</p>}
      {!entries && !error && <p>Loading...</p>}
      {entries?.length === 0 && <p>The audit log has no entries about them.</p>}
      <ul className="deleted-log">
        {entries?.map((e) => (
          <li key={e.id}>
            {e.action} <small>{auditResultBadge(e.outcome).label}, {time(e.created_at)}, by {e.actor_name ?? 'unknown'}{e.target_id !== id && e.target_name ? `, on ${e.target_name}` : ''}</small>
          </li>
        ))}
      </ul>
      {next && <button type="button" className="btn-secondary" onClick={() => void load(next)}>Show older entries</button>}
    </section>
  );
}

function PersonPanel({ id, onChanged, onGone }: { id: string; onChanged: () => void; onGone: () => void }) {
  const [person, setPerson] = useState<DeletedPersonDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<'read' | 'restore' | 'hold' | 'erase'>('read');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const { showSuccess, showError, showWarning } = useToast();

  const load = useCallback(async () => {
    try {
      setPerson(await readDeletedPerson(id));
      setError(null);
    } catch (e) {
      setPerson(null);
      setError(messageOf(e, 'This person could not be loaded.'));
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  /** One change, then the person as they are now. */
  const change = async (what: () => Promise<unknown>, said: string, failed: string) => {
    setBusy(true);
    try {
      await what();
      showSuccess(said);
      setStep('read');
      onChanged();
      await load();
    } catch (e) {
      showError(messageOf(e, failed));
    } finally {
      setBusy(false);
    }
  };

  if (error) return <p role="alert" className="deleted-problem">{error}</p>;
  if (!person) return <p>Loading...</p>;
  if (step === 'erase') {
    return (
      <EraseForm person={person} onCancel={() => setStep('read')} onDone={(filesLeft) => {
        if (filesLeft) showWarning(`${nameOf(person)} was erased. Storage has not removed ${filesLeft} of their files yet; Helios tries again on its own.`);
        else showSuccess(`${nameOf(person)} was erased.`);
        onGone();
      }} />
    );
  }

  const facts: Array<[string, string | null | undefined]> = [
    ['Address', person.email], ['Preferred name', person.preferred_name], ['Job title', person.job_title_name], ['Department', person.department],
    ['Location', person.location], ['Employment', person.employment_type_name], ['Manager', person.manager_name], ['Employee ID', person.employee_id],
    ['Work phone', person.work_phone], ['Mobile phone', person.mobile_phone], ['Start date', person.start_date], ['End date', person.end_date],
    ['Added', day(person.created_at)], ['Deleted', `${time(person.deleted_at)}${person.deleted_by_name ? ` by ${person.deleted_by_name}` : ''}`],
    ['Reason', person.deleted_reason], ['Last snapshot', person.last_snapshot_at && time(person.last_snapshot_at)],
    ['Recordings', person.recordings ? String(person.recordings) : null],
  ];

  return (
    <div className="deleted-panel">
      {person.hold && (
        <p role="note"><strong>On hold:</strong> {person.hold.reason} <small>({person.hold.held_by_name ?? 'unknown'}, {day(person.hold.held_at)}). They cannot be erased.</small></p>
      )}
      {person.notices.map((n) => <p key={`${n.action}${n.code}`} role="status">{n.message}</p>)}
      <dl className="deleted-facts">
        {facts.map(([label, value]) => value && [<dt key={label}>{label}</dt>, <dd key={`${label}=`}>{value}</dd>])}
      </dl>
      <section>
        <h3>Accounts outside Helios</h3>
        {person.linked_accounts.length === 0 ? <p>None linked.</p> : (
          <ul>
            {person.linked_accounts.map((a) => (
              <li key={`${a.source}${a.email}`}>{standing(a)} <small>{a.email}{a.last_seen_at ? `, last seen ${time(a.last_seen_at)}` : ''}</small></li>
            ))}
          </ul>
        )}
      </section>
      {step === 'hold' ? (
        <form onSubmit={(e) => { e.preventDefault(); void change(() => holdPerson(id, reason), `${nameOf(person)} is on hold.`, 'The hold was not saved.'); }}>
          <label>
            Why is this person kept?
            <textarea value={reason} maxLength={500} rows={3} onChange={(e) => setReason(e.target.value)} />
          </label>
          <div className="deleted-actions">
            <button type="button" className="btn-secondary" onClick={() => setStep('read')} disabled={busy}>Cancel</button>
            <button type="submit" className="btn-primary" disabled={busy || !reason.trim()}>Keep this person</button>
          </div>
        </form>
      ) : (
        <div className="deleted-actions">
          <button type="button" className="btn-primary" onClick={() => setStep('restore')} disabled={busy}>Restore</button>
          {person.erase.allowed && (person.hold ? (
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => void change(() => releasePerson(id), 'The hold is off.', 'The hold was not taken off.')}>Take off hold</button>
          ) : (
            <>
              <button type="button" className="btn-secondary" onClick={() => { setReason(''); setStep('hold'); }} disabled={busy}>Keep</button>
              <button type="button" className="btn-secondary deleted-danger" onClick={() => setStep('erase')} disabled={busy}>Erase permanently</button>
            </>
          ))}
          {!person.erase.allowed && <small>An owner can keep or erase them.</small>}
        </div>
      )}
      <PersonLog id={id} />
      <ConfirmDialog
        isOpen={step === 'restore'} title="Restore user" confirmText="Restore" variant="info"
        message={`Restore ${nameOf(person)}? They are shown in Helios again and can sign in.`}
        onCancel={() => setStep('read')}
        onConfirm={async () => {
          try {
            await restorePerson(id);
            showSuccess(`${nameOf(person)} was restored.`);
            onGone();
          } catch (e) {
            showError(messageOf(e, 'Failed to restore user'));
            setStep('read');
          }
        }}
      />
    </div>
  );
}

export default function DeletedPeople() {
  const [search, setSearch] = useState('');
  const [people, setPeople] = useState<DeletedPerson[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<DeletedPerson | null>(null);
  /** The latest request: an answer to an earlier one is dropped. */
  const latest = useRef(0);

  const load = useCallback(async (cursor: string | null) => {
    const mine = ++latest.current;
    try {
      const page = await listDeletedPeople(search.trim(), cursor);
      if (mine !== latest.current) return;
      setPeople((had) => (cursor ? [...(had ?? []), ...page.data] : page.data));
      setNext(page.next_cursor);
      setError(null);
    } catch (e) {
      if (mine !== latest.current) return;
      if (!cursor) setPeople(null);
      setError(messageOf(e, 'The deleted people could not be loaded.'));
    }
  }, [search]);
  useEffect(() => {
    const wait = setTimeout(() => void load(null), search ? 250 : 0);
    return () => clearTimeout(wait);
  }, [load, search]);

  return (
    <div className="page-container deleted-people">
      <div className="page-header">
        <div>
          <h1>Deleted people</h1>
          <p className="page-subtitle">People deleted in Helios are kept here until they are restored or erased. They show nowhere else but in the logs.</p>
        </div>
      </div>
      <div className="deleted-tools">
        <input type="search" aria-label="Search deleted people" placeholder="Search by name or address" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      {error && <p role="alert" className="deleted-problem">{error}</p>}
      {!people && !error && <p>Loading...</p>}
      {people?.length === 0 && <p>{search.trim() ? 'No deleted person has this name or address.' : 'Nobody is deleted.'}</p>}
      {people && people.length > 0 && (
        <ul className="deleted-list">
          {people.map((p) => (
            <li key={p.id}>
              <button type="button" className="deleted-row" onClick={() => setOpen(p)}>
                <span><strong>{nameOf(p)}</strong><small>{p.email}</small></span>
                <span>{day(p.deleted_at)}<small>{p.deleted_by_name && `by ${p.deleted_by_name}`}</small></span>
                <span>{p.linked_accounts.length ? p.linked_accounts.map(standing).join('; ') : 'No account outside Helios'}</span>
                <span>{p.hold && <span className="deleted-badge">On hold</span>}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {next && <button type="button" className="btn-secondary" onClick={() => void load(next)}>Show more</button>}
      <Modal isOpen={!!open} onClose={() => setOpen(null)} title={open ? nameOf(open) : ''} size="large">
        {open && <PersonPanel id={open.id} onChanged={() => void load(null)} onGone={() => { setOpen(null); void load(null); }} />}
      </Modal>
    </div>
  );
}
