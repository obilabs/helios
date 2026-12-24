import { useState, useEffect, useCallback } from 'react';
import { AlertCircle, CheckCircle2, Loader2, Mail, RefreshCw, Send, XCircle } from 'lucide-react';
import type { EmailSettings as CoreEmailSettings } from '@obilabs/core';
import { ApiError, api, authFetch } from '../../config/api';
import { PROVIDERS, DEFAULT_CONFIG, type ProviderId } from './emailProviders';
import { EmailQueuePanel } from './EmailQueuePanel';
import { EMAIL_PURPOSE_LABELS } from './emailQueue';
import './EmailSettings.css';

/**
 * Settings > Email: the provider Helios sends email through (password setup
 * links, lifecycle notifications), a test send, the outgoing queue
 * (EmailQueuePanel), and the recent send log.
 *
 * Backed by /api/v1/settings/email (backend routes/email-settings.routes.ts),
 * which uses the shared @obilabs/email package. GET /settings/email is core's
 * settings.email.get (404 before the first save); the form's provider fields
 * come from GET /settings/email/config. Credentials are never sent back to
 * the browser: the API only says which ones are saved, and a blank credential
 * field keeps the saved value.
 */

interface EmailSettingsView {
  provider: ProviderId;
  configured: boolean;
  configUnreadable: boolean;
  config: Record<string, unknown>;
  secretFields: Record<string, 'set'>;
  fromAddress: string;
  fromName: string | null;
  replyTo: string | null;
  lastTestAt: string | null;
  lastTestStatus: 'success' | 'failed' | null;
  lastTestErrorMessage: string | null;
  lastSendAt: string | null;
  lastSendStatus: 'success' | 'failed' | null;
  lastSendErrorMessage: string | null;
}

interface EmailAttempt {
  id: string;
  provider: string;
  purpose: string | null;
  to_address: string;
  subject: string | null;
  status: 'success' | 'failed';
  error_code: string | null;
  error_message: string | null;
  attempted_at: string;
}


function formatDate(value: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
}

interface EmailConfigView {
  provider: ProviderId;
  configured: boolean;
  config_unreadable: boolean;
  config: Record<string, unknown>;
  secret_fields: Record<string, 'set'>;
}

const statusOf = (outcome: 'success' | 'failure' | null): 'success' | 'failed' | null =>
  outcome === null ? null : outcome === 'success' ? 'success' : 'failed';

/** The page's view: core's email settings (null before the first save) and the form's provider fields. */
export function emailView(settings: CoreEmailSettings | null, form: EmailConfigView): EmailSettingsView {
  return {
    provider: (settings?.provider as ProviderId | undefined) ?? form.provider,
    configured: form.configured,
    configUnreadable: form.config_unreadable,
    config: form.config ?? {},
    secretFields: form.secret_fields ?? {},
    fromAddress: settings?.from_address ?? '',
    fromName: settings?.from_name ?? null,
    replyTo: settings?.reply_to ?? null,
    lastTestAt: settings?.last_test_at ?? null,
    lastTestStatus: statusOf(settings?.last_test_outcome ?? null),
    lastTestErrorMessage: settings?.last_test_error ?? null,
    lastSendAt: settings?.last_send_at ?? null,
    lastSendStatus: statusOf(settings?.last_send_outcome ?? null),
    lastSendErrorMessage: settings?.last_send_error ?? null,
  };
}

/** Reads both routes; a 404 from settings.email.get means email is not set up yet. */
export async function fetchEmailView(): Promise<EmailSettingsView> {
  const [settings, form] = await Promise.all([
    api<CoreEmailSettings>('/api/v1/settings/email').catch((err) => {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }),
    api<EmailConfigView>('/api/v1/settings/email/config'),
  ]);
  return emailView(settings, form);
}

function detailsText(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const details = Array.isArray(err.details) ? (err.details as Array<{ field: string; message: string }>) : [];
    if (details.length > 0) return details.map((d) => `${d.field}: ${d.message}`).join('; ');
    return err.message || fallback;
  }
  return err instanceof Error && err.message ? err.message : fallback;
}

async function readError(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => null);
  const details: Array<{ field: string; message: string }> | undefined = body?.error?.details;
  if (details && details.length > 0) {
    return details.map((d) => `${d.field}: ${d.message}`).join('; ');
  }
  return body?.error?.message || fallback;
}

