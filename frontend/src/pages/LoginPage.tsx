import { useEffect, useState } from 'react';
import { Shield, Fingerprint, Loader2, LogIn } from 'lucide-react';
import { signInWithEmail, getSession, verify2FACode, verify2FABackupCode, signInWithPasskey, isPasskeySupported, signInWithGoogle } from '../lib/auth-client';
import { googleRefusalText, googleStartAddress } from '../lib/googleSignIn';
import './LoginPage.css';
import { errorText } from '../lib/errorText';

interface LoginPageProps {
  onLoginSuccess: (organizationData: any) => void;
  organizationDomain?: string;
  organizationName?: string;
}

export function LoginPage({ onLoginSuccess, organizationDomain: _organizationDomain, organizationName }: LoginPageProps) {
  const [formData, setFormData] = useState({
    email: '',
    password: ''
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // After the setup link: say the password is set, and whether Google has it too (D-084).
  // Sign in with Google (D-084): shown only when the install has it on.
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  // Google returns people only to the address registered with it; from any
  // other address the button goes there first.
  const [googleElsewhere, setGoogleElsewhere] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch('/api/v1/auth/methods', { credentials: 'include' })
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        setGoogleEnabled(d?.data?.google === true);
        setGoogleElsewhere(googleStartAddress(window.location.origin, d?.data?.address ?? null));
      })
      .catch(() => { /* no Google button */ });
    return () => { cancelled = true; };
  }, []);
  // A refused Google sign-in comes back with the reason in `error`.
  const [googleRefusal] = useState<string | null>(() => {
    try {
      const q = new URLSearchParams(window.location.search);
      return q.get('signin') === 'google-refused' ? googleRefusalText(q.get('error')) : null;
    } catch {
      return null;
    }
  });
  const handleGoogleSignIn = async () => {
    if (googleElsewhere) {
      window.location.assign(`${googleElsewhere}/`);
      return;
    }
    setGoogleLoading(true);
    setError(null);
    const r = await signInWithGoogle();
    if (!r.success) {
      setError(errorText(r.error, 'Google sign-in could not start'));
      setGoogleLoading(false);
    }
    // On success the browser goes to Google and comes back signed in.
  };
  const [setupNotice] = useState<string | null>(() => {
    try {
      const q = new URLSearchParams(window.location.search);
      if (q.get('setup') !== 'complete') return null;
      return q.get('google') === '1'
        ? 'Your password is set. It is also your Google password now. Sign in with it.'
        : 'Your password is set. Sign in with it.';
    } catch {
      return null;
    }
  });
  const [twoFactorRequired, setTwoFactorRequired] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  // The code step takes an authenticator code or, instead, one backup code.
  const [useBackupCode, setUseBackupCode] = useState(false);
  const [backupCode, setBackupCode] = useState('');
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const passkeySupported = isPasskeySupported();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      // Sign in with better-auth (sets httpOnly session cookies)
      // No JWT tokens stored in browser - session cookies are more secure
      const authResult = await signInWithEmail(formData.email, formData.password);

      // Check if 2FA is required
      if (authResult.twoFactorRequired) {
        setTwoFactorRequired(true);
        setLoading(false);
        return;
      }

      if (!authResult.success) {
        throw new Error(errorText(authResult.error, 'Sign in failed'));
      }

      // Get the session to access user data
      const session = await getSession();
      if (!session) {
        throw new Error('Failed to get session after login');
      }

      const user = session.user;

      // Store user info for UI display (not for auth - that's handled by httpOnly cookies)
      localStorage.setItem('helios_user', JSON.stringify({
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        permissions: user.permissions ?? [],
        roleNames: user.roleNames ?? [],
        organizationId: user.organizationId,
        isExternalAdmin: user.isExternalAdmin,
        defaultView: user.defaultView,
        isActive: user.isActive,
        department: user.department,
      }));

      // Store organization info for UI display
      if (user.organizationId) {
        // Extract domain from email for display
        const emailDomain = user.email.split('@')[1] || '';
        localStorage.setItem('helios_organization', JSON.stringify({
          organizationId: user.organizationId,
          organizationName: organizationName || 'Organization',
          domain: emailDomain,
        }));
      }

      // Notify parent of successful login
      onLoginSuccess({
        success: true,
        data: {
          user: {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            role: user.role,
            permissions: user.permissions ?? [],
            organizationId: user.organizationId,
          },
          organization: { id: user.organizationId },
        },
      });

    } catch (err: any) {
      console.error('Login error:', err);
      setError(err.message || 'Failed to login. Please check your credentials.');
    } finally {
      setLoading(false);
    }
  };

  const handle2FASubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      const authResult = useBackupCode
        ? await verify2FABackupCode(backupCode)
        : await verify2FACode(totpCode);

      if (!authResult.success) {
        throw new Error(errorText(authResult.error, useBackupCode ? 'That backup code was not accepted' : 'Invalid verification code'));
      }

      // Get the session to access user data
      const session = await getSession();
      if (!session) {
        throw new Error('Failed to get session after 2FA verification');
      }

      const user = session.user;

      // Store user info for UI display
      localStorage.setItem('helios_user', JSON.stringify({
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        permissions: user.permissions ?? [],
        roleNames: user.roleNames ?? [],
        organizationId: user.organizationId,
        isExternalAdmin: user.isExternalAdmin,
        defaultView: user.defaultView,
        isActive: user.isActive,
        department: user.department,
      }));

      // Store organization info for UI display
      if (user.organizationId) {
        const emailDomain = user.email.split('@')[1] || '';
        localStorage.setItem('helios_organization', JSON.stringify({
          organizationId: user.organizationId,
          organizationName: organizationName || 'Organization',
          domain: emailDomain,
        }));
      }

      // Notify parent of successful login
      onLoginSuccess({
        success: true,
        data: {
          user: {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            role: user.role,
            permissions: user.permissions ?? [],
            organizationId: user.organizationId,
          },
          organization: { id: user.organizationId },
        },
      });

    } catch (err: any) {
      console.error('2FA verification error:', err);
      setError(err.message || 'Invalid verification code. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleBackToLogin = () => {
    setTwoFactorRequired(false);
    setTotpCode('');
    setBackupCode('');
    setUseBackupCode(false);
    setError(null);
  };

  const toggleBackupCode = () => {
    setUseBackupCode((v) => !v);
    setTotpCode('');
    setBackupCode('');
    setError(null);
  };

  const handlePasskeySignIn = async () => {
    setPasskeyLoading(true);
    setError(null);

    try {
      const authResult = await signInWithPasskey();

      if (!authResult.success) {
        setError(errorText(authResult.error, 'Passkey authentication failed'));
        setPasskeyLoading(false);
        return;
      }

      // Get the session to access user data
      const session = await getSession();
      if (!session) {
        throw new Error('Failed to get session after passkey login');
      }

      const user = session.user;

      // Store user info for UI display
      localStorage.setItem('helios_user', JSON.stringify({
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        permissions: user.permissions ?? [],
        roleNames: user.roleNames ?? [],
        organizationId: user.organizationId,
        isExternalAdmin: user.isExternalAdmin,
        defaultView: user.defaultView,
        isActive: user.isActive,
        department: user.department,
      }));

      // Store organization info for UI display
      if (user.organizationId) {
        const emailDomain = user.email.split('@')[1] || '';
        localStorage.setItem('helios_organization', JSON.stringify({
          organizationId: user.organizationId,
          organizationName: organizationName || 'Organization',
          domain: emailDomain,
        }));
      }

      // Notify parent of successful login
      onLoginSuccess({
        success: true,
        data: {
          user: {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            role: user.role,
            permissions: user.permissions ?? [],
            organizationId: user.organizationId,
          },
          organization: { id: user.organizationId },
        },
      });

    } catch (err: any) {
      console.error('Passkey login error:', err);
      setError(err.message || 'Passkey authentication failed');
    } finally {
      setPasskeyLoading(false);
    }
  };

  return (
    <div className="login-page">
      <div className="login-form-section">
        <div className="login-header">
          <h1>Helios</h1>
          <h2>{organizationName || 'Your Organization'}</h2>
          <p>Google Workspace administration, self-hosted</p>
        </div>

        {twoFactorRequired ? (
          <form className="login-form" onSubmit={handle2FASubmit}>
            <div className="twofa-header">
              <Shield size={32} className="twofa-icon" />
              <h3>Two-Factor Authentication</h3>
              <p>
                {useBackupCode
                  ? 'Enter one of the backup codes you saved when you turned on two-factor. Each code works once.'
                  : 'Enter the 6-digit code from your authenticator app'}
              </p>
            </div>

            {error && (
              <div className="login-error">
                {error}
              </div>
            )}

            {useBackupCode ? (
              <div className="form-field">
                <label htmlFor="backup-code">Backup code</label>
                <input
                  id="backup-code"
                  type="text"
                  autoComplete="one-time-code"
                  autoCapitalize="off"
                  spellCheck={false}
                  maxLength={64}
                  value={backupCode}
                  onChange={(e) => setBackupCode(e.target.value)}
                  required
                  autoFocus
                  disabled={loading}
                />
              </div>
            ) : (
              <div className="form-field">
                <label htmlFor="totp">Verification Code</label>
                <input
                  id="totp"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6}
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
                  placeholder="000000"
                  required
                  autoFocus
                  disabled={loading}
                  className="totp-input"
                />
              </div>
            )}

            <button
              type="submit"
              className="login-button"
              disabled={loading || (useBackupCode ? backupCode.trim().length === 0 : totpCode.length !== 6)}
            >
              {loading ? 'Verifying...' : 'Verify'}
            </button>

            <div className="twofa-links">
              <button
                type="button"
                className="back-link"
                onClick={toggleBackupCode}
                disabled={loading}
              >
                {useBackupCode ? 'Use your authenticator app' : 'Use a backup code'}
              </button>

              <button
                type="button"
                className="back-link"
                onClick={handleBackToLogin}
                disabled={loading}
              >
                Back to login
              </button>
            </div>
          </form>
        ) : (
          <form className="login-form" onSubmit={handleSubmit}>
            {googleRefusal && !error && (
              <div className="login-error" role="alert">
                {googleRefusal}
              </div>
            )}
            {setupNotice && !error && (
              <div className="login-notice" role="status">{setupNotice}</div>
            )}
            {error && (
              <div className="login-error">
                {error}
              </div>
            )}

            <div className="form-field">
              <label htmlFor="email">Email Address</label>
              <input
                id="email"
                type="email"
                value={formData.email}
                onChange={(e) => setFormData({...formData, email: e.target.value})}
                placeholder="admin@yourcompany.com"
                required
                autoFocus
                disabled={loading}
              />
            </div>

            <div className="form-field">
              <label htmlFor="password">Password</label>
              <input
                id="password"
                type="password"
                value={formData.password}
                onChange={(e) => setFormData({...formData, password: e.target.value})}
                placeholder="Enter your password"
                required
                disabled={loading}
              />
            </div>

            <button
              type="submit"
              className="login-button"
              disabled={loading || passkeyLoading}
            >
              {loading ? 'Signing in...' : 'Sign In'}
            </button>

            {googleEnabled && (
              <>
                <div className="login-divider">
                  <span>or</span>
                </div>
                <button
                  type="button"
                  className="passkey-button"
                  onClick={handleGoogleSignIn}
                  disabled={loading || passkeyLoading || googleLoading}
                >
                  {googleLoading ? (
                    <>
                      <Loader2 size={16} className="animate-spin" />
                      Opening Google...
                    </>
                  ) : (
                    <>
                      <LogIn size={16} />
                      Sign in with Google
                    </>
                  )}
                </button>
                {googleElsewhere && (
                  <p className="login-hint">
                    Google sign-in works at {googleElsewhere.replace(/^https?:\/\//, '')}. This button takes you there.
                  </p>
                )}
              </>
            )}

            {passkeySupported && (
              <>
                <div className="login-divider">
                  <span>or</span>
                </div>

                <button
                  type="button"
                  className="passkey-button"
                  onClick={handlePasskeySignIn}
                  disabled={loading || passkeyLoading}
                >
                  {passkeyLoading ? (
                    <>
                      <Loader2 size={16} className="animate-spin" />
                      Authenticating...
                    </>
                  ) : (
                    <>
                      <Fingerprint size={16} />
                      Sign in with Passkey
                    </>
                  )}
                </button>
              </>
            )}

            <div className="login-footer">
              <div className="security-note">
                Self-hosted. Full audit trail. Complete control.
              </div>
            </div>
          </form>
        )}
      </div>

      <div className="login-info-section">
        <div className="feature-card">
          <h3>Delegate with Confidence</h3>
          <p>
            Grant vendors and team members admin access without sharing
            credentials. Full visibility into every action taken.
          </p>
        </div>
        <div className="feature-card">
          <h3>Complete Audit Trail</h3>
          <p>
            Every API call logged and traceable. Meet compliance requirements
            with detailed activity records and security events.
          </p>
        </div>
        <div className="feature-card">
          <h3>Your Infrastructure</h3>
          <p>
            Service accounts and credentials stay on your servers.
            No per-user fees. No data leaving your control.
          </p>
        </div>
      </div>
    </div>
  );
}
