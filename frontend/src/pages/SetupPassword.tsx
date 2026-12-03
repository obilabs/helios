import { useState, useEffect } from 'react';
import { AlertTriangle, KeyRound } from 'lucide-react';
import './SetupPassword.css';
import { signOut } from '../lib/auth-client';

interface VerificationResult {
  success: boolean;
  data?: {
    email: string;
    firstName: string;
    lastName: string;
  };
  error?: string;
}

/**
 * The API returns `error` as `{ code, message }`, not a string (see
 * backend/src/utils/response.ts errorResponse). Rendering that object directly
 * crashes React with "Objects are not valid as a React child" — which is what
 * this page did for anyone arriving with an expired or invalid token, so the
 * one screen that should explain the problem showed a crash instead.
 */
function errorText(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return fallback;
}

export function SetupPassword() {
  const [loading, setLoading] = useState(true);
  const [token, setToken] = useState<string | null>(null);
  const [userInfo, setUserInfo] = useState<any>(null);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);

  useEffect(() => {
    // Get token from URL
    const urlParams = new URLSearchParams(window.location.search);
    const tokenParam = urlParams.get('token');

    if (!tokenParam) {
      setTokenError('No setup token provided');
      setLoading(false);
      return;
    }

    setToken(tokenParam);
    verifyToken(tokenParam);
  }, []);

  const verifyToken = async (tokenValue: string) => {
    try {
      const response = await fetch(
        `/api/v1/auth/verify-setup-token?token=${tokenValue}`
      );

      const data: VerificationResult = await response.json();

      if (!response.ok || !data.success) {
        setTokenError(errorText(data.error, 'Invalid or expired token'));
        return;
      }

      setUserInfo(data.data);
    } catch (err: any) {
      setTokenError('Failed to verify token. Please contact your administrator.');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    // Validation
    if (password.length < 8) {
      setError('Password must be at least 8 characters long');
      return;
    }

    if (password !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    if (!token) {
      setError('Invalid setup token');
      return;
    }

    setSubmitting(true);

    try {
      const response = await fetch('/api/v1/auth/setup-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          password
        })
      });

      const data = await response.json();

      if (!response.ok || !data.success) {
        setError(errorText(data.error, 'Failed to set password'));
        return;
      }

      // The browser may already be signed in as someone else (an admin testing
      // the link, a shared computer). Sign that session out and clear the saved
      // copies, so the screen never shows the new person while the server still
      // acts as the other one; the person then signs in with the new password.
      try {
        await signOut();
      } catch {
        // No session to sign out.
      }
      localStorage.removeItem('helios_user');
      localStorage.removeItem('helios_organization');
      localStorage.removeItem('helios_token');

      window.location.href = data.data.googlePasswordSet ? '/?setup=complete&google=1' : '/?setup=complete';
    } catch (err: any) {
      setError('An error occurred. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="setup-password-container">
        <div className="setup-password-card">
          <div className="loading">
            <div className="spinner"></div>
            <p>Verifying your setup link...</p>
          </div>
        </div>
      </div>
    );
  }

  if (tokenError) {
    return (
      <div className="setup-password-container">
        <div className="setup-password-card">
          <div className="error-state">
            <div className="error-icon"><AlertTriangle size={48} /></div>
            <h2>Invalid Setup Link</h2>
            <p className="error-message">{tokenError}</p>
            <p className="error-help">
              This link may have expired or already been used.
              Please contact your administrator for a new setup link.
            </p>
            <button
              className="btn-secondary"
              onClick={() => window.location.href = '/'}
            >
              Go to Login
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="setup-password-container">
      <div className="setup-password-card">
        <div className="setup-header">
          <div className="setup-logo"><KeyRound size={48} /></div>
          <h1>Set Up Your Password</h1>
          <p className="setup-subtitle">
            Welcome, {userInfo?.firstName}! Please create a password for your account.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="setup-form">
          <div className="user-info">
            <div className="info-label">Setting up account for:</div>
            <div className="info-value">{userInfo?.email}</div>
          </div>

          <div className="form-group">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              type="password"
              className="form-input"
              placeholder="Minimum 8 characters"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={submitting}
              autoFocus
            />
          </div>

          <div className="form-group">
            <label htmlFor="confirmPassword">Confirm Password</label>
            <input
              id="confirmPassword"
              type="password"
              className="form-input"
              placeholder="Re-enter your password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              disabled={submitting}
            />
          </div>

          {error && (
            <div className="error-message">
              <AlertTriangle size={16} /> <span>{error}</span>
            </div>
          )}

          <div className="password-requirements">
            <div className="requirements-title">Password Requirements:</div>
            <ul>
              <li className={password.length >= 8 ? 'met' : ''}>
                At least 8 characters
              </li>
              <li className={password && confirmPassword && password === confirmPassword ? 'met' : ''}>
                Passwords match
              </li>
            </ul>
          </div>

          <button
            type="submit"
            className="btn-primary btn-large"
            disabled={submitting || password.length < 8 || password !== confirmPassword}
          >
            {submitting ? 'Setting up...' : 'Set Password & Continue'}
          </button>
        </form>

        <div className="setup-footer">
          <p>
            After setting your password, you'll be automatically logged in to your account.
          </p>
        </div>
      </div>
    </div>
  );
}
