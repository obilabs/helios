/**
 * My Account: the signed-in person's own sign-in settings, reached from the
 * menu under their initials. The same parts, in the same order and under the
 * same names, as My Account in Aegis: Profile, Change password, Two-factor
 * authentication. (Aegis also lists personal API keys; Helios has none.)
 *
 * Organization configuration lives in Settings, never here.
 */
import { useState } from 'react';
import { changeOwnPassword, passwordFormProblem, MIN_PASSWORD_LENGTH } from '../lib/changeOwnPassword';
import { TwoFactorSettings } from '../components/TwoFactorSettings';
import './MyAccount.css';

interface MyAccountProps {
  name: string;
  email: string;
  onOpenProfile: () => void;
}

const EMPTY = { currentPassword: '', newPassword: '', confirmPassword: '' };

export function MyAccount({ name, email, onOpenProfile }: MyAccountProps) {
  const [form, setForm] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const problem = passwordFormProblem(form.newPassword, form.confirmPassword);
    if (problem) {
      setNote({ ok: false, text: problem });
      return;
    }
    setBusy(true);
    setNote(null);
    const result = await changeOwnPassword(form.currentPassword, form.newPassword);
    setBusy(false);
    if (result.ok) {
      setForm(EMPTY);
      setNote({ ok: true, text: 'Password changed.' });
    } else {
      setNote({ ok: false, text: result.error });
    }
  };

  return (
    <div className="my-account-page">
      <h1>My Account</h1>
      <p className="my-account-intro">
        Your own sign-in settings. Organization configuration lives in Settings.
      </p>

      <section className="my-account-section" aria-labelledby="ma-profile">
        <h2 id="ma-profile">Profile</h2>
        <dl className="my-account-profile">
          <dt>Name</dt>
          <dd>{name || '—'}</dd>
          <dt>Email</dt>
          <dd>{email || '—'}</dd>
        </dl>
        <button type="button" className="btn-secondary" onClick={onOpenProfile}>
          Edit your profile
        </button>
      </section>

      <section className="my-account-section" aria-labelledby="ma-password">
        <h2 id="ma-password">Change password</h2>
        <form className="my-account-form" onSubmit={submit}>
          <div>
            <label htmlFor="ma-current">Current password</label>
            <input
              id="ma-current"
              type="password"
              className="form-input"
              autoComplete="current-password"
              required
              value={form.currentPassword}
              onChange={(e) => setForm({ ...form, currentPassword: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor="ma-new">New password</label>
            <input
              id="ma-new"
              type="password"
              className="form-input"
              autoComplete="new-password"
              required
              minLength={MIN_PASSWORD_LENGTH}
              value={form.newPassword}
              onChange={(e) => setForm({ ...form, newPassword: e.target.value })}
            />
            <p className="form-hint">At least {MIN_PASSWORD_LENGTH} characters.</p>
          </div>
          <div>
            <label htmlFor="ma-confirm">Confirm new password</label>
            <input
              id="ma-confirm"
              type="password"
              className="form-input"
              autoComplete="new-password"
              required
              value={form.confirmPassword}
              onChange={(e) => setForm({ ...form, confirmPassword: e.target.value })}
            />
          </div>
          {note && (
            <p className={`my-account-note ${note.ok ? 'ok' : 'bad'}`} role={note.ok ? 'status' : 'alert'}>
              {note.text}
            </p>
          )}
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? 'Updating…' : 'Update password'}
          </button>
        </form>
      </section>

      <section className="my-account-section" aria-labelledby="ma-2fa">
        <h2 id="ma-2fa">Two-factor authentication</h2>
        <TwoFactorSettings />
      </section>
    </div>
  );
}
