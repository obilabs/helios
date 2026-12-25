import { useEffect, useState } from 'react';
import { ExternalLink, RefreshCw, Loader2, BookOpen, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';
import { api, messageOf } from '../../config/api';
import { errorText } from '../../lib/errorText';
import { Modal } from '../ui/Modal';
import {
  postureText, policyCheckText, requestStatusText, rejectionText, accessText, riskSummary, formatDate, who, plural,
  type PostureStatus, type PostureOrgUnit, type AppDecision, type PolicyCheckStatus,
} from './appRegisterText';
import './AppRegisterPanel.css';

interface Summary {
  posture: {
    status: PostureStatus; root_confirmed: boolean; checked_from: string | null; by_org_unit: PostureOrgUnit[];
    source: 'policy' | 'log'; read_at: string | null;
    policy_check: { status: PolicyCheckStatus; last_success_at: string | null; last_attempt_at: string | null; error: string | null };
  };
  requests: Array<{ client_id: string; app_name: string | null; requester: string | null; requested_at: string; age_days: number;
    scopes: string[]; scope_risk: Record<string, string> | null; status: 'waiting' | 'decided' | 'asked_again'; current: AppDecision | null }>;
  blocked_attempts: Array<{ client_id: string | null; app_name: string | null; person_email: string | null; reason: string | null; count: number; last_at: string }>;
  app_decisions: AppDecision[];
  pull: { last_success_at: string | null; last_attempt_at: string | null; last_error: string | null; truncated: boolean };
  links: { google_settings: string; pending_review: string; guide_id: string; domain_wide_delegation: string; cloud_identity_api: string; policy_scope: string };
}

const BASE = '/api/v1/organization/security/app-access';
const STALE_MS = 24 * 60 * 60 * 1000;

/** Renders a guide's plain text with **bold** spans, without injecting HTML. */
function GuideText({ text }: { text: string }) {
  return (
    <div className="app-register-guide">
      {text.split('\n\n').map((para, i) => (
        <p key={i}>
          {para.split('**').map((part, j) => (j % 2 === 1 ? <strong key={j}>{part}</strong> : <span key={j}>{part}</span>))}
        </p>
      ))}
    </div>
  );
}

/**
 * The app register (preview): what Google's own logs say about third-party app
 * access. Helios reads and explains; changes are made in Google.
 */
export function AppRegisterPanel() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pulling, setPulling] = useState(false);
  const [guide, setGuide] = useState<{ title: string; content: string } | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = async () => {
    try {
      setSummary(await api<Summary>(`${BASE}/summary`));
      setLoadError(null);
    } catch (err) {
      setLoadError(messageOf(err, 'Could not load the app register'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const pullNow = async () => {
    setPulling(true);
    setMessage(null);
    try {
      // `success` inside `data` is the pull's own outcome.
      const result = await api<{ success: boolean; error?: string }>(`${BASE}/sync`, { method: 'POST' });
      if (result?.success === false) {
        setMessage(`Reading Google's log failed: ${errorText(result.error, 'unknown error')}. What is shown is from the last successful read.`);
      }
    } catch (err) {
      setMessage(`Reading Google's log failed: ${messageOf(err, 'unknown error')}. What is shown is from the last successful read.`);
    }
    try {
      await load();
    } finally {
      setPulling(false);
    }
  };

  const openGuide = async () => {
    if (!summary) return;
    try {
      const a = await api<{ title: string; content: string }>(`/api/v1/help/article/${encodeURIComponent(summary.links.guide_id)}`);
      if (a?.content) setGuide({ title: a.title, content: a.content });
      else setMessage('The guide could not be opened. The link to Google\'s setting still works.');
    } catch {
      setMessage('The guide could not be opened. The link to Google\'s setting still works.');
    }
  };

  if (loading) {
    return (
      <div className="app-register-card app-register-loading" role="status">
        <Loader2 size={16} className="animate-spin" aria-hidden="true" /> Loading the app register
      </div>
    );
  }
  // No register read yet: say why. A later failed read keeps the register on
  // screen with a notice (below), rather than replace it.
  if (!summary) {
    return <div className="app-register-card" role="alert">{loadError || 'Could not load the app register'}</div>;
  }

  const { posture } = summary;
  const p = postureText(posture.status, posture.by_org_unit, posture.checked_from, summary.pull.last_error, posture.root_confirmed,
    { source: posture.source, readAt: posture.read_at });
  const check = policyCheckText(posture.policy_check.status, posture.policy_check.error, posture.source, posture.read_at);
  const read = !!summary.pull.last_success_at;
  const lastFailed = !!summary.pull.last_error && !!summary.pull.last_attempt_at &&
    (!summary.pull.last_success_at || summary.pull.last_attempt_at > summary.pull.last_success_at);
  const stale = read && Date.now() - new Date(summary.pull.last_success_at as string).getTime() > STALE_MS;
  const notRead = "Not read from Google's log yet.";
  const PostureIcon = p.tone === 'ok' ? ShieldCheck : p.tone === 'warning' ? ShieldAlert : ShieldQuestion;

  return (
    <section className="app-register" aria-label="App register">
      <div className={`app-register-card app-register-posture tone-${p.tone}`}>
        <PostureIcon size={16} aria-hidden="true" />
        <div className="app-register-posture-text">
          <strong>{p.title}</strong>
          <span>{p.detail}</span>
          {p.tone !== 'ok' && (
            <span className="app-register-why">
              With Google's default, any app can ask your people for their Google data. Only allowing apps you approve means every app is
              requested, decided and recorded.
            </span>
          )}
        </div>
        <div className="app-register-actions">
          <a className="btn-secondary" href={summary.links.google_settings} target="_blank" rel="noopener noreferrer">
            Open Google's setting <ExternalLink size={14} aria-hidden="true" />
          </a>
          <button type="button" className="btn-secondary" onClick={openGuide}>
            <BookOpen size={14} aria-hidden="true" /> Read the guide
          </button>
        </div>
        {check && (
          <div className="app-register-policy-check" role="note">
            <strong>{check.title}</strong>
            <span>{check.detail}</span>
            {check.kind === 'scope' && (
              <>
                <code className="app-register-scope">{summary.links.policy_scope}</code>
                <a href={summary.links.domain_wide_delegation} target="_blank" rel="noopener noreferrer">
                  Open domain-wide delegation in Google <ExternalLink size={12} aria-hidden="true" />
                </a>
              </>
            )}
            {check.kind === 'api' && (
              <a href={summary.links.cloud_identity_api} target="_blank" rel="noopener noreferrer">
                Open the Cloud Identity API in Google Cloud <ExternalLink size={12} aria-hidden="true" />
              </a>
            )}
          </div>
        )}
      </div>

      <div className="app-register-card">
        <div className="app-register-head">
          <h2>Access requests</h2>
          <a href={summary.links.pending_review} target="_blank" rel="noopener noreferrer">Review in Google <ExternalLink size={12} aria-hidden="true" /></a>
        </div>
        {!read ? <p className="app-register-empty">{notRead}</p> : summary.requests.length === 0 ? (
          <p className="app-register-empty">No requests in Google's log. People can ask for an app only when the workspace does not allow every app.</p>
        ) : (
          <div className="responsive-table">
            <table className="app-register-table">
              <thead><tr><th>App</th><th>Requested by</th><th>When</th><th>Google's risk</th><th>Status</th></tr></thead>
              <tbody>
                {summary.requests.map((r) => (
                  <tr key={`${r.client_id}-${r.requester}`}>
                    <td>{r.app_name || r.client_id}</td>
                    <td>{who(r.requester)}</td>
                    <td>{formatDate(r.requested_at)}{r.status === 'waiting' && r.age_days > 0 ? ` (${plural(r.age_days, 'day', 'days')} ago)` : ''}</td>
                    <td>{riskSummary(r.scope_risk) || `${r.scopes.length} permissions`}</td>
                    <td className={`status-${r.status}`}>{requestStatusText(r.status, r.current)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="app-register-card">
        <div className="app-register-head"><h2>Refused sign-ins</h2></div>
        {!read ? <p className="app-register-empty">{notRead}</p> : summary.blocked_attempts.length === 0 ? (
          <p className="app-register-empty">Google refused no sign-ins in its log.</p>
        ) : (
          <div className="responsive-table">
            <table className="app-register-table">
              <thead><tr><th>App</th><th>Person</th><th>Reason</th><th>Times</th><th>Last</th></tr></thead>
              <tbody>
                {summary.blocked_attempts.map((b) => (
                  <tr key={`${b.client_id}-${b.person_email}-${b.reason}`}>
                    <td>{b.app_name || b.client_id}</td>
                    <td>{who(b.person_email)}</td>
                    <td>{rejectionText(b.reason)}</td>
                    <td>{b.count}</td>
                    <td>{formatDate(b.last_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="app-register-card">
        <div className="app-register-head"><h2>Decisions in Google</h2></div>
        {!read ? <p className="app-register-empty">{notRead}</p> : summary.app_decisions.length === 0 ? (
          <p className="app-register-empty">No app has an access setting in Google's log.</p>
        ) : (
          <div className="responsive-table">
            <table className="app-register-table">
              <thead><tr><th>App</th><th>Access</th><th>Org unit</th><th>By</th><th>When</th></tr></thead>
              <tbody>
                {summary.app_decisions.map((d) => (
                  <tr key={`${d.client_id}-${d.org_unit}`}>
                    <td>{d.app_name || d.client_id}</td>
                    <td className={`access-${d.access}`}>{accessText(d)}</td>
                    <td>{d.org_unit || ''}</td>
                    <td>{who(d.by)}</td>
                    <td>{formatDate(d.at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {loadError && (
        <div className="app-register-card app-register-notice" role="alert">
          {loadError}. What is shown is from the last successful load.
        </div>
      )}

      {(message || lastFailed || stale) && (
        <div className="app-register-card app-register-notice" role="status">
          {message || (lastFailed
            ? `The last read of Google's log failed${summary.pull.last_attempt_at ? ` (${formatDate(summary.pull.last_attempt_at)})` : ''}: ${summary.pull.last_error}. What is shown is from the last successful read.`
            : "Google's log has not been read for over a day; what is shown may be out of date.")}
        </div>
      )}

      <div className="app-register-foot">
        <span>
          {read ? `Read from Google's log ${formatDate(summary.pull.last_success_at)}` : notRead}
          {summary.pull.truncated ? ' The last read stopped early; older events may be missing.' : ''}
        </span>
        <button type="button" className="btn-secondary" onClick={pullNow} disabled={pulling} aria-busy={pulling}>
          {pulling ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />} Read now
        </button>
      </div>

      <Modal isOpen={!!guide} onClose={() => setGuide(null)} title={guide?.title} size="large">
        {guide && <GuideText text={guide.content} />}
      </Modal>
    </section>
  );
}
