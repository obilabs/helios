/**
 * Failed audit writes, counted.
 *
 * Routine audit writes are best-effort: a failed write must not fail the
 * request it describes. But a failed write must not be invisible either, so
 * every one is logged at error with the action and the actor, and counted here.
 * The count is reported by `GET /health`.
 *
 * Every field of the log line is allow-listed. The error is logged as its code
 * and a fixed word (lib/safe-error-fields.ts), never its message.
 *
 * In-process on purpose: the count is since this process started, and a restart
 * clears it. The error log line is the durable record.
 */

import { isIP } from 'node:net';
import { auditAction } from '@obilabs/core';
import { logger } from '../utils/logger.js';
import { isEmailFormat } from '../utils/email-format.js';
import { safeErrorFields, UNLISTED } from './safe-error-fields.js';

/** Written in place of a value that does not have an expected shape. */
export { UNLISTED };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTOR_WORDS: ReadonlySet<string> = new Set([
  'anonymous', 'unknown', 'system', 'user', 'service', 'mtp', 'api-key',
]);

/** Where an audit write is attempted. Anything else is logged as `unlisted`. */
const SOURCES: ReadonlySet<string> = new Set([
  'audit.middleware',
  'security-audit.service',
  'security-audit.service (required)',
  'google-proxy',
  'microsoft-proxy',
]);

/**
 * Only an audit action name in core's form (`<thing>.<verb>`, lowercase,
 * words joined by `_`) is written to the log; anything else is `unlisted`.
 */
export function listedAction(value: unknown): string {
  return typeof value === 'string' && auditAction.safeParse(value).success ? value : UNLISTED;
}

/**
 * Only an actor that is a uuid, an email address, an IP address or one of a
 * few fixed words is written to the log; anything else is `unlisted`.
 */
export function listedActor(value: unknown): string {
  if (typeof value !== 'string' || value === '') return 'unknown';
  if (UUID.test(value) || isIP(value) !== 0 || ACTOR_WORDS.has(value) || isEmailFormat(value)) {
    return value;
  }
  return UNLISTED;
}

/** Only a known source is written to the log; anything else is `unlisted`. */
export function listedSource(value: unknown): string {
  return typeof value === 'string' && SOURCES.has(value) ? value : UNLISTED;
}

export interface AuditWriteFailure {
  /** The audit action that was not recorded, e.g. `person.update`. */
  action: string;
  /** Who performed it: an email, a user id, or `anonymous`. */
  actor?: string | null;
  /** Where the write was attempted, e.g. `audit.middleware` (see SOURCES). */
  source: string;
  error: unknown;
}

let failures = 0;
let lastFailureAt: string | null = null;
let lastAction: string | null = null;

export function recordAuditWriteFailure(failure: AuditWriteFailure): void {
  failures += 1;
  lastFailureAt = new Date().toISOString();
  const action = listedAction(failure.action);
  lastAction = action;

  logger.error('Audit write failed: this action was not recorded in the audit log', {
    action,
    actor: listedActor(failure.actor),
    source: listedSource(failure.source),
    ...safeErrorFields(failure.error),
    failuresSinceStart: failures,
  });
}

export function getAuditWriteFailures(): {
  sinceStart: number;
  lastFailureAt: string | null;
  lastAction: string | null;
} {
  return { sinceStart: failures, lastFailureAt, lastAction };
}

/** Test helper. */
export function resetAuditWriteFailures(): void {
  failures = 0;
  lastFailureAt = null;
  lastAction = null;
}
