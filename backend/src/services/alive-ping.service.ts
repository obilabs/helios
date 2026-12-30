/**
 * Runs the daily alive ping (rules in alive-ping-config.ts). Fired once at
 * start, then on an interval. Strictly fail-open: nothing here can throw out of
 * a tick or hold up start-up.
 */

import { getOrCreateInstanceId } from './instance-identity.js';
import { getHeliosVersion } from '../utils/version.js';
import { logger } from '../utils/logger.js';
import { inBackground } from '../lib/background.js';
import { heartbeatUrl, intervalMs, sendAlivePing, skipReason } from './alive-ping-config.js';

let timer: NodeJS.Timeout | null = null;

export function startAlivePing(): void {
  if (timer) return;
  const skip = skipReason();
  if (skip === 'off') {
    logger.info('[alive-ping] off (TELEMETRY_ENABLED=false)');
    return;
  }
  if (skip) {
    logger.info(`[alive-ping] not needed (${skip === 'licensed' ? 'the licence check counts this install' : 'the usage report already counts this install'})`);
    return;
  }
  const every = intervalMs();
  logger.info(
    `[alive-ping] sends this install's id and version to ${heartbeatUrl()} every ${every / 3_600_000}h; ` +
      'set TELEMETRY_ENABLED=false to stop it',
  );
  const tick = async () => {
    try {
      const outcome = await sendAlivePing({ getInstanceId: getOrCreateInstanceId, version: getHeliosVersion(), fetch });
      if (outcome === 'refused' || outcome === 'failed') {
        logger.warn(`[alive-ping] not delivered (${outcome}); will try again next interval`);
      }
    } catch (err) {
      logger.warn(`[alive-ping] tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  inBackground('Alive ping', tick());
  timer = setInterval(() => inBackground('Alive ping', tick()), every);
  timer.unref?.();
}

export function stopAlivePing(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
