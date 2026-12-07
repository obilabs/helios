import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, Pause, Play, RotateCcw, XCircle } from 'lucide-react';
import { authFetch } from '../../config/api';
import {
  EMAIL_PURPOSE_LABELS,
  queueActions,
  queueStatusLabel,
  queueSummary,
  type QueueOverview,
} from './emailQueue';

/**
 * Settings > Email, Outgoing queue: whether sending is paused, the limit per
 * minute, how many emails are waiting, and the ones not sent with Retry and
 * Cancel. Backed by /api/v1/settings/email/queue (admin only).
 *
 * `refreshKey` changes when the parent reloads, so both lists stay in step.
 */
export function EmailQueuePanel({ refreshKey, configured }: { refreshKey: number; configured: boolean }) {
  const [queue, setQueue] = useState<QueueOverview | null>(null);
  const [rate, setRate] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; message: string } | null>(null);

  const load = useCallback(async () => {
    const res = await authFetch('/api/v1/settings/email/queue');
    if (res.ok) {
      const body = await res.json();
      setQueue(body.data);
      setRate(String(body.data?.ratePerMinute ?? ''));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const act = async (key: string, path: string, init: RequestInit, done: (body: any) => string) => {
    try {
      setBusy(key);
      setNotice(null);
      const res = await authFetch(path, init);
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setNotice({ ok: false, message: body?.error?.message || 'That did not work.' });
      } else {
        setNotice({ ok: true, message: done(body?.data) });
      }
    } catch (err) {
      setNotice({ ok: false, message: err instanceof Error ? err.message : 'That did not work.' });
    } finally {
      setBusy(null);
      await load();
    }
  };

  const putControls = (key: string, payload: { paused?: boolean; ratePerMinute?: number }, done: string) =>
    act(
      key,
      '/api/v1/settings/email/queue',
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
      () => done,
    );

  if (!queue) return null;
  const rateNumber = Number(rate);
  const rateChanged = rate.trim() !== '' && rateNumber !== queue.ratePerMinute;

  return (
    <div className="email-settings-attempts">
      <h4>Outgoing queue</h4>
      <p className="email-settings-hint">
        A failed email is tried again, waiting longer each time, before Helios gives up. The queue keeps what each email
        is for, never the email itself: the message and any setup link are made when it is sent. {queueSummary(queue)}
      </p>

      <div className="email-settings-queue-controls">
        <button
          type="button"
          className="email-settings-btn secondary"
          disabled={!configured || busy !== null}
          title={configured ? undefined : 'Set up email first'}
          onClick={() =>
            putControls(
              'pause',
              { paused: !queue.paused },
              queue.paused ? 'Sending resumed.' : 'Sending paused. Nothing goes out until you resume.',
            )
          }
        >
          {busy === 'pause' ? <Loader2 className="spin" size={16} /> : queue.paused ? <Play size={16} /> : <Pause size={16} />}
          <span>{queue.paused ? 'Resume sending' : 'Pause sending'}</span>
        </button>

        <label className="email-settings-queue-rate" htmlFor="email-queue-rate">
          <span>Most emails a minute</span>
          <input
            id="email-queue-rate"
            type="number"
            min={1}
            max={600}
            value={rate}
            disabled={!configured}
            onChange={(e) => setRate(e.target.value)}
          />
        </label>
        {rateChanged && (
          <button
            type="button"
            className="email-settings-btn secondary"
            disabled={busy !== null || !Number.isInteger(rateNumber)}
            onClick={() => putControls('rate', { ratePerMinute: rateNumber }, `At most ${rateNumber} emails a minute.`)}
          >
            {busy === 'rate' && <Loader2 className="spin" size={16} />}
            <span>Save limit</span>
          </button>
        )}

        {queue.counts.pending > 0 && (
          <button
            type="button"
            className="email-settings-btn secondary"
            disabled={busy !== null}
            onClick={() => {
              if (!window.confirm(`Cancel all ${queue.counts.pending} waiting emails? They will not be sent.`)) return;
              act('cancel-all', '/api/v1/settings/email/queue/cancel-waiting', { method: 'POST' }, (d) =>
                `${d?.cancelled ?? 0} waiting emails cancelled.`,
              );
            }}
          >
            {busy === 'cancel-all' ? <Loader2 className="spin" size={16} /> : <XCircle size={16} />}
            <span>Cancel all waiting</span>
          </button>
        )}
      </div>

      {notice && (
        <div className={`email-settings-message ${notice.ok ? 'success' : 'error'}`} role="status">
          {notice.ok ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
          <span>{notice.message}</span>
        </div>
      )}

      {queue.items.length === 0 ? (
        <div className="email-settings-empty">No email is waiting, and none has failed.</div>
      ) : (
        <div className="email-settings-table-wrap">
          <table className="email-settings-table">
            <thead>
              <tr>
                <th>Queued</th>
                <th>Type</th>
                <th>To</th>
                <th>Status</th>
                <th>Tries</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {queue.items.map((item) => {
                const actions = queueActions(item);
                return (
                  <tr key={item.id}>
                    <td className="nowrap">{new Date(item.createdAt).toLocaleString()}</td>
                    <td>{EMAIL_PURPOSE_LABELS[item.purpose] ?? item.purpose}</td>
                    <td>{item.toEmail}</td>
                    <td className="email-settings-result-cell">
                      <span className={`email-settings-result ${item.status === 'failed' || item.status === 'cancelled' ? 'failed' : ''}`}>
                        {queueStatusLabel(item)}
                      </span>
                      {item.status === 'pending' && item.nextAttemptAt && item.attempts > 0 && (
                        <span className="email-settings-error-detail">
                          Next try {new Date(item.nextAttemptAt).toLocaleString()}
                        </span>
                      )}
                      {item.lastError && item.lastErrorCode !== 'email-not-configured' && (
                        <span className="email-settings-error-detail">{item.lastError}</span>
                      )}
                    </td>
                    <td className="nowrap">
                      {item.attempts} of {item.maxAttempts}
                    </td>
                    <td className="nowrap">
                      {actions.retry && (
                        <button
                          type="button"
                          className="email-settings-btn secondary"
                          disabled={busy !== null}
                          onClick={() =>
                            act(`retry-${item.id}`, `/api/v1/settings/email/queue/${item.id}/retry`, { method: 'POST' }, (d) =>
                              d?.state === 'sent'
                                ? `Sent to ${item.toEmail}.`
                                : d?.state === 'queued'
                                  ? `Queued again for ${item.toEmail}; not sent yet.`
                                  : `Still not sent to ${item.toEmail}${d?.message ? `: ${d.message}` : ''}.`,
                            )
                          }
                        >
                          {busy === `retry-${item.id}` ? <Loader2 className="spin" size={16} /> : <RotateCcw size={16} />}
                          <span>Retry</span>
                        </button>
                      )}
                      {actions.cancel && (
                        <button
                          type="button"
                          className="email-settings-btn secondary"
                          disabled={busy !== null}
                          onClick={() =>
                            act(`cancel-${item.id}`, `/api/v1/settings/email/queue/${item.id}/cancel`, { method: 'POST' }, () =>
                              `The email to ${item.toEmail} was cancelled.`,
                            )
                          }
                        >
                          {busy === `cancel-${item.id}` ? <Loader2 className="spin" size={16} /> : <XCircle size={16} />}
                          <span>Cancel</span>
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
