/**
 * The job that runs scheduled actions: what a stopped process left in progress
 * is taken up first, then what is due.
 */
import { jest, describe, it, expect } from '@jest/globals';

const calls: string[] = [];
jest.unstable_mockModule('../services/scheduled-action.service.js', () => ({
  scheduledActionService: {
    recoverInterrupted: async () => { calls.push('recoverInterrupted'); return 0; },
    processPendingActions: async () => { calls.push('processPendingActions'); return { processed: 0, succeeded: 0, failed: 0, skipped: 0 }; },
  },
}));

const { triggerProcessing } = await import('../jobs/scheduled-action-processor.js');

describe('the scheduled action job', () => {
  it('takes up what was left in progress before it runs what is due', async () => {
    await triggerProcessing();
    expect(calls).toEqual(['recoverInterrupted', 'processPendingActions']);
  });
});
