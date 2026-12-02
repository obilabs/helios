/**
 * Change your own password. Opened from the account menu on any page.
 *
 * It used to live inside the admin Settings page, so choosing "Change Password"
 * took everyone there, including people who are not administrators, who then saw
 * the admin settings screens (2026-12-01, trial run).
 */
import { useState } from 'react';
import { Key } from 'lucide-react';
import { authFetch } from '../config/api';
import { useToast } from '../contexts/ToastContext';

interface Props {
  open: boolean;
  onClose: () => void;
}

const EMPTY = { currentPassword: '', newPassword: '', confirmPassword: '' };

function signedInUserId(): string | undefined {
  try {
    return JSON.parse(localStorage.getItem('helios_user') || 'null')?.id;
  } catch {
    return undefined;
  }
}

export function ChangePasswordModal({ open, onClose }: Props) {
  const { showSuccess, showError, showWarning } = useToast();
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);

  if (!open) return null;

  const close = () => {
    setForm(EMPTY);
    onClose();
  };

  const submit = async () => {
    if (form.newPassword !== form.confirmPassword) {
      showWarning('Passwords do not match');
      return;
    }
    if (form.newPassword.length < 8) {
      showWarning('Password must be at least 8 characters');
      return;
    }
    setSaving(true);
    try {
      const response = await authFetch('/api/v1/user/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The route checks the id matches the signed-in user.
        body: JSON.stringify({ userId: signedInUserId(), currentPassword: form.currentPassword, newPassword: form.newPassword }),
      });
      const data = await response.json().catch(() => ({}));
      if (data.success) {
        showSuccess('Password changed successfully');
        close();
      } else {
        showError(data.error || 'Failed to change password');
      }
    } catch (err: any) {
      showError(`Error: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="module-config-modal">
      <div className="modal-overlay" onClick={close}></div>
      <div className="modal-content" role="dialog" aria-label="Change Password">
        <div className="modal-header">
          <h2><Key size={20} style={{ verticalAlign: 'middle', marginRight: '8px' }} />Change Password</h2>
          <button className="modal-close" onClick={close} aria-label="Close">×</button>
        </div>
        <div className="modal-body">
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
          <button className="btn-secondary" onClick={close}>Cancel</button>
          <button className="btn-primary" onClick={submit} disabled={saving}>
            {saving ? 'Changing…' : 'Change Password'}
          </button>
        </div>
      </div>
    </div>
  );
}
