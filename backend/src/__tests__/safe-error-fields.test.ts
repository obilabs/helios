/**
 * An error is logged as its code and a fixed word, never its message
 * (lib/safe-error-fields.ts). A database message, detail or hint can quote the
 * value it refused.
 */
import { describe, it, expect } from '@jest/globals';

const { safeErrorFields, listedErrorCode, errorCategory } = await import('../lib/safe-error-fields.js');

// Values with a secret's shape. None of them may reach a log line.
const SECRETS = [
  'helios_prod_' + 'Q'.repeat(43), // an API key
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl', // a JWT
  '$2b$12$' + 'a'.repeat(53), // a bcrypt hash
  'correct horse battery staple', // a password
];
const quoted = SECRETS.map((s) => `value "${s}"`).join(' and ');

describe('safeErrorFields', () => {
  it('keeps the code and a category, and nothing from the message, detail or hint', () => {
    const dbError = Object.assign(new Error(`invalid input syntax: ${quoted}`), {
      code: '23514', detail: `Failing row contains (${quoted})`, hint: quoted, where: quoted,
    });
    const fields = safeErrorFields(dbError);
    expect(fields).toEqual({ code: '23514', error: 'constraint' });
    const serialized = JSON.stringify(fields);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
  });

  it('logs a code without a known shape, and anything that is not an error, as unlisted', () => {
    for (const thrown of [
      Object.assign(new Error('x'), { code: SECRETS[0] }),
      SECRETS[3],
      { message: SECRETS[1] },
      null,
      undefined,
    ]) {
      expect(safeErrorFields(thrown)).toEqual({ code: 'unlisted', error: 'other' });
    }
    expect(listedErrorCode({ code: 42 })).toBe('unlisted');
  });

  it('names the category from the SQLSTATE class or the system code', () => {
    expect(errorCategory('42501')).toBe('permission');
    expect(errorCategory('28P01')).toBe('permission');
    expect(errorCategory('42P01')).toBe('schema');
    expect(errorCategory('22P02')).toBe('data');
    expect(errorCategory('23505')).toBe('constraint');
    expect(errorCategory('08006')).toBe('connection');
    expect(errorCategory('ECONNREFUSED')).toBe('connection');
    expect(errorCategory('53300')).toBe('unavailable');
    expect(errorCategory('57014')).toBe('unavailable');
    expect(errorCategory('P0001')).toBe('other');
    expect(errorCategory('unlisted')).toBe('other');
  });
});
