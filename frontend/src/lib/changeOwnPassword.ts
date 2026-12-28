/**
 * Change the signed-in person's own password. One home for the call, used by
 * My Account and by the form Helios shows when an administrator set the
 * password (D-084).
 */
import { authFetch } from '../config/api';
import { errorText } from './errorText';

export const MIN_PASSWORD_LENGTH = 8;

function signedInUserId(): string | undefined {
  try {
    return JSON.parse(localStorage.getItem('helios_user') || 'null')?.id;
  } catch {
    return undefined;
  }
}

/** Checks done before anything is sent. Null when the form is fine. */
export function passwordFormProblem(newPassword: string, confirmPassword: string): string | null {
  if (newPassword !== confirmPassword) return 'The new passwords do not match.';
  if (newPassword.length < MIN_PASSWORD_LENGTH) return `The new password needs at least ${MIN_PASSWORD_LENGTH} characters.`;
  return null;
}

export async function changeOwnPassword(
  currentPassword: string,
  newPassword: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const response = await authFetch('/api/v1/user/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // The route checks the id matches the signed-in user.
      body: JSON.stringify({ person_id: signedInUserId(), current_password: currentPassword, new_password: newPassword }),
    });
    const body = await response.json().catch(() => ({}));
    // `{ data: { signed_out: true } }` on success; `{ error: { code, message } }`
    // when refused, the attempt limit's 429 included.
    if (response.ok && body?.data?.signed_out) {
      signInAgain();
      return { ok: true };
    }
    return { ok: false, error: errorText(body?.error, 'Could not change the password') };
  } catch {
    return { ok: false, error: 'Could not reach Helios. Try again.' };
  }
}

/**
 * A password change ends every session of the account, this one included
 * (the person signs in again with the new password everywhere). Clear the
 * saved copies and go back to the sign-in screen.
 */
function signInAgain(): void {
  try {
    localStorage.removeItem('helios_user');
    localStorage.removeItem('helios_organization');
    if (typeof window !== 'undefined') window.location.href = '/?password=changed';
  } catch {
    // Nothing saved, or no window (tests).
  }
}
