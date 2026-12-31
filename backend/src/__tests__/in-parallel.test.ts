import { describe, expect, it } from '@jest/globals';
import { inParallel } from '../lib/in-parallel.js';

const later = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe('inParallel', () => {
  it('runs no more than the limit at once, and answers in the order of the items', async () => {
    let running = 0;
    let most = 0;
    const answers = await inParallel([5, 1, 4, 2, 3, 1, 2], 3, async (n) => {
      most = Math.max(most, ++running);
      await later(n * 3);
      running--;
      return n * 10;
    });
    expect(answers).toEqual([50, 10, 40, 20, 30, 10, 20]);
    expect(most).toBe(3);
    expect(await inParallel([], 3, async () => 1)).toEqual([]);
  });

  it('stops at the first failure, and throws it', async () => {
    const started: number[] = [];
    const ended: Array<() => void> = [];
    const run = inParallel([1, 2, 3, 4, 5, 6], 2, async (n) => {
      started.push(n);
      if (n === 2) throw new Error('no');
      await new Promise<void>((done) => { ended.push(done); });
    });
    await expect(run).rejects.toThrow('no');
    // The other reader ends its item after that, and takes no other.
    ended.forEach((end) => end());
    await later(5);
    expect(started).toEqual([1, 2]);
  });
});
