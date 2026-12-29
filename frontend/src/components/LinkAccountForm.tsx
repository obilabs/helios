import { useState } from 'react';
import { ApiError, messageOf } from '../config/api';
import { isPartiallyApplied, updatePerson } from '../lib/people';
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
  /** What is on record for the person now. The form is shown only while that is no account id. */
  heldId?: string | null;
  /** The link is saved. `warning`: saved, but the platform refused a later step. */
  onLinked: (warning?: string) => void;
}

/**
 * Links an existing Google Workspace or Microsoft 365 account to a person by
 * its id. Helios looks the account up first; when it is not plainly this
 * person's, the reply names it and the administrator confirms that account.
 */
export function LinkAccountForm({ personId, personName, platform, heldId, onLinked }: Props) {
  const { name, idField, confirmField, idLabel, hint, isId } = PLATFORMS[platform];
  const [accountId, setAccountId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toConfirm, setToConfirm] = useState<{ email: string; message: string } | null>(null);

  const link = async (confirmedEmail?: string) => {
    setBusy(true);
    setError(null);
    setToConfirm(null);
    try {
      const body: PersonUpdateBody = { [idField]: accountId.trim(), ...(confirmedEmail ? { [confirmField]: confirmedEmail } : {}) };
      await updatePerson(personId, body);
      onLinked();
    } catch (e) {
      const saved = isPartiallyApplied(e);
      const email = e instanceof ApiError && e.code === 'account_confirmation_required'
        ? (e.details as { email?: string } | undefined)?.email : undefined;
      if (saved) onLinked(saved.message);
      else if (email) setToConfirm({ email, message: messageOf(e, '') });
      else setError(messageOf(e, 'The account was not linked'));
    } finally {
      setBusy(false);
    }
  };

  if (heldId && isId.test(heldId)) return null;
  const inputId = `link-${platform}`;
  return (
    <div className="link-account">
      {heldId && <p className="help-text">What is on record here is not a {name} account id, so changes are not sent there. Link the right account.</p>}
      <form onSubmit={(e) => { e.preventDefault(); void link(); }}>
        <label htmlFor={inputId}>Link an existing account: {idLabel}</label>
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
        title={`Link this ${name} account?`}
        message={`${toConfirm?.message ?? ''} Changes made to ${personName} in Helios will be made to that account.`}
        confirmText={`Link ${toConfirm?.email ?? ''}`}
        variant="warning"
        onConfirm={() => void link(toConfirm?.email)}
        onCancel={() => setToConfirm(null)}
      />
    </div>
  );
}
