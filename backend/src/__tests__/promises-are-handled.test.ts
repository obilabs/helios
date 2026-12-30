/**
 * A failure in work the backend started is always handled: a request it
 * belongs to is answered, and work nobody waits for is logged. The check is
 * scripts/check-promises.mjs (it says what it finds and what to do). It reads
 * the types of the whole backend, so it runs in a process of its own.
 */
import { it, expect } from '@jest/globals';
import { execFile } from 'node:child_process';
import path from 'node:path';

it('every promise is awaited, returned or caught', async () => {
  const found = await new Promise<string>((done) => {
    execFile(process.execPath, [path.join(process.cwd(), 'scripts', 'check-promises.mjs')], (error, _stdout, stderr) =>
      done(error ? stderr || String(error) : ''));
  });
  expect(found).toBe('');
}, 600_000);
