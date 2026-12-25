import { useCallback, useEffect, useRef, useState } from 'react';
import { LogIn, ExternalLink, Copy, Check, Upload, Trash2, AlertTriangle, Loader2 } from 'lucide-react';
import { messageOf } from '../../config/api';
import { googleSignInSettings, removeGoogleSignInClient, saveGoogleSignInClient } from '../../lib/googleWorkspaceApi';
import { consoleLinks, signInSourceText, type GoogleSignInView } from '../../lib/googleSignIn';
import './GoogleSignInSettings.css';

/**
 * Settings > Security > Sign in with Google (D-084). The admin creates an OAuth
 * client in their own Google Cloud project and uploads the JSON file Google
 * offers to download; there are no values to copy between boxes.
 */
export function GoogleSignInSettings() {
  const [view, setView] = useState<GoogleSignInView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'warning'; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  // The name of the file the admin picked, shown next to the button so they
  // can see at a glance it is the right one. Google names the file after the
  // client ID, which the card also shows once it is saved.
  const [fileName, setFileName] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      setView(await googleSignInSettings<GoogleSignInView>());
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err, 'Could not load the Sign in with Google settings.') });
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const upload = async (file: File) => {
    setBusy(true);
    setMessage(null);
    setFileName(file.name);
    try {
      let text: string;
      try {
        text = await file.text();
      } catch {
        setMessage({ kind: 'error', text: 'The file could not be read or saved.' });
        return;
      }
      const saved = await saveGoogleSignInClient<GoogleSignInView & { warning?: string | null }>(text);
      setView(saved);
      setMessage(saved.warning
        ? { kind: 'warning', text: saved.warning }
        : { kind: 'ok', text: `Saved ${file.name}. Sign in with Google is on: the sign-in page now shows the Google button.` });
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err, 'The file could not be saved.') });
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const remove = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const after = await removeGoogleSignInClient<GoogleSignInView>();
      setView(after);
      setMessage({ kind: 'ok', text: after.on ? 'Removed from Settings. The client in the server settings is still in use.' : 'Removed. Sign in with Google is off; passwords still work.' });
    } catch (err) {
      setMessage({ kind: 'error', text: messageOf(err, 'The client could not be removed.') });
    } finally {
      setBusy(false);
    }
  };

  const copyRedirect = async () => {
    if (!view?.redirect_uri) return;
    try {
      await navigator.clipboard.writeText(view.redirect_uri);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked: the address is on screen to copy by hand.
    }
  };

  if (!view) {
    return (
      <div className="gsi-card">
        {message ? <p className="gsi-message is-error">{message.text}</p> : <p className="gsi-muted"><Loader2 size={14} className="gsi-spin" /> Loading…</p>}
      </div>
    );
  }

  const links = consoleLinks(view.project_id);

  return (
    <div className="gsi-card">
      <div className="gsi-head">
        <h3><LogIn size={16} aria-hidden="true" /> Sign in with Google</h3>
        <span className={`gsi-pill${view.on ? ' is-on' : ''}`}>{view.on ? 'On' : 'Off'}</span>
      </div>
      <p className="gsi-muted">
        People with a Google Workspace account sign in to Helios with it: one password, Google's 2-step verification,
        and no Helios access once their Google account is suspended. Only people already in Helios can sign in this way;
        personal Google accounts are refused. People without a Google account keep their Helios password.
      </p>
      {view.on && <p className="gsi-muted">{signInSourceText(view)}</p>}

      {message && (
        <p className={`gsi-message is-${message.kind}`} role="status">
          {message.kind !== 'ok' && <AlertTriangle size={14} aria-hidden="true" />} {message.text}
        </p>
      )}

      <ol className="gsi-steps">
        <li>
          <strong>Set up Google sign-in for your project.</strong> Open{' '}
          <a href={links.overview} target="_blank" rel="noopener noreferrer">Google Auth Platform <ExternalLink size={12} aria-hidden="true" /></a>{' '}
          in the Google Cloud project that holds Helios's service account{view.project_id ? ` (${view.project_id})` : ''}. If it asks you to get
          started, give the app a name and a support address, and choose <strong>Internal</strong> so only people in your organisation can use it.
        </li>
        <li>
          <strong>Create a client.</strong> Open{' '}
          <a href={links.createClient} target="_blank" rel="noopener noreferrer">Create OAuth client <ExternalLink size={12} aria-hidden="true" /></a>,
          choose <strong>Web application</strong>, and under Authorised redirect URIs add:
          {view.redirect_uri ? (
            <span className="gsi-copy">
              <code>{view.redirect_uri}</code>
              <button type="button" className="btn-secondary" onClick={copyRedirect}>
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{copied ? ' Copied' : ' Copy'}
              </button>
            </span>
          ) : (
            <span className="gsi-message is-warning">Helios does not know its own address yet. Set PUBLIC_URL on the server first.</span>
          )}
        </li>
        <li><strong>Download the file.</strong> After you create the client, Google shows the client ID and secret with a <strong>Download JSON</strong> button. Download it.</li>
        <li>
          <strong>Upload it here.</strong>{' '}
          <input
            ref={fileInput}
            type="file"
            accept="application/json,.json"
            className="gsi-file"
            disabled={busy}
            onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); }}
            aria-label="Upload the Google OAuth client file"
          />
          <button type="button" className="btn-primary" disabled={busy} onClick={() => fileInput.current?.click()}>
            {busy ? <Loader2 size={14} className="gsi-spin" aria-hidden="true" /> : <Upload size={14} aria-hidden="true" />} {view.source === 'settings' ? 'Upload a new file' : 'Upload the file'}
          </button>
          {fileName && <span className="gsi-file-name" title={fileName}>{fileName}</span>}
        </li>
      </ol>

      {view.source === 'settings' && (
        <div className="gsi-actions">
          <button type="button" className="btn-secondary" disabled={busy} onClick={remove}>
            <Trash2 size={14} aria-hidden="true" /> Turn off Sign in with Google
          </button>
        </div>
      )}
      <p className="gsi-muted gsi-small">
        To try it, sign out and choose Sign in with Google. The secret in the file works like a password for this client:
        Helios stores it encrypted and never shows it again.
      </p>
    </div>
  );
}
