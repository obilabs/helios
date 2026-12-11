/**
 * My Account > Two-factor authentication: an authenticator app, and passkeys.
 *
 * Moved here from Personal settings, which is experimental and off in
 * releases, so a released Helios had no way to turn on two-factor sign-in.
 * Aegis's My Account has the same part under the same name.
 */
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Eye, EyeOff, Fingerprint, Loader2, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { authFetch } from '../config/api';
import {
  enable2FA,
  verify2FASetup,
  disable2FA,
  registerPasskey,
  listPasskeys,
  deletePasskey,
  isPasskeySupported,
} from '../lib/auth-client';
import { errorText } from '../lib/errorText';
import { totpSecretFromUri, groupSetupKey } from '../lib/totpSetupKey';
import { Modal } from './ui/Modal';
import { Badge } from './ui/Badge';
import './TwoFactorSettings.css';

interface Passkey {
  id: string;
  name: string | null;
  createdAt: Date;
  deviceType?: string;
}

type AppStep = 'password' | 'scan' | 'codes' | 'turn-off';

export function TwoFactorSettings() {
  const [enabled, setEnabled] = useState(false);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [step, setStep] = useState<AppStep | null>(null);
  // The dialog keeps its last title while it closes, instead of flicking back.
  const lastStep = useRef<AppStep>('password');
  if (step) lastStep.current = step;
  const titleStep = step ?? lastStep.current;
  const [password, setPassword] = useState('');
  const [totpUri, setTotpUri] = useState<string | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showCodes, setShowCodes] = useState(false);
  const [copied, setCopied] = useState(false);
  // "Can't scan?": the same key as text, for an authenticator app on this device.
  const [showKey, setShowKey] = useState(false);
  const [keyCopied, setKeyCopied] = useState(false);
  const setupKey = totpSecretFromUri(totpUri);

  const passkeySupported = isPasskeySupported();
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [passkeysLoading, setPasskeysLoading] = useState(passkeySupported);
  const [passkeyOpen, setPasskeyOpen] = useState(false);
  const [passkeyName, setPasskeyName] = useState('');
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [registering, setRegistering] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const res = await authFetch('/api/v1/auth/two-factor/status');
        const body = await res.json().catch(() => null);
        if (!res.ok || !body?.success) throw new Error();
        setEnabled(body.enabled === true);
      } catch {
        setStatusError('Could not check whether two-factor sign-in is on. Reload the page to try again.');
      } finally {
        setStatusLoading(false);
      }
    })();
  }, []);

  useEffect(() => {
    if (!passkeySupported) return;
    (async () => {
      const result = await listPasskeys();
      if (result.success && result.passkeys) setPasskeys(result.passkeys);
      setPasskeysLoading(false);
    })();
  }, [passkeySupported]);

  const closeApp = () => {
    setStep(null);
    setPassword('');
    setTotpUri(null);
    setBackupCodes([]);
    setCode('');
    setError(null);
    setShowCodes(false);
    setShowKey(false);
    setKeyCopied(false);
  };

  // better-auth asks for the password again before it creates the secret.
  const start = async () => {
    setBusy(true);
    setError(null);
    // These helpers never throw: they report failure in the result.
    const result = await enable2FA(password);
    setBusy(false);
    if (result.success && result.totpUri) {
      setTotpUri(result.totpUri);
      setBackupCodes(result.backupCodes || []);
      setPassword('');
      setStep('scan');
    } else {
      setError(errorText(result.error, 'Could not start. Check your password.'));
    }
  };

  const verify = async () => {
    setBusy(true);
    setError(null);
    const result = await verify2FASetup(code);
    setBusy(false);
    if (result.success) {
      setEnabled(true);
      setStep('codes');
    } else {
      setError(errorText(result.error, 'That code did not match. Try the newest one.'));
    }
  };

  const turnOff = async () => {
    setBusy(true);
    setError(null);
    const result = await disable2FA(password);
    setBusy(false);
    if (result.success) {
      setEnabled(false);
      closeApp();
    } else {
      setError(errorText(result.error, 'Could not turn it off. Check your password.'));
    }
  };

  const copyKey = async () => {
    if (!setupKey) return;
    try {
      await navigator.clipboard.writeText(setupKey);
      setKeyCopied(true);
      setTimeout(() => setKeyCopied(false), 2000);
    } catch {
      setError('Your browser did not allow copying. Type the key into your app instead.');
    }
  };

  const copyCodes = async () => {
    try {
      await navigator.clipboard.writeText(backupCodes.join('\n'));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setShowCodes(true);
      setError('Your browser did not allow copying. Write the codes down instead.');
    }
  };

  const addPasskey = async () => {
    setRegistering(true);
    setPasskeyError(null);
    const result = await registerPasskey(passkeyName.trim());
    if (result.success) {
      const list = await listPasskeys();
      if (list.success && list.passkeys) setPasskeys(list.passkeys);
      setPasskeyOpen(false);
      setPasskeyName('');
    } else {
      setPasskeyError(errorText(result.error, 'Could not add the passkey'));
    }
    setRegistering(false);
  };

  const removePasskey = async (id: string) => {
    setRemovingId(id);
    const result = await deletePasskey(id);
    if (result.success) setPasskeys((list) => list.filter((p) => p.id !== id));
    setRemovingId(null);
  };

  return (
    <div className="two-factor">
      <div className="two-factor-row">
        <div className="two-factor-text">
          <h3>
            Authenticator app
            {!statusLoading && !statusError && (
              <Badge variant={enabled ? 'green' : 'gray'}>{enabled ? 'On' : 'Off'}</Badge>
            )}
          </h3>
          <p>
            {enabled
              ? 'Signing in asks for a code from your authenticator app as well as your password.'
              : 'Ask for a code from an authenticator app, such as Google Authenticator or Microsoft Authenticator, as well as your password.'}
          </p>
          {statusError && <p className="two-factor-error">{statusError}</p>}
        </div>
        {statusLoading ? (
          <Loader2 size={16} className="animate-spin" aria-label="Loading" />
        ) : !statusError && (
          enabled ? (
            <button type="button" className="btn-secondary" onClick={() => setStep('turn-off')}>
              Turn off
            </button>
          ) : (
            <button type="button" className="btn-primary" onClick={() => setStep('password')}>
              Turn on
            </button>
          )
        )}
      </div>

      {passkeySupported && (
        <div className="two-factor-passkeys">
          <div className="two-factor-row">
            <div className="two-factor-text">
              <h3>Passkeys</h3>
              <p>Sign in with your fingerprint, face or a security key instead of a password.</p>
            </div>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setPasskeyOpen(true)}
              disabled={passkeysLoading}
            >
              <Plus size={16} /> Add a passkey
            </button>
          </div>
          {passkeysLoading ? null : passkeys.length === 0 ? (
            <p className="two-factor-empty">No passkeys yet.</p>
          ) : (
            <ul className="two-factor-passkey-list">
              {passkeys.map((pk) => (
                <li key={pk.id}>
                  <Fingerprint size={16} />
                  <div className="two-factor-text">
                    <p className="two-factor-passkey-name">{pk.name || 'Unnamed passkey'}</p>
                    <p>
                      Added {pk.createdAt.toLocaleDateString()}
                      {pk.deviceType && ` · ${pk.deviceType === 'multiDevice' ? 'Synced' : 'This device only'}`}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => removePasskey(pk.id)}
                    disabled={removingId === pk.id}
                    aria-label={`Remove ${pk.name || 'passkey'}`}
                  >
                    {removingId === pk.id ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <Modal
        isOpen={step !== null}
        onClose={closeApp}
        closeOnBackdrop={step !== 'codes'}
        title={
          titleStep === 'turn-off'
            ? 'Turn off two-factor authentication'
            : titleStep === 'codes'
            ? 'Save your backup codes'
            : 'Turn on two-factor authentication'
        }
      >
        <div className="two-factor-modal">
          {(step === 'password' || step === 'turn-off') && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (step === 'password') start();
                else turnOff();
              }}
            >
              <p>
                {step === 'password'
                  ? 'Enter your password to continue.'
                  : 'Signing in will ask only for your password. Enter it to confirm.'}
              </p>
              <label htmlFor="tf-password">Password</label>
              <input
                id="tf-password"
                type="password"
                className="form-input"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
              />
              {error && <p className="two-factor-error">{error}</p>}
              <div className="two-factor-modal-footer">
                <button type="button" className="btn-secondary" onClick={closeApp}>
                  Cancel
                </button>
                <button type="submit" className="btn-primary" disabled={busy || !password}>
                  {step === 'password' ? 'Continue' : 'Turn off'}
                </button>
              </div>
            </form>
          )}

          {step === 'scan' && totpUri && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                verify();
              }}
            >
              <p>Scan this code with your authenticator app.</p>
              <div className="two-factor-qr">
                <QRCodeSVG value={totpUri} size={180} />
              </div>
              {setupKey && (
                <div className="two-factor-key">
                  <button
                    type="button"
                    className="two-factor-key-toggle"
                    aria-expanded={showKey}
                    onClick={() => setShowKey(!showKey)}
                  >
                    Can't scan? Enter this key
                  </button>
                  {showKey && (
                    <div className="two-factor-key-value">
                      <code aria-label="Setup key">{groupSetupKey(setupKey)}</code>
                      <button type="button" className="btn-secondary" onClick={copyKey}>
                        {keyCopied ? <Check size={16} /> : <Copy size={16} />} {keyCopied ? 'Copied' : 'Copy'}
                      </button>
                      <p className="two-factor-key-hint">
                        In your authenticator app, choose to enter a key, and pick time-based if it asks.
                      </p>
                    </div>
                  )}
                </div>
              )}
              <label htmlFor="tf-code">Then enter the 6-digit code it shows</label>
              <input
                id="tf-code"
                className="form-input two-factor-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                autoFocus
              />
              {error && <p className="two-factor-error">{error}</p>}
              <div className="two-factor-modal-footer">
                <button type="button" className="btn-secondary" onClick={closeApp}>
                  Cancel
                </button>
                <button type="submit" className="btn-primary" disabled={busy || code.length !== 6}>
                  Turn on
                </button>
              </div>
            </form>
          )}

          {step === 'codes' && (
            <>
              <p className="two-factor-ok">
                <ShieldCheck size={16} /> Two-factor authentication is on.
              </p>
              <p>
                If you lose your phone, each of these codes signs you in once. Keep them somewhere safe. They are not
                shown again.
              </p>
              <div className="two-factor-codes-head">
                <button type="button" className="btn-secondary" onClick={() => setShowCodes(!showCodes)}>
                  {showCodes ? <EyeOff size={16} /> : <Eye size={16} />} {showCodes ? 'Hide' : 'Show'}
                </button>
                <button type="button" className="btn-secondary" onClick={copyCodes}>
                  {copied ? <Check size={16} /> : <Copy size={16} />} {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className={`two-factor-codes ${showCodes ? '' : 'two-factor-codes-hidden'}`}>
                {backupCodes.map((c) => (
                  <code key={c}>{c}</code>
                ))}
              </div>
              {error && <p className="two-factor-error">{error}</p>}
              <div className="two-factor-modal-footer">
                <button type="button" className="btn-primary" onClick={closeApp}>
                  Done
                </button>
              </div>
            </>
          )}
        </div>
      </Modal>

      <Modal isOpen={passkeyOpen} onClose={() => !registering && setPasskeyOpen(false)} title="Add a passkey">
        <form
          className="two-factor-modal"
          onSubmit={(e) => {
            e.preventDefault();
            addPasskey();
          }}
        >
          <p>Your browser or device will ask you to confirm with your fingerprint, face or security key.</p>
          <label htmlFor="pk-name">Name</label>
          <input
            id="pk-name"
            className="form-input"
            value={passkeyName}
            onChange={(e) => setPasskeyName(e.target.value)}
            placeholder="For example: Work laptop"
            disabled={registering}
            autoFocus
          />
          {passkeyError && <p className="two-factor-error">{passkeyError}</p>}
          <div className="two-factor-modal-footer">
            <button type="button" className="btn-secondary" onClick={() => setPasskeyOpen(false)} disabled={registering}>
              Cancel
            </button>
            <button type="submit" className="btn-primary" disabled={registering || !passkeyName.trim()}>
              {registering ? 'Waiting for your device…' : 'Add passkey'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
