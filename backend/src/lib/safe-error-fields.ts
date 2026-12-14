/**
 * What of an error may be written to a log: its code and a fixed word.
 *
 * Never the message. A database message, detail or hint can quote the value
 * it refused ("Failing row contains (...)", "Key (email)=(...)"), and that
 * value can be a password, a token or a hash.
 *
 *   logger.error('Failed to promote user', safeErrorFields(error));
 */

/** Written in place of a code that does not have an expected shape. */
export const UNLISTED = 'unlisted';

const SQLSTATE = /^[0-9A-Z]{5}$/;
const SYSTEM_CODE = /^E[A-Z]{2,20}$/;

/** Only a Postgres SQLSTATE or a Node system code (`ECONNREFUSED`); anything else is `unlisted`. */
export function listedErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && (SQLSTATE.test(code) || SYSTEM_CODE.test(code)) ? code : UNLISTED;
}

/** A fixed word for the kind of failure, from the error code. */
export function errorCategory(code: string): string {
  if (SYSTEM_CODE.test(code)) return 'connection';
  if (!SQLSTATE.test(code)) return 'other';
  if (code === '42501') return 'permission';
  switch (code.slice(0, 2)) {
    case '08': return 'connection';
    case '22': return 'data';
    case '23': return 'constraint';
    case '28': return 'permission';
    case '42': return 'schema';
    case '53':
    case '57': return 'unavailable';
    default: return 'other';
  }
}

/** The fields of an error that may be logged: `{ code, error }`. */
export function safeErrorFields(error: unknown): { code: string; error: string } {
  const code = listedErrorCode(error);
  return { code, error: errorCategory(code) };
}
