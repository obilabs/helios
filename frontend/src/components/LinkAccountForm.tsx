import { useState } from 'react';
import { ApiError, messageOf } from '../config/api';
import { isPartiallyApplied, loadNotices, updatePerson } from '../lib/people';
import type { PersonUpdateBody } from '../lib/people';
import { ConfirmDialog } from './ui/ConfirmDialog';
import './LinkAccountForm.css';

const PLATFORMS = {
  google_workspace: {
    name: 'Google Workspace', idField: 'google_workspace_id', confirmField: 'confirm_google_workspace_email',
    idLabel: 'Google user ID', hint: 'The number in the address of the user\'s page in the Google Admin console.',
    isId: /^\d+$/,
  },
  microsoft_365: {
    name: 'Microsoft 365', idField: 'microsoft_365_id', confirmField: 'confirm_microsoft_365_email',
    idLabel: 'Microsoft object ID', hint: 'Shown on the user\'s page in the Microsoft Entra admin center.',
    isId: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  },
} as const;

interface Props {
  personId: string;
  personName: string;
  platform: keyof typeof PLATFORMS;
  /** What is on record for the person now. While that is an account id, the form opens from a button. */
  heldId?: string | null;
  /** The link is saved. `warning`: saved, but the platform refused a later step, or the person is still suspended. */
  onLinked: (warning?: string) => void;
}

/** What the reply asks to be confirmed: the account's address, and the links that are let go with it. */
interface ToConfirm { email: string; confirm_link_changes?: string[]; account_suspended?: boolean; message: string }

/**
 * Links an existing Google Workspace or Microsoft 365 account to a person by
 * its id, also in place of the one they have. Helios looks the account up
 * first; when it is not plainly this person's, or a link is let go, the reply
 * says what changes and the administrator confirms it.
 */
export function LinkAccountForm({ personId, personName, platform, heldId, onLinked }: Props) {
  const { name, idField, confirmField, idLabel, hint, isId } = PLATFORMS[platform];
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toConfirm, setToConfirm] = useState<ToConfirm | null>(null);
  const linked = !!heldId && isId.test(heldId);
  const [open, setOpen] = useState(!linked);

  /** What the server noted about this link, such as a person who is still suspended. */
  const linkNotes = async () => (await loadNotices(personId, 'link')).map((n) => n.message).join(' ');

  const link = async (confirmed?: ToConfirm) => {
    setBusy(true);
    setError(null);
    setToConfirm(null);
    try {
      const body: PersonUpdateBody = { [idField]: accountId.trim(), ...(confirmed ? { [confirmField]: confirmed.email } : {}) };
      if (confirmed?.confirm_link_changes) body.confirm_link_changes = confirmed.confirm_link_changes;
      await updatePerson(personId, body);
      const notes = await linkNotes();
      onLinked(notes ? `Account linked. ${notes}` : undefined);
    } catch (e) {
      const saved = isPartiallyApplied(e);
      const asked = e instanceof ApiError && e.code === 'account_confirmation_required'
        ? (e.details as Partial<ToConfirm> | undefined) : undefined;
      if (saved) onLinked([saved.message, await linkNotes()].filter(Boolean).join(' '));
      else if (asked?.email) setToConfirm({ email: asked.email, confirm_link_changes: asked.confirm_link_changes, account_suspended: asked.account_suspended, message: messageOf(e, '') });
      else setError(messageOf(e, 'The account was not linked'));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div className="link-account">
        <button type="button" className="btn-secondary" onClick={() => setOpen(true)}>Link a different {name} account</button>
      </div>
    );
  }
  const inputId = `link-${platform}`;
  return (
    <div className="link-account">
      {linked && <p className="help-text">Use this when {personName} is linked to the wrong {name} account. You see both accounts before anything changes.</p>}
      {heldId && !linked && <p className="help-text">What is on record here is not a {name} account id, so changes are not sent there. Link the right account.</p>}
      <form onSubmit={(e) => { e.preventDefault(); void link(); }}>
        <label htmlFor={inputId}>{linked ? 'Link a different account' : 'Link an existing account'}: {idLabel}</label>
        <div className="link-account-row">
          <input
            id={inputId}
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            autoComplete="off"
            aria-describedby={`${inputId}-hint`}
          />
          <button type="submit" className="btn-secondary" disabled={busy || !accountId.trim()}>
            {busy ? 'Checking...' : 'Link'}
          </button>
        </div>
        <p id={`${inputId}-hint`} className="help-text">{hint}</p>
        {error && <p role="alert" className="link-account-error">{error}</p>}
      </form>
      <ConfirmDialog
        isOpen={!!toConfirm}
        title={`Link this ${toConfirm?.account_suspended ? 'suspended ' : ''}${name} account?`}
        message={`${toConfirm?.message ?? ''} Changes made to ${personName} in Helios will be made to that account.`}
        confirmText={`Link ${toConfirm?.email ?? ''}`}
        variant="warning"
        onConfirm={() => void link(toConfirm ?? undefined)}
        onCancel={() => setToConfirm(null)}
      />
    </div>
  );
}
