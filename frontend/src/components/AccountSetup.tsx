import { useState } from 'react';
import { Check, Palette, AlertTriangle } from 'lucide-react';
import { themeService, coreThemes, type ThemeName } from '../services/theme.service';
import { signInWithEmail } from '../lib/auth-client';
import type { SetupBody, SetupReply } from '../lib/setupReplies';
import './AccountSetup.css';

interface AccountSetupProps {
  onComplete: (autoLogin?: { user: any; organization: any }) => void;
}

export function AccountSetup({ onComplete }: AccountSetupProps) {
  const [step, setStep] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedTheme, setSelectedTheme] = useState<ThemeName>('helios-purple');

  const [formData, setFormData] = useState({
    setupToken: '',
    organizationName: '',
    domain: '',
    adminFirstName: '',
    adminLastName: '',
    adminEmail: '',
    adminPassword: '',
    confirmPassword: ''
  });

  const handleThemeSelect = (themeId: ThemeName) => {
    setSelectedTheme(themeId);
    // Apply theme immediately for preview
    themeService.setInitialTheme(themeId);
  };

  const handleSubmit = async () => {
    if (!formData.setupToken.trim() || !formData.organizationName || !formData.domain || !formData.adminFirstName ||
        !formData.adminLastName || !formData.adminEmail || !formData.adminPassword) {
      setError('Please fill in all fields');
      return;
    }

    if (formData.adminPassword.length < 8) {
      setError('Password must be at least 8 characters');
      return;
    }

    if (formData.adminPassword !== formData.confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    try {
      setLoading(true);
      setError(null);

      console.log('[Setup] Starting organization setup...');

      const response = await fetch('/api/v1/organization/setup', {
        method: 'POST',
        // The reply carries the new administrator's session cookie.
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setup_token: formData.setupToken.trim(),
          organization_name: formData.organizationName,
          organization_domain: formData.domain,
          admin_email: formData.adminEmail,
          admin_password: formData.adminPassword,
          admin_first_name: formData.adminFirstName,
          admin_last_name: formData.adminLastName
        } satisfies SetupBody)
      });

      console.log('[Setup] Response status:', response.status);

      const data: SetupReply = await response.json();
      console.log('[Setup] Response data:', data);

      if (!response.ok) {
        // A missing or wrong setup token is entered on the first step.
        if (response.status === 403) setStep(1);
        throw new Error(data.error?.message || 'Setup failed');
      }

      if (data.error) {
        throw new Error(data.error?.message || 'Setup failed');
      }

      // Validate response structure
      if (!data.data?.organization || !data.data?.admin) {
        console.error('[Setup] Invalid response structure:', data);
        throw new Error('Invalid server response - missing organization or admin data');
      }

      // Store the organization info for UI purposes (non-sensitive metadata)
      localStorage.setItem('helios_organization', JSON.stringify({
        organizationId: data.data.organization.id,
        organizationName: data.data.organization.name,
        domain: data.data.organization.domain
      }));

      // Save the selected theme
      localStorage.setItem('helios_theme', selectedTheme);

      // Setup ends signed in: the reply set the session cookie. If the server
      // could not start the session, sign in the way the sign-in form does.
      let signedIn = data.data.signed_in === true;
      if (!signedIn) {
        try {
          signedIn = (await signInWithEmail(formData.adminEmail, formData.adminPassword)).success;
        } catch {
          signedIn = false;
        }
      }

      console.log('[Setup] Setup complete, calling onComplete...');

      // Signed in: go to the dashboard. Otherwise the sign-in page.
      onComplete(signedIn ? {
        // The app keeps the signed-in person in the session's own shape.
        user: {
          id: data.data.admin.id,
          email: data.data.admin.email,
          firstName: data.data.admin.first_name,
          lastName: data.data.admin.last_name,
          role: data.data.admin.role
        },
        organization: data.data.organization
      } : undefined);
    } catch (err: any) {
      console.error('[Setup] Error:', err);
      setError(err.message || 'Setup failed. Please check the console for details.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="account-setup-container">
      <div className="account-setup-card">
        <div className="account-setup-header">
          <h1>Welcome to Helios Admin Portal</h1>
          <p>Set up your organization and admin account</p>
        </div>

        <div className="setup-progress">
          <div className={`progress-step ${step >= 1 ? 'active' : ''}`}>
            <div className="step-number">1</div>
            <div className="step-label">Organization</div>
          </div>
          <div className={`progress-line ${step >= 2 ? 'active' : ''}`}></div>
          <div className={`progress-step ${step >= 2 ? 'active' : ''}`}>
            <div className="step-number">2</div>
            <div className="step-label">Admin Account</div>
          </div>
          <div className={`progress-line ${step >= 3 ? 'active' : ''}`}></div>
          <div className={`progress-step ${step >= 3 ? 'active' : ''}`}>
            <div className="step-number">3</div>
            <div className="step-label">Theme</div>
          </div>
        </div>

        <div className="account-setup-body">
          {error && (
            <div className="setup-error"><AlertTriangle size={16} /> <span>{error}</span></div>
          )}

          {step === 1 && (
            <div className="setup-step">
              <h2>Organization Information</h2>
              <p className="step-description">
                Tell us about your organization to personalize your admin portal
              </p>

              <div className="form-group">
                <label>Setup Token</label>
                <input
                  type="text"
                  value={formData.setupToken}
                  onChange={e => setFormData({...formData, setupToken: e.target.value})}
                  placeholder="Paste the one-time setup token"
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                />
                <div className="form-hint">
                  Find it in the container logs: <code>docker compose logs backend | grep 'setup token'</code>
                </div>
              </div>

              <div className="form-group">
                <label>Organization Name</label>
                <input
                  type="text"
                  value={formData.organizationName}
                  onChange={e => setFormData({...formData, organizationName: e.target.value})}
                  placeholder="Acme Corporation"
                />
              </div>

              <div className="form-group">
                <label>Primary Domain</label>
                <input
                  type="text"
                  value={formData.domain}
                  onChange={e => setFormData({...formData, domain: e.target.value})}
                  placeholder="acme.com"
                />
                <div className="form-hint">
                  Your organization's main email domain. The Google Workspace domain is set when you connect Google.
                </div>
              </div>

              <div className="info-box">
                <strong>What's Next?</strong>
                <p>
                  After setup, you'll be able to enable Google Workspace integration
                  to sync users, groups, and organizational units from your dashboard settings.
                </p>
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="setup-step">
              <h2>Create Admin Account</h2>
              <p className="step-description">
                Create your administrator account to manage this portal
              </p>

              <div className="form-row">
                <div className="form-group">
                  <label>First Name</label>
                  <input
                    type="text"
                    value={formData.adminFirstName}
                    onChange={e => setFormData({...formData, adminFirstName: e.target.value})}
                    placeholder="John"
                    autoFocus
                  />
                </div>
                <div className="form-group">
                  <label>Last Name</label>
                  <input
                    type="text"
                    value={formData.adminLastName}
                    onChange={e => setFormData({...formData, adminLastName: e.target.value})}
                    placeholder="Doe"
                  />
                </div>
              </div>

              <div className="form-group">
                <label>Email Address</label>
                <input
                  type="email"
                  value={formData.adminEmail}
                  onChange={e => setFormData({...formData, adminEmail: e.target.value})}
                  placeholder="admin@acme.com"
                />
              </div>

              <div className="form-group">
                <label>Password</label>
                <input
                  type="password"
                  value={formData.adminPassword}
                  onChange={e => setFormData({...formData, adminPassword: e.target.value})}
                  placeholder="Minimum 8 characters"
                />
              </div>

              <div className="form-group">
                <label>Confirm Password</label>
                <input
                  type="password"
                  value={formData.confirmPassword}
                  onChange={e => setFormData({...formData, confirmPassword: e.target.value})}
                  placeholder="Re-enter your password"
                />
              </div>

              <div className="info-box">
                <strong>Admin Privileges</strong>
                <p>
                  This account will have full access to manage modules, users, and settings.
                  You can invite additional users with different permission levels later.
                </p>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="setup-step">
              <h2>Choose Your Theme</h2>
              <p className="step-description">
                Select a color theme for your admin portal. You can change this later in Settings.
              </p>

              <div className="theme-grid">
                {coreThemes.map((theme) => (
                  <button
                    key={theme.id}
                    className={`theme-card ${selectedTheme === theme.id ? 'selected' : ''}`}
                    onClick={() => handleThemeSelect(theme.id)}
                    type="button"
                  >
                    <div className={`theme-preview theme-preview-${theme.id}`}>
                      <div className="theme-preview-header"></div>
                      <div className="theme-preview-content">
                        <div className="theme-preview-sidebar"></div>
                        <div className="theme-preview-card"></div>
                      </div>
                    </div>
                    <div className="theme-card-info">
                      <div className="theme-card-name">
                        {theme.name}
                        {selectedTheme === theme.id && (
                          <span className="theme-check">
                            <Check size={14} />
                          </span>
                        )}
                      </div>
                      <div className="theme-card-description">{theme.description}</div>
                    </div>
                  </button>
                ))}
              </div>

              <div className="info-box">
                <strong><Palette size={14} style={{ display: 'inline', marginRight: '6px', verticalAlign: 'middle' }} />Theme Preview</strong>
                <p>
                  The theme is applied live as you select. Choose the one that best fits your organization's style.
                </p>
              </div>
            </div>
          )}
        </div>

        <div className="account-setup-footer">
          {step > 1 && (
            <button
              onClick={() => setStep(step - 1)}
              className="btn-secondary"
              disabled={loading}
            >
              Back
            </button>
          )}

          {step === 1 && (
            <button
              onClick={() => {
                if (!formData.setupToken.trim()) {
                  setError('Please enter the setup token from the backend logs');
                  return;
                }
                if (!formData.organizationName || !formData.domain) {
                  setError('Please fill in organization information');
                  return;
                }
                setError(null);
                setStep(2);
              }}
              className="btn-primary"
            >
              Next
            </button>
          )}

          {step === 2 && (
            <button
              onClick={() => {
                if (!formData.adminFirstName || !formData.adminLastName ||
                    !formData.adminEmail || !formData.adminPassword) {
                  setError('Please fill in all fields');
                  return;
                }
                if (formData.adminPassword.length < 8) {
                  setError('Password must be at least 8 characters');
                  return;
                }
                if (formData.adminPassword !== formData.confirmPassword) {
                  setError('Passwords do not match');
                  return;
                }
                setError(null);
                setStep(3);
              }}
              className="btn-primary"
            >
              Next
            </button>
          )}

          {step === 3 && (
            <button
              onClick={handleSubmit}
              className="btn-primary"
              disabled={loading}
            >
              {loading ? 'Creating Account...' : 'Complete Setup'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}