import { describe, expect, it } from '@jest/globals';
import { withinTime } from '../lib/time-limit.js';

describe('withinTime', () => {
  it('gives the answer, or the failure, of work that is in time', async () => {
    await expect(withinTime(Promise.resolve(7), 1000, 'too long')).resolves.toBe(7);
    await expect(withinTime(Promise.reject(new Error('no')), 1000, 'too long')).rejects.toThrow('no');
  });

  it('does not wait for work that never ends, and a failure that comes later goes unused', async () => {
    let fail: (error: Error) => void = () => undefined;
    const late = new Promise<void>((_done, reject) => { fail = reject; });
    await expect(withinTime(late, 5, 'too long')).rejects.toThrow('too long');
    fail(new Error('late'));
    await new Promise((done) => setTimeout(done, 5));
  });
});
