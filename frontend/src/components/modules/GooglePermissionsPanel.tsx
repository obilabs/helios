import { useEffect, useState } from 'react';
import { Copy, Check, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { authFetch } from '../../config/api';
import { grantStatusText, shortScope, type PermissionStatus } from './googlePermissions';
import './GooglePermissions.css';

const DWD_URL = 'https://admin.google.com/ac/owl/domainwidedelegation';

/**
 * Settings: which Google features Helios has, from Helios's own check of each
 * permission. A feature that is off shows what it does, what is lost, and the
 * exact permissions to add in Google.
 */
export function GooglePermissionsPanel() {
  const [status, setStatus] = useState<PermissionStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = async () => {
    try {
      const res = await authFetch('/api/v1/google-workspace/permissions');
      const body = await res.json();
      if (res.ok && body.success) { setStatus(body.data); setError(null); }
      else setError(body.error || 'Could not load the permissions');
    } catch {
      setError('Could not load the permissions');
    }
  };

  useEffect(() => { void load(); }, []);

  const check = async () => {
    setChecking(true);
    try {
      const res = await authFetch('/api/v1/google-workspace/permissions/check', { method: 'POST' });
      const body = await res.json();
      if (res.ok && body.success) { setStatus(body.data); setError(null); }
      else setError(body.error || 'The check did not run');
    } catch {
      setError('The check did not run');
    } finally {
      setChecking(false);
    }
  };

  const copyMissing = async () => {
    if (!status) return;
    try {
      await navigator.clipboard.writeText(status.missing.join(','));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable: the permissions are listed below to copy by hand */
    }
  };

  const off = status?.features.filter((f) => f.status === 'missing') ?? [];

  return (
    <section className="gperm-panel" aria-label="Google permissions">
      <div className="gperm-panel-head">
        <h4>Google permissions</h4>
        <button type="button" className="btn btn-secondary" onClick={check} disabled={checking}>
          {checking ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
          {checking ? ' Checking' : ' Check now'}
        </button>
      </div>
      {error && <p className="gperm-summary" role="alert">{error}</p>}
      {status && (
        <>
          <p className="gperm-summary" role="status">
            {status.checkedAt === null
              ? 'Not checked yet. Helios checks each permission with Google after connecting and once a day.'
              : off.length === 0
                ? `Every feature Helios has is on. Checked ${new Date(status.checkedAt).toLocaleString()}.`
                : `${off.length} ${off.length === 1 ? 'feature is' : 'features are'} off because Google has not granted ${status.missing.length === 1 ? 'a permission' : 'some permissions'}. Checked ${new Date(status.checkedAt).toLocaleString()}.`}
          </p>
          {off.length > 0 && (
            <div className="gperm-actions">
              <button type="button" className="btn btn-secondary" onClick={copyMissing}>
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                {copied ? ' Copied' : ' Copy the missing permissions'}
              </button>
              <a className="btn btn-secondary" href={DWD_URL} target="_blank" rel="noopener noreferrer">
                Open domain-wide delegation in Google <ExternalLink size={14} aria-hidden="true" />
              </a>
            </div>
          )}
          <ul className="gperm-list">
            {status.features.map((f) => (
              <li key={f.id} className={`gperm-item${f.status === 'missing' ? ' is-off' : ''}`}>
                <div className="gperm-body">
                  <span className="gperm-name">
                    {f.name}
                    <span className={`gperm-badge${f.status === 'granted' ? ' is-on' : f.status === 'missing' ? ' is-off' : ''}`}>
                      {grantStatusText(f)}
                    </span>
                    {f.required && <span className="gperm-badge">Required</span>}
                  </span>
                  <span className="gperm-does">{f.does}</span>
                  {f.status === 'missing' && f.withoutIt && <span className="gperm-note">Without it: {f.withoutIt}</span>}
                  {f.status === 'missing' && (
                    <span className="gperm-scopes">Add in Google: {f.missing.join(', ')}</span>
                  )}
                  {f.status !== 'missing' && (
                    <span className="gperm-scopes">{f.scopes.map((s) => shortScope(s.scope)).join(', ')}</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
          <p className="gperm-summary gperm-note">
            Google can take a few minutes to apply a change to these permissions. Check again after adding one.
            Whoever controls the server Helios runs on controls this access, so keep it private.
          </p>
        </>
      )}
    </section>
  );
}
