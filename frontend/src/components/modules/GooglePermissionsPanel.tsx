import { useEffect, useState } from 'react';
import { Copy, Check, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { authFetch } from '../../config/api';
import { grantStatusText, isOff, permissionSummary, shortScope, type PermissionStatus } from './googlePermissions';
import './GooglePermissions.css';
import { errorText } from '../../lib/errorText';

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
      else setError(errorText(body.error, 'Could not load the permissions'));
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
      else setError(errorText(body.error, 'The check did not run'));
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

  const missingPermissions = status?.missing.length ?? 0;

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
            {permissionSummary(status)}
            {status.checkedAt !== null && ` Checked ${new Date(status.checkedAt).toLocaleString()}.`}
          </p>
          {missingPermissions > 0 && (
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
          {status.enableApisLink && (
            <div className="gperm-actions">
              <a className="btn btn-secondary" href={status.enableApisLink} target="_blank" rel="noopener noreferrer">
                Turn on {status.apisOff.length === 1 ? status.apisOff[0].name : `${status.apisOff.length} APIs`} in Google Cloud <ExternalLink size={14} aria-hidden="true" />
              </a>
            </div>
          )}
          <ul className="gperm-list">
            {status.features.map((f) => (
              <li key={f.id} className={`gperm-item${isOff(f) ? ' is-off' : ''}`}>
                <div className="gperm-body">
                  <span className="gperm-name">
                    {f.name}
                    <span className={`gperm-badge${f.status === 'granted' ? ' is-on' : isOff(f) ? ' is-off' : ''}`}>
                      {grantStatusText(f)}
                    </span>
                    {f.required && <span className="gperm-badge">Required</span>}
                  </span>
                  <span className="gperm-does">{f.does}</span>
                  {isOff(f) && f.withoutIt && <span className="gperm-note">Without it: {f.withoutIt}</span>}
                  {f.status === 'missing' && (
                    <span className="gperm-scopes">Add in Google: {f.missing.join(', ')}</span>
                  )}
                  {f.status === 'not_chosen' && (
                    <span className="gperm-scopes">Optional. To turn it on, add in Google: {f.missing.map(shortScope).join(', ')}</span>
                  )}
                  {f.api?.enabled === false && (
                    <span className="gperm-scopes">Turn on in Google Cloud: {f.api.name}</span>
                  )}
                  {f.status !== 'missing' && f.status !== 'not_chosen' && f.status !== 'api_off' && (
                    <span className="gperm-scopes">{f.scopes.map((s) => shortScope(s.scope)).join(', ')} · {f.api?.name}</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
          <p className="gperm-summary gperm-note">
            Google can take a few minutes to apply a change to a permission or an API. Check again after changing one.
            Whoever controls the server Helios runs on controls this access, so keep it private.
          </p>
        </>
      )}
    </section>
  );
}
