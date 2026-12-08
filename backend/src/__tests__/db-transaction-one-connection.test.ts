/**
 * A transaction runs on one connection.
 *
 * The pool hands out a connection per statement. `db.query('BEGIN')` followed
 * by more `db.query` calls therefore is not a transaction: under load the
 * statements land on different connections, so one cannot see the other's
 * uncommitted rows (first-run setup failed that way: the administrator's row
 * could not see the organisation inserted a statement earlier), and a
 * connection can go back to the pool with a transaction still open.
 * `db.inTransaction()` keeps every statement of the work, in the functions it
 * calls too, on one connection.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every statement, with the connection it ran on ("pool" when the pool picked). */
let ran: Array<{ on: string; text: string }>;
let released: string[];
let nextClient: number;
let failOn: string | null;

class FakePool {
  on(): void { /* event handlers are not under test */ }
  async query(text: string): Promise<{ rows: unknown[]; rowCount: number }> {
    ran.push({ on: 'pool', text });
    return { rows: [], rowCount: 0 };
  }
  async connect(): Promise<unknown> {
    const name = `client-${++nextClient}`;
    return {
      query: async (text: string) => {
        ran.push({ on: name, text });
        if (failOn && text === failOn) throw new Error(`refused: ${text}`);
        return { rows: [] as unknown[], rowCount: 0 };
      },
      release: () => { released.push(name); },
    };
  }
  async end(): Promise<void> { /* nothing to close */ }
}

jest.unstable_mockModule('pg', () => ({ Pool: FakePool, default: { Pool: FakePool } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { db } = await import('../database/connection.js');

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const on = (text: string) => ran.filter((r) => r.text === text).map((r) => r.on);

beforeEach(() => {
  ran = [];
  released = [];
  nextClient = 0;
  failOn = null;
});

describe('db.inTransaction', () => {
  it('runs BEGIN, the work and COMMIT on one connection, then gives it back', async () => {
    const helper = async () => { await db.query('in a helper'); };

    const result = await db.inTransaction(async () => {
      await db.query('first');
      await tick();
      await helper();
      return 'done';
    });

    expect(result).toBe('done');
    expect(ran).toEqual([
      { on: 'client-1', text: 'BEGIN' },
      { on: 'client-1', text: 'first' },
      { on: 'client-1', text: 'in a helper' },
      { on: 'client-1', text: 'COMMIT' },
    ]);
    expect(released).toEqual(['client-1']);
  });

  it('keeps another request out of the transaction', async () => {
    let unrelated: Promise<unknown> = Promise.resolve();

    const work = db.inTransaction(async () => {
      await db.query('insert organisation');
      await tick(); // the transaction is waiting; another request arrives
      await tick();
      await db.query('insert administrator');
    });
    await tick();
    unrelated = db.query('someone else');
    await Promise.all([work, unrelated]);

    expect(on('insert organisation')).toEqual(['client-1']);
    expect(on('insert administrator')).toEqual(['client-1']);
    expect(on('someone else')).toEqual(['pool']);
  });

  it('gives two transactions at once a connection each', async () => {
    await Promise.all([
      db.inTransaction(async () => { await tick(); await db.query('a'); }),
      db.inTransaction(async () => { await tick(); await db.query('b'); }),
    ]);

    expect(on('a')).not.toEqual(on('b'));
    expect(on('a')[0]).toMatch(/^client-/);
    expect(on('b')[0]).toMatch(/^client-/);
    expect([...released].sort()).toEqual(['client-1', 'client-2']);
  });

  it('rolls back on the same connection when the work throws, and gives it back', async () => {
    await expect(db.inTransaction(async () => {
      await db.query('first');
      throw new Error('no');
    })).rejects.toThrow('no');

    expect(ran.map((r) => r.text)).toEqual(['BEGIN', 'first', 'ROLLBACK']);
    expect(new Set(ran.map((r) => r.on))).toEqual(new Set(['client-1']));
    expect(released).toEqual(['client-1']);
  });

  it('reports the failed COMMIT, rolls back and gives the connection back', async () => {
    failOn = 'COMMIT';
    await expect(db.inTransaction(async () => { await db.query('first'); })).rejects.toThrow('refused: COMMIT');
    expect(ran.map((r) => r.text)).toEqual(['BEGIN', 'first', 'COMMIT', 'ROLLBACK']);
    expect(released).toEqual(['client-1']);
  });

  it('joins the transaction it is called inside', async () => {
    await db.inTransaction(async () => {
      await db.inTransaction(async () => { await db.query('inner'); });
      await db.query('outer');
    });

    expect(ran.map((r) => r.text)).toEqual(['BEGIN', 'inner', 'outer', 'COMMIT']);
    expect(new Set(ran.map((r) => r.on))).toEqual(new Set(['client-1']));
    expect(released).toEqual(['client-1']);
  });

  it('sends work that outlives the transaction back to the pool', async () => {
    let late: Promise<unknown> = Promise.resolve();
    await db.inTransaction(async () => {
      late = (async () => { await tick(); await tick(); await db.query('late'); })();
    });
    await late;

    // The connection has gone back to the pool and may be someone else's now.
    expect(on('late')).toEqual(['pool']);
  });
});

describe('the source', () => {
  it('starts no transaction through the pool', () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== '__tests__' && name !== 'node_modules') walk(path);
        } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
          files.push(path);
        }
      }
    };
    walk(src);
    expect(files.length).toBeGreaterThan(50);

    // db.query / pool.query (and this.db / this.pool) given a transaction
    // statement. A checked-out connection (client.query) is the right place.
    const onThePool = /\b(?:db|pool)\.query\(\s*['"`]\s*(?:BEGIN|START TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT)\b/i;
    const offenders: string[] = [];
    for (const file of files) {
      readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
        const code = line.trim();
        if (code.startsWith('*') || code.startsWith('//')) return;
        if (onThePool.test(line)) offenders.push(`${file.slice(src.length + 1).split(sep).join('/')}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