export function EmailSettings() {
  const [view, setView] = useState<EmailSettingsView | null>(null);
  const [attempts, setAttempts] = useState<EmailAttempt[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const [provider, setProvider] = useState<ProviderId>('gmail-relay');
  const [values, setValues] = useState<Record<string, unknown>>(DEFAULT_CONFIG['gmail-relay']);
  const [fromAddress, setFromAddress] = useState('');
  const [fromName, setFromName] = useState('');
  const [replyTo, setReplyTo] = useState('');

  const applyView = useCallback((data: EmailSettingsView) => {
    setView(data);
    setProvider(data.provider);
    setValues({ ...DEFAULT_CONFIG[data.provider], ...data.config });
    setFromAddress(data.fromAddress ?? '');
    setFromName(data.fromName ?? '');
    setReplyTo(data.replyTo ?? '');
  }, []);

  const loadAttempts = useCallback(async () => {
    const res = await authFetch('/api/v1/settings/email/attempts?limit=25');
    if (res.ok) {
      const body = await res.json();
      setAttempts(body.data ?? []);
    }
  }, []);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      applyView(await fetchEmailView());
      await loadAttempts();
      setRefreshKey((k) => k + 1);
    } catch (err) {
      setError(detailsText(err, 'Failed to load email settings'));
    } finally {
      setLoading(false);
    }
  }, [applyView, loadAttempts]);

  useEffect(() => {
    load();
  }, [load]);

  const selectProvider = (id: ProviderId) => {
    setProvider(id);
    setValues(id === view?.provider ? { ...DEFAULT_CONFIG[id], ...view.config } : DEFAULT_CONFIG[id]);
    setNotice(null);
  };

  const setValue = (key: string, value: unknown) => setValues((prev) => ({ ...prev, [key]: value }));

  const providerDef = PROVIDERS.find((p) => p.id === provider) ?? PROVIDERS[0];
  const visibleFields = providerDef.fields.filter((f) => !f.when || f.when(values));
  const savedSecret = (key: string) => view?.provider === provider && view.secretFields[key] === 'set';

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      setNotice(null);
      const config: Record<string, unknown> = {};
      for (const field of visibleFields) {
        const v = values[field.key];
        if (field.type === 'number') {
          if (v !== '' && v !== undefined && v !== null) config[field.key] = Number(v);
        } else if (field.type === 'checkbox') {
          config[field.key] = Boolean(v);
        } else if (typeof v === 'string' && v.trim() !== '') {
          config[field.key] = field.type === 'password' ? v : v.trim();
        }
      }
      await api('/api/v1/settings/email', {
        method: 'PUT',
        json: {
          provider,
          config,
          from_address: fromAddress.trim(),
          from_name: fromName.trim() || null,
          reply_to: replyTo.trim() || null,
        },
      });
      applyView(await fetchEmailView());
      setNotice({ ok: true, message: 'Email settings saved.' });
    } catch (err) {
      setNotice({ ok: false, message: detailsText(err, 'Failed to save email settings') });
    } finally {
      setSaving(false);
    }
  };

  const sendTest = async () => {
    try {
      setTesting(true);
      setNotice(null);
      const res = await authFetch('/api/v1/settings/email/test', { method: 'POST' });
      if (res.ok) {
        const body = await res.json();
        setNotice({ ok: true, message: `Test email sent to ${body.data?.to}. Check that inbox.` });
      } else {
        setNotice({ ok: false, message: await readError(res, 'The test email was not sent.') });
      }
    } catch (err) {
      setNotice({ ok: false, message: err instanceof Error ? err.message : 'The test email was not sent.' });
    } finally {
      setTesting(false);
      try {
        setView(await fetchEmailView());
      } catch {
        // The notice above already says how the test went.
      }
      await loadAttempts();
    }
  };

  if (loading) {
    return (
      <div className="email-settings-loading">
        <Loader2 className="spin" size={16} />
        <span>Loading email settings...</span>
      </div>
    );
  }

  return (
    <div className="email-settings">
      <div className="email-settings-header">
        <div>
          <h3>
            <Mail size={16} />
            Outgoing email
          </h3>
          <p>
            Helios sends password setup links and lifecycle notifications through this provider. Until it is set up,
            Helios tells you each time an email was not sent.
          </p>
        </div>
        <div className="email-settings-header-actions">
          <span className={`email-settings-pill ${view?.configured ? 'ok' : 'off'}`}>
            {view?.configured ? 'Configured' : 'Not configured'}
          </span>
          <button type="button" className="email-settings-icon-btn" onClick={load} title="Refresh" aria-label="Refresh">
            <RefreshCw size={16} />
          </button>
        </div>
      </div>

      {error && (
        <div className="email-settings-message error" role="alert">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      )}

      {view?.configUnreadable && (
        <div className="email-settings-message error" role="alert">
          <AlertCircle size={16} />
          <span>
            The saved settings cannot be read with the current encryption key. Enter the provider details again and save.
          </span>
        </div>
      )}

      <form onSubmit={save} className="email-settings-form">
        <fieldset className="email-settings-providers">
          <legend>Provider</legend>
          <div className="email-settings-provider-grid">
            {PROVIDERS.map((p) => (
              <label key={p.id} className={`email-settings-provider ${provider === p.id ? 'selected' : ''}`}>
                <input
                  type="radio"
                  name="email-provider"
                  value={p.id}
                  checked={provider === p.id}
                  onChange={() => selectProvider(p.id)}
                />
                <span className="email-settings-provider-name">
                  {p.label}
                  {p.recommended && <span className="email-settings-badge">Recommended</span>}
                </span>
                <span className="email-settings-provider-desc">{p.description}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="email-settings-fields">
          <h4>{providerDef.label} settings</h4>
          {visibleFields.map((field) => {
            const id = `email-${provider}-${field.key}`;
            if (field.type === 'checkbox') {
              return (
                <label key={field.key} className="email-settings-checkbox" htmlFor={id}>
                  <input
                    id={id}
                    type="checkbox"
                    checked={Boolean(values[field.key])}
                    onChange={(e) => setValue(field.key, e.target.checked)}
                  />
                  <span>{field.label}</span>
                </label>
              );
            }
            return (
              <div key={field.key} className="email-settings-field">
                <label htmlFor={id}>{field.label}</label>
                {field.type === 'select' ? (
                  <select id={id} value={String(values[field.key] ?? '')} onChange={(e) => setValue(field.key, e.target.value)}>
                    {field.options?.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id={id}
                    type={field.type}
                    autoComplete={field.type === 'password' ? 'new-password' : 'off'}
                    value={values[field.key] === undefined || values[field.key] === null ? '' : String(values[field.key])}
                    placeholder={
                      field.type === 'password' && savedSecret(field.key) ? 'Saved. Leave blank to keep it.' : field.placeholder
                    }
                    onChange={(e) => setValue(field.key, e.target.value)}
                  />
                )}
                {field.hint && <span className="email-settings-hint">{field.hint}</span>}
              </div>
            );
          })}
        </div>

        <div className="email-settings-fields">
          <h4>Sender</h4>
          <div className="email-settings-field">
            <label htmlFor="email-from-address">From address</label>
            <input
              id="email-from-address"
              type="email"
              required
              value={fromAddress}
              placeholder="helios@yourdomain.com"
              onChange={(e) => setFromAddress(e.target.value)}
            />
          </div>
          <div className="email-settings-field">
            <label htmlFor="email-from-name">From name</label>
            <input id="email-from-name" type="text" value={fromName} placeholder="Helios" onChange={(e) => setFromName(e.target.value)} />
          </div>
          <div className="email-settings-field">
            <label htmlFor="email-reply-to">Reply-to address (optional)</label>
            <input id="email-reply-to" type="email" value={replyTo} onChange={(e) => setReplyTo(e.target.value)} />
          </div>
        </div>

        {notice && (
          <div className={`email-settings-message ${notice.ok ? 'success' : 'error'}`} role="status">
            {notice.ok ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
            <span>{notice.message}</span>
          </div>
        )}

        <div className="email-settings-actions">
          <button type="submit" className="email-settings-btn primary" disabled={saving}>
            {saving && <Loader2 className="spin" size={16} />}
            <span>Save</span>
          </button>
          <button
            type="button"
            className="email-settings-btn secondary"
            onClick={sendTest}
            disabled={testing || !view?.configured}
            title={view?.configured ? 'Sends to your own address using the saved settings' : 'Save settings first'}
          >
            {testing ? <Loader2 className="spin" size={16} /> : <Send size={16} />}
            <span>Send test email</span>
          </button>
          <span className="email-settings-hint">The test goes to your own address and uses the saved settings.</span>
        </div>

        {view && (view.lastTestAt || view.lastSendAt) && (
          <dl className="email-settings-last">
            {view.lastTestAt && (
              <>
                <dt>Last test</dt>
                <dd>
                  {formatDate(view.lastTestAt)}: {view.lastTestStatus === 'success' ? 'sent' : `failed${view.lastTestErrorMessage ? ` (${view.lastTestErrorMessage})` : ''}`}
                </dd>
              </>
            )}
            {view.lastSendAt && (
              <>
                <dt>Last email</dt>
                <dd>
                  {formatDate(view.lastSendAt)}: {view.lastSendStatus === 'success' ? 'sent' : `failed${view.lastSendErrorMessage ? ` (${view.lastSendErrorMessage})` : ''}`}
                </dd>
              </>
            )}
          </dl>
        )}
      </form>

      <EmailQueuePanel refreshKey={refreshKey} configured={Boolean(view?.configured)} />

      <div className="email-settings-attempts">
        <h4>Recent emails</h4>
        {attempts.length === 0 ? (
          <div className="email-settings-empty">No emails yet. Every email Helios tries to send is listed here for 90 days.</div>
        ) : (
          <div className="email-settings-table-wrap">
            <table className="email-settings-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Type</th>
                  <th>To</th>
                  <th>Subject</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {attempts.map((a) => (
                  <tr key={a.id}>
                    <td className="nowrap">{formatDate(a.attempted_at)}</td>
                    <td>{EMAIL_PURPOSE_LABELS[a.purpose ?? ''] ?? a.purpose ?? ''}</td>
                    <td>{a.to_address}</td>
                    <td className="email-settings-subject">{a.subject}</td>
                    <td className="email-settings-result-cell">
                      {a.status === 'success' ? (
                        <span className="email-settings-result ok">
                          <CheckCircle2 size={14} /> Sent
                        </span>
                      ) : (
                        <>
                          <span className="email-settings-result failed">
                            <XCircle size={14} /> {a.error_code === 'email-not-configured' ? 'Email not set up' : 'Not sent'}
                          </span>
                          {a.error_message && a.error_code !== 'email-not-configured' && (
                            <span className="email-settings-error-detail">{a.error_message}</span>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
