/**
 * The password form Helios shows on its own, over any page, when a person must
 * change their password. Changing it at any other time is in My Account.
 *
 * `required` (D-084): the person's password was set by an admin, so Helios will
 * not do anything else until they choose their own. The form cannot be closed;
 * the only other way out is to sign out.
 */
import { useState } from 'react';
import { Key } from 'lucide-react';
import { useToast } from '../contexts/ToastContext';
import { changeOwnPassword, passwordFormProblem } from '../lib/changeOwnPassword';

interface Props {
  open: boolean;
  onClose: () => void;
  required?: boolean;
  onChanged?: () => void;
  onSignOut?: () => void;
}

const EMPTY = { currentPassword: '', newPassword: '', confirmPassword: '' };

export function ChangePasswordModal({ open, onClose, required = false, onChanged, onSignOut }: Props) {
  const { showSuccess, showError, showWarning } = useToast();
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const close = () => {
    if (required) return;
    setForm(EMPTY);
    onClose();
  };

  const submit = async () => {
    const problem = passwordFormProblem(form.newPassword, form.confirmPassword);
    if (problem) {
      showWarning(problem);
      return;
    }
    setSaving(true);
    const result = await changeOwnPassword(form.currentPassword, form.newPassword);
    setSaving(false);
    if (result.ok) {
      showSuccess('Password changed successfully');
      setForm(EMPTY);
      if (required) onChanged?.();
      else onClose();
    } else {
      showError(result.error);
    }
  };

  return (
    <div className="module-config-modal">
      <div className="modal-overlay" onClick={close}></div>
      <div className="modal-content" role="dialog" aria-label="Change Password">
        <div className="modal-header">
          <h2><Key size={20} style={{ verticalAlign: 'middle', marginRight: '8px' }} />{required ? 'Choose your own password' : 'Change Password'}</h2>
          {!required && <button className="modal-close" onClick={close} aria-label="Close">×</button>}
        </div>
        <div className="modal-body">
          {required && (
            <p className="form-hint" style={{ marginBottom: 16 }}>
              Your administrator set your current password, so they know it. Choose your own before you continue.
              Enter the password you were given as the current password.
            </p>
          )}
          <div className="form-group">
            <label htmlFor="cp-current">Current Password</label>
            <input id="cp-current" type="password" className="form-input" autoComplete="current-password"
              value={form.currentPassword}
              onChange={(e) => setForm({ ...form, currentPassword: e.target.value })}
              placeholder="Enter your current password" />
          </div>
          <div className="form-group">
            <label htmlFor="cp-new">New Password</label>
            <input id="cp-new" type="password" className="form-input" autoComplete="new-password"
              value={form.newPassword}
              onChange={(e) => setForm({ ...form, newPassword: e.target.value })}
              placeholder="Enter your new password" />
            <div className="form-hint">Minimum 8 characters</div>
          </div>
          <div className="form-group">
            <label htmlFor="cp-confirm">Confirm New Password</label>
            <input id="cp-confirm" type="password" className="form-input" autoComplete="new-password"
              value={form.confirmPassword}
              onChange={(e) => setForm({ ...form, confirmPassword: e.target.value })}
              placeholder="Re-enter your new password" />
          </div>
        </div>
        <div className="modal-footer">
          {required
            ? <button className="btn-secondary" onClick={() => onSignOut?.()}>Sign out</button>
            : <button className="btn-secondary" onClick={close}>Cancel</button>}
          <button className="btn-primary" onClick={submit} disabled={saving}>
            {saving ? 'Changing…' : 'Change Password'}
          </button>
        </div>
      </div>
    </div>
  );
}
