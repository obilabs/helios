import { useState } from 'react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { ApiError } from '../config/api';
import { loadNotices, restorePerson, type PersonNotice, type RestoreChoice } from '../lib/people';

interface RestorePersonDialogProps {
  person: { id: string; email: string };
  /** They have, or had, an account outside Helios. */
  hasAccounts: boolean;
  /** The person is not deleted; only their Microsoft 365 account is. */
  microsoftOnly?: boolean;
  /** Called once the person is restored, while the result is still on screen. */
  onRestored?: () => void;
  /** `restored`: whether it closes after a restore. */
  onClose: (restored: boolean) => void;
}

const PROVIDER = { google_workspace: 'Google Workspace', microsoft_365: 'Microsoft 365' } as const;
const OUTCOME = {
  restored: 'Restored', new_account: 'New account, not a restore', linked_existing: 'Another account linked, not a restore', not_deleted: 'Not deleted', not_possible: 'Not possible', failed: 'Not restored',
} as const;

const CHOICE: Record<RestoreChoice, string> = {
  new_account: 'Make a new Google account', link_existing: 'Link the other Google account', without: 'Restore without a Google account',
};

/**
 * Asks before a deleted person is restored, asks again before another
 * Google account takes the place of one that is gone, and shows how it went at each
 * provider.
 */
export function RestorePersonDialog({ person, hasAccounts, microsoftOnly = false, onRestored, onClose }: RestorePersonDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Google keeps the account no longer: what the server offers in its place. */
  const [gone, setGone] = useState<{ message: string; choices: RestoreChoice[] } | null>(null);
  const [notices, setNotices] = useState<PersonNotice[] | null>(null);

  const restore = async (choice?: RestoreChoice) => {
    setBusy(true);
    setError(null);
    try {
      await restorePerson(person.id, choice);
      setNotices(await loadNotices(person.id, 'restore'));
      onRestored?.();
    } catch (e) {
      const choices = e instanceof ApiError ? (e.details as { choices?: RestoreChoice[] } | undefined)?.choices : undefined;
      const message = e instanceof Error && e.message ? e.message : 'Failed to restore user';
      if (choices?.length && !choice) setGone({ message, choices });
      else setError(message);
    } finally {
      setBusy(false);
    }
  };

  const title = notices ? (microsoftOnly ? 'Done' : 'Restored') : gone ? 'Google no longer has this account' : microsoftOnly ? 'Restore Microsoft 365 account' : 'Restore user';
  const question = microsoftOnly
    ? `Restore the deleted Microsoft 365 account of ${person.email}? Microsoft keeps a deleted account for 30 days.`
    : hasAccounts
      ? `Restore ${person.email}? Their deleted Google Workspace and Microsoft 365 accounts are restored too. Google keeps a deleted account for 20 days, Microsoft for 30. An account that was suspended before it was deleted comes back suspended.`
      : `Restore ${person.email} in Helios? They can sign in again with their existing password.`;

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && !busy) onClose(notices !== null); }}>
      <AlertDialogContent className="max-h-[90vh] overflow-y-auto">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{notices ? `${person.email} ${microsoftOnly ? 'has their Microsoft 365 account' : 'is restored'}.` : gone?.message ?? question}</AlertDialogDescription>
        </AlertDialogHeader>
        {notices && notices.length > 0 && (
          <ul className="grid gap-3 text-sm">
            {notices.map((n) => (
              <li key={n.code}>
                {n.provider && n.outcome && <strong className="block">{PROVIDER[n.provider]}: {OUTCOME[n.outcome]}</strong>}
                <span className="break-words">{n.message}</span>
              </li>
            ))}
          </ul>
        )}
        {notices?.length === 0 && hasAccounts && (
          <p role="status" className="text-sm">Helios could not load how it went at Google Workspace and Microsoft 365. Look at the Connections tab of the person.</p>
        )}
        {error && <p role="alert" className="text-sm text-red-600 break-words">{error}</p>}
        <AlertDialogFooter className="flex-wrap gap-2">
          {notices ? (
            <AlertDialogAction>OK</AlertDialogAction>
          ) : (
            <>
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
              {(gone ? gone.choices : [undefined]).map((choice) => (
                <AlertDialogAction key={choice ?? 'restore'} disabled={busy} onClick={(e) => { e.preventDefault(); void restore(choice); }}>
                  {choice ? CHOICE[choice] : 'Restore'}
                </AlertDialogAction>
              ))}
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
