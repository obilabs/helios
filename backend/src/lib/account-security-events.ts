/**
 * The two-factor and passkey session endpoints whose outcome is written to the
 * audit log (lib/account-security-audit.ts), keyed by the library's path.
 *
 * Kept free of runtime imports so lib/auth.ts can check a path without
 * loading the database layer.
 */
import type { AuditActions } from '../services/security-audit.service.js';

export interface AccountSecurityEvent {
  /** The audit action written for this endpoint (a key of AuditActions). */
  action: keyof typeof AuditActions;
  /** Plain description stored with the row. */
  label: string;
}

/** The session endpoints recorded here, by their library path. */
export const ACCOUNT_SECURITY_EVENTS: Readonly<Record<string, AccountSecurityEvent>> = Object.freeze({
  '/two-factor/enable': { action: 'AUTH_TWO_FACTOR_ENABLE', label: 'Two-factor set-up started' },
  '/two-factor/disable': { action: 'AUTH_TWO_FACTOR_DISABLE', label: 'Two-factor turned off' },
  '/two-factor/verify-totp': { action: 'AUTH_TWO_FACTOR_VERIFY', label: 'Authenticator code' },
  '/two-factor/verify-backup-code': { action: 'AUTH_TWO_FACTOR_VERIFY', label: 'Backup code' },
  '/passkey/verify-registration': { action: 'AUTH_PASSKEY_ADD', label: 'Passkey added' },
  '/passkey/delete-passkey': { action: 'AUTH_PASSKEY_REMOVE', label: 'Passkey removed' },
  '/passkey/verify-authentication': { action: 'AUTH_PASSKEY_SIGN_IN', label: 'Passkey sign-in' },
});

export function accountSecurityEvent(path: string | undefined): AccountSecurityEvent | null {
  if (!path) return null;
  return Object.prototype.hasOwnProperty.call(ACCOUNT_SECURITY_EVENTS, path) ? ACCOUNT_SECURITY_EVENTS[path]! : null;
}
