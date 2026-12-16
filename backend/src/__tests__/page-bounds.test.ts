/**
 * LIMIT and OFFSET reach SQL only as whole numbers. The training records
 * read took `Number(req.query.limit)`, so `?limit=abc` (NaN), `1e400`
 * (Infinity), `1.5` or `-1` went into the SQL text and the read failed.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { pageBounds } from '../lib/page-bounds.js';

const query = jest.fn<(sql: string, values?: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, getClient: jest.fn() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const { trainingContractService } = await import('../services/training-contract.service.js');
const { trackingEventsService } = await import('../services/tracking-events.service.js');

beforeEach(() => {
  query.mockReset().mockImplementation(async (sql: string) =>
    /count\(\*\)/.test(sql) ? { rows: [{ n: 0 }] } : { rows: [] });
});

describe('pageBounds', () => {
  it.each([
    [NaN, NaN, 100, 0],
    [Infinity, -Infinity, 100, 0],
    [1.5, 2.5, 100, 0],
    [-1, -1, 100, 0],
    [0, 0, 100, 0],
    [10, 20, 10, 20],
    [9999, 3, 500, 3],
    ['10' as any, '5' as any, 100, 0],
    [undefined, undefined, 100, 0],
  ])('(%p, %p) -> limit %p, offset %p', (limit, offset, l, o) => {
    expect(pageBounds(limit, offset, { limit: 100, max: 500 })).toEqual({ limit: l, offset: o });
  });
});

/** The LIMIT and OFFSET of the last data query, whether in its text or its parameters. */
function lastPage(): string {
  const [sql, values] = query.mock.calls[query.mock.calls.length - 1];
  const m = /LIMIT\s+(\S+)\s+OFFSET\s+(\S+)/.exec(String(sql))!;
  const resolve = (t: string) => (t.startsWith('$') ? String(values![Number(t.slice(1)) - 1]) : t);
  return `${resolve(m[1])} ${resolve(m[2])}`;
}

describe('the training records read sends whole numbers', () => {
  it.each([
    [{ limit: NaN, offset: NaN }, '100 0'],
    [{ limit: Infinity, offset: 1.5 }, '100 0'],
    [{ limit: -5, offset: -1 }, '100 0'],
    [{ limit: 25, offset: 50 }, '25 50'],
    [{ limit: 10000 }, '500 0'],
  ])('%j -> LIMIT/OFFSET %s', async (opts, expected) => {
    await trainingContractService.listRecords('org-1', opts);
    expect(lastPage()).toBe(expected);
  });
});

describe('the tracking event reads send whole numbers', () => {
  it('campaign events', async () => {
    await trackingEventsService.getEventsForCampaign('c1', { limit: NaN, offset: 1.5 });
    expect(lastPage()).toBe('1000 0');
  });

  it('user events', async () => {
    await trackingEventsService.getUserTrackingEvents('u1', { limit: Infinity, offset: -3 });
    expect(lastPage()).toBe('100 0');
  });
});
