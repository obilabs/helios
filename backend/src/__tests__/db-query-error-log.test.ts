/**
 * A failed query is logged with its SQL text, how many parameters it had, and
 * the error's code and category (database/connection.ts). Never a parameter
 * value, and never the error's message, detail or hint: Postgres quotes the
 * refused values there ("Failing row contains (...)", "Key (email)=(...)").
 */
import { jest, describe, it, expect } from '@jest/globals';

const SECRETS = [
  'helios_prod_' + 'Q'.repeat(43),
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
  '$2b$12$' + 'a'.repeat(53),
  'correct horse battery staple',
];
const quoted = SECRETS.join(', ');

class FakePool {
  on(): void { /* not under test */ }
  async query(): Promise<never> {
    throw Object.assign(new Error(`new row violates check constraint: ${quoted}`), {
      code: '23514', detail: `Failing row contains (${quoted}).`, hint: quoted, where: quoted, internalQuery: quoted,
    });
  }
}

const error = jest.fn();
jest.unstable_mockModule('pg', () => ({ Pool: FakePool, default: { Pool: FakePool } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error },
}));

const { db } = await import('../database/connection.js');

describe('a failed query', () => {
  it('is logged without any value from the parameters or the error text', async () => {
    const sql = 'INSERT INTO t (a, b) VALUES ($1, $2)';
    await expect(db.query(sql, [SECRETS[0], SECRETS[3]])).rejects.toMatchObject({ code: '23514' });

    expect(error).toHaveBeenCalledTimes(1);
    const [line, meta] = error.mock.calls[0] as [string, Record<string, unknown>];
    const serialized = JSON.stringify([line, meta]);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('Failing row');
    expect(meta).toEqual({ text: sql, paramCount: 2, code: '23514', error: 'constraint' });
  });
});
