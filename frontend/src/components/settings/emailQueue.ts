/**
 * Words for Settings > Email, Outgoing queue (EmailQueuePanel). The server
 * (GET /api/v1/settings/email/queue) sends status, counts and the emails not
 * sent; these helpers say them. Never a message body: the server has none to
 * send, because the queue holds what an email is for, not the email.
 */

export type QueueStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';

export interface QueueItemView {
  id: string;
  purpose: string;
  toEmail: string;
  status: QueueStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  lastErrorCode: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface QueueOverview {
  paused: boolean;
  pausedAt: string | null;
  ratePerMinute: number;
  counts: Record<QueueStatus, number>;
  items: QueueItemView[];
}

/** The kind of email, for the queue and the send log alike. */
export const EMAIL_PURPOSE_LABELS: Record<string, string> = {
  test: 'Test',
  password_setup: 'Password setup',
  lifecycle_notification: 'Lifecycle notification',
};

/** The status column: what happened, in plain words. */
export function queueStatusLabel(item: Pick<QueueItemView, 'status' | 'attempts' | 'lastErrorCode'>): string {
  switch (item.status) {
    case 'pending':
      return item.attempts > 0 ? 'Waiting to retry' : 'Waiting';
    case 'sending':
      return 'Sending';
    case 'sent':
      return 'Sent';
    case 'failed':
      return 'Not sent: gave up';
    case 'cancelled':
      if (item.lastErrorCode === 'email-not-configured') return 'Not sent: email not set up';
      if (item.lastErrorCode === 'no-longer-applies') return 'Not sent: no longer applies';
      return 'Cancelled';
  }
}

/** Which buttons a row gets. */
export function queueActions(item: Pick<QueueItemView, 'status'>): { retry: boolean; cancel: boolean } {
  return {
    retry: item.status === 'failed' || item.status === 'cancelled',
    cancel: item.status === 'pending',
  };
}

/** The line under the heading: how many are waiting, and whether sending is held. */
export function queueSummary(o: Pick<QueueOverview, 'paused' | 'counts' | 'ratePerMinute'>): string {
  const waiting = o.counts.pending + o.counts.sending;
  const parts = [
    waiting === 0 ? 'Nothing is waiting.' : `${waiting} waiting.`,
    o.counts.failed > 0 ? `${o.counts.failed} not sent after every retry.` : '',
    o.paused ? 'Sending is paused: nothing goes out until you resume.' : `At most ${o.ratePerMinute} a minute.`,
  ];
  return parts.filter(Boolean).join(' ');
}
