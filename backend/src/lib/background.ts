import { logger } from '../utils/logger.js';

/**
 * Work nobody waits for: a sync started by a request that has been answered, a
 * listener, a timer. Its failure is logged here, because no caller is left to
 * tell. `what` names the work in that log line.
 */
export function inBackground(what: string, work: Promise<unknown> | void): void {
  Promise.resolve(work).catch((error: unknown) => {
    logger.error(`${what} failed`, { error: error instanceof Error ? error.message : String(error) });
  });
}
