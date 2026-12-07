import { describe, it, expect } from 'vitest';
import { queueActions, queueStatusLabel, queueSummary } from './emailQueue';

const counts = { pending: 0, sending: 0, sent: 12, failed: 0, cancelled: 0 };

describe('Settings > Email, outgoing queue words', () => {
  it('never calls a waiting or failed email sent', () => {
    for (const status of ['pending', 'sending', 'failed', 'cancelled'] as const) {
      expect(queueStatusLabel({ status, attempts: 2, lastErrorCode: null })).not.toMatch(/^Sent$/);
    }
    expect(queueStatusLabel({ status: 'pending', attempts: 0, lastErrorCode: null })).toBe('Waiting');
    expect(queueStatusLabel({ status: 'pending', attempts: 3, lastErrorCode: null })).toBe('Waiting to retry');
    expect(queueStatusLabel({ status: 'failed', attempts: 10, lastErrorCode: 'smtp' })).toBe('Not sent: gave up');
    expect(queueStatusLabel({ status: 'cancelled', attempts: 1, lastErrorCode: 'email-not-configured' })).toBe(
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
    expect(queueSummary({ paused: false, ratePerMinute: 30, counts })).toBe('Nothing is waiting. At most 30 a minute.');
    expect(queueSummary({ paused: true, ratePerMinute: 30, counts: { ...counts, pending: 140, failed: 2 } })).toBe(
      '140 waiting. 2 not sent after every retry. Sending is paused: nothing goes out until you resume.',
    );
  });
});
