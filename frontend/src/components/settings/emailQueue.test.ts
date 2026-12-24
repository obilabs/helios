import { describe, it, expect } from 'vitest';
import { queueActions, queueStatusLabel, queueSummary } from './emailQueue';

const counts = { pending: 0, sending: 0, sent: 12, failed: 0, cancelled: 0 };

describe('Settings > Email, outgoing queue words', () => {
  it('never calls a waiting or failed email sent', () => {
    for (const status of ['pending', 'sending', 'failed', 'cancelled'] as const) {
      expect(queueStatusLabel({ status, attempts: 2, last_error_code: null })).not.toMatch(/^Sent$/);
    }
    expect(queueStatusLabel({ status: 'pending', attempts: 0, last_error_code: null })).toBe('Waiting');
    expect(queueStatusLabel({ status: 'pending', attempts: 3, last_error_code: null })).toBe('Waiting to retry');
    expect(queueStatusLabel({ status: 'failed', attempts: 10, last_error_code: 'smtp' })).toBe('Not sent: gave up');
    expect(queueStatusLabel({ status: 'cancelled', attempts: 1, last_error_code: 'email-not-configured' })).toBe(
      'Not sent: email not set up',
    );
  });

  it('offers Retry for what was not sent and Cancel for what is waiting', () => {
    expect(queueActions({ status: 'failed' })).toEqual({ retry: true, cancel: false });
    expect(queueActions({ status: 'cancelled' })).toEqual({ retry: true, cancel: false });
    expect(queueActions({ status: 'pending' })).toEqual({ retry: false, cancel: true });
    expect(queueActions({ status: 'sending' })).toEqual({ retry: false, cancel: false });
  });

  it('says when sending is paused, and how many are waiting', () => {
    expect(queueSummary({ paused: false, rate_per_minute: 30, counts })).toBe('Nothing is waiting. At most 30 a minute.');
    expect(queueSummary({ paused: true, rate_per_minute: 30, counts: { ...counts, pending: 140, failed: 2 } })).toBe(
      '140 waiting. 2 not sent after every retry. Sending is paused: nothing goes out until you resume.',
    );
  });
});
