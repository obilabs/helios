import { useState } from 'react';
import { AlertTriangle, CheckCircle, Info, MinusCircle } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  changePersonEmail, PLATFORM_NAMES, type AccountOutcome, type EmailQuestion, type EmailRefusal, type EmailResult,
} from '../lib/emailChange';
import './useEmailChange.css';

const OUTCOMES: Record<AccountOutcome, { label: string; tone: 'good' | 'bad' | 'plain' }> = {
  changed: { label: 'Changed', tone: 'good' },
  already_there: { label: 'Has it already', tone: 'good' },
  stays: { label: 'Left as it is', tone: 'plain' },
  not_changed: { label: 'Not changed', tone: 'bad' },
  unknown: { label: 'Not known', tone: 'bad' },
  not_tried: { label: 'Not tried', tone: 'plain' },
};
const ICONS = { good: CheckCircle, bad: AlertTriangle, plain: MinusCircle };

type Answer = EmailResult | EmailRefusal | null;
interface Asked { question: EmailQuestion; again: boolean; answer: (result: Answer) => void }

/**
 * Changes a person's email address from a screen: asks first what the change
 * does to their Google Workspace and Microsoft 365 accounts, then shows what
 * happened to each. `changeEmail` answers what was done, or null when the administrator
 * cancelled. Render `dialogs`.
 */
export function useEmailChange(personId: string, onRetried?: (result: EmailResult) => void) {
  const [asked, setAsked] = useState<Asked | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<EmailResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** Busy while Helios answers, never while a question waits for the administrator. */
  const send = async (email: string, confirmation?: unknown) => {
    setBusy(true);
    try {
      return await changePersonEmail(personId, email, confirmation);
    } finally {
      setBusy(false);
    }
  };

  const settle = (answer: (result: Answer) => void, value: Answer) => {
    setAsked(null);
    if (value?.kind === 'unfinished' || (value?.kind === 'done' && value.accounts.length > 0)) setResult(value);
    answer(value);
  };

  const changeEmail = async (email: string): Promise<Answer> => {
    const reply = await send(email);
    return new Promise((answer) => {
      if (reply.kind === 'question') setAsked({ question: reply, again: false, answer });
      else settle(answer, reply);
    });
  };

  const confirm = async (now: Asked) => {
    const reply = await send(now.question.new_email, now.question.confirm);
    // An account or address changed since: the question is another one.
    if (reply.kind === 'question') setAsked({ ...now, question: reply, again: true });
    else settle(now.answer, reply);
  };

  const retry = async (email: string) => {
    setError(null);
    setResult(null);
    const reply = await changeEmail(email);
    if (reply?.kind === 'refused') setError(reply.message);
    else if (reply) onRetried?.(reply);
  };

  const willChange = asked?.question.accounts.filter((a) => a.will_change).map((a) => PLATFORM_NAMES[a.source]) ?? [];
  const inHelios = !!result && result.email === result.new_email;
  const dialogs = (
    <>
      <AlertDialog open={!!asked} onOpenChange={(open) => { if (!open && asked && !busy) settle(asked.answer, null); }}>
        <AlertDialogContent className="email-change">
          <AlertDialogHeader>
            <AlertDialogTitle>Change the email address in {willChange.join(' and ')} too?</AlertDialogTitle>
            <AlertDialogDescription>
              {asked?.again ? 'Something changed since you were asked. ' : ''}
              The new address is {asked?.question.new_email}. Nothing is changed until you confirm.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul>
            {asked?.question.accounts.map((a) => (
              <li key={a.source}><strong>{PLATFORM_NAMES[a.source]}</strong><p>{a.message}</p></li>
            ))}
            {asked?.question.helios_sign_in && <li><strong>Helios</strong><p>{asked.question.helios_sign_in.message}</p></li>}
            {asked?.question.warning && <li className="email-change-bad"><strong><AlertTriangle size={16} aria-hidden="true" /> Another person</strong><p>{asked.question.warning}</p></li>}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={(e) => { e.preventDefault(); if (asked) void confirm(asked); }}>
              {busy ? 'Changing...' : 'Change the address'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!result} onOpenChange={(open) => { if (!open) setResult(null); }}>
        <AlertDialogContent className="email-change">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {result?.kind === 'done' ? 'The email address was changed' : inHelios ? 'The email address was changed in part' : 'The email address in Helios was not changed'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {inHelios ? `The address in Helios is ${result?.email} now.` : `The address in Helios is still ${result?.email ?? 'empty'}.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul>
            {result?.accounts.map((a) => {
              const { label, tone } = OUTCOMES[a.outcome];
              const Icon = ICONS[tone];
              return (
                <li key={a.source} className={`email-change-${tone}`}>
                  <strong><Icon size={16} aria-hidden="true" /> {PLATFORM_NAMES[a.source]}: {label}</strong>
                  <p>{a.message}</p>
                </li>
              );
            })}
            {result?.helios_sign_in && (
              <li className="email-change-plain"><strong><Info size={16} aria-hidden="true" /> Signing in to Helios</strong><p>{result.helios_sign_in.message}</p></li>
            )}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel>Close</AlertDialogCancel>
            {result?.kind === 'unfinished' && (
              <AlertDialogAction onClick={(e) => { e.preventDefault(); void retry(result.new_email); }}>Try again</AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!error} onOpenChange={(open) => { if (!open) setError(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>The change was not finished</AlertDialogTitle>
            <AlertDialogDescription>{error}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Close</AlertDialogCancel></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );

  return { changeEmail, retry, busy, dialogs };
}
