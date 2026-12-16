/**
 * Reply helpers (lib/api-reply.ts): every body they send parses with the
 * matching @obilabs/core reply schema.
 */
import { describe, it, expect } from '@jest/globals';
import express, { Express, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import request from 'supertest';
import { z } from 'zod';
import { errorReply, itemReply, listReply as coreListReply } from '@obilabs/core';
import {
  ok, created, noContent, fail, refuse, plainDetails, badRequest, unauthorized, forbidden, notFound, conflict, serverError,
  errorBody, readListQuery, listReply, pageOf, encodeCursor, decodeCursor, DEFAULT_LIMIT, MAX_LIMIT,
} from '../lib/api-reply.js';

function appWith(handler: (req: Request, res: Response) => unknown): Express {
  const app = express();
  app.use(rateLimit({ windowMs: 60_000, max: 10_000 }));
  app.get('/t', (req, res) => { handler(req, res); });
  return app;
}

const ROWS = Array.from({ length: 7 }, (_, i) => ({ n: i }));
const rowList = coreListReply(z.object({ n: z.number() }));

describe('success replies', () => {
  it('ok sends { data } with 200', async () => {
    const res = await request(appWith((_q, r) => ok(r, { id: 'x' }))).get('/t');
    expect(res.status).toBe(200);
    expect(itemReply(z.object({ id: z.string() })).parse(res.body)).toEqual({ data: { id: 'x' } });
  });

  it('ok takes another status', async () => {
    const res = await request(appWith((_q, r) => ok(r, null, 202))).get('/t');
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ data: null });
  });

  it('created sends { data } with 201', async () => {
    const res = await request(appWith((_q, r) => created(r, { id: 'x' }))).get('/t');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ data: { id: 'x' } });
  });

  it('noContent sends 204 with no body', async () => {
    const res = await request(appWith((_q, r) => noContent(r))).get('/t');
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
  });
});

const ERROR_CASES: Array<[(r: Response) => Response, number, string]> = [
  [(r: Response) => badRequest(r, 'Bad.'), 400, 'invalid_request'],
  [(r: Response) => unauthorized(r), 401, 'unauthorized'],
  [(r: Response) => forbidden(r), 403, 'forbidden'],
  [(r: Response) => notFound(r), 404, 'not_found'],
  [(r: Response) => conflict(r, 'Taken.'), 409, 'conflict'],
  [(r: Response) => serverError(r), 500, 'internal_error'],
  [(r: Response) => refuse(r, 412, 'Changed meanwhile.'), 412, 'precondition_failed'],
  [(r: Response) => refuse(r, 418, 'Odd.'), 418, 'invalid_request'],
  [(r: Response) => refuse(r, 504, 'Slow.'), 504, 'internal_error'],
];

describe('error replies', () => {
  it.each(ERROR_CASES)('sends the core error shape (%#)', async (send, status, code) => {
    const res = await request(appWith((_q, r) => send(r))).get('/t');
    expect(res.status).toBe(status);
    const body = errorReply.parse(res.body);
    expect(body.error.code).toBe(code);
    expect(body.error.message.length).toBeGreaterThan(0);
  });

  it('keeps details, and leaves the key out when there are none', async () => {
    const withDetails = await request(appWith((_q, r) => fail(r, 422, 'invalid_request', 'Check the fields.', [{ path: 'name' }]))).get('/t');
    expect(withDetails.body).toEqual({ error: { code: 'invalid_request', message: 'Check the fields.', details: [{ path: 'name' }] } });
    const without = await request(appWith((_q, r) => fail(r, 404, 'not_found', 'Not found.'))).get('/t');
    expect(Object.keys(without.body.error)).toEqual(['code', 'message']);
  });

  it('sends plain details only: an Error, a class instance or a stack never leaves', async () => {
    class Row { constructor(public secret = 'internal') {} }
    const caught = Object.assign(new Error('relation "accounts" does not exist'), { code: '42P01' });
    const res = await request(appWith((_q, r) => fail(r, 400, 'invalid_request', 'Check the fields.', {
      fields: [{ path: 'name', message: 'Required.' }],
      cause: caught,
      row: new Row(),
      stack: 'at db.query (connection.ts:12)',
      when: new Date(0),
      fn: () => 1,
      count: 2,
      big: Infinity,
    }))).get('/t');
    expect(res.body).toEqual({
      error: { code: 'invalid_request', message: 'Check the fields.', details: { fields: [{ path: 'name', message: 'Required.' }], count: 2 } },
    });
    const bare = await request(appWith((_q, r) => refuse(r, 500, 'Something went wrong.', caught))).get('/t');
    expect(bare.body).toEqual({ error: { code: 'internal_error', message: 'Something went wrong.' } });
  });

  it('plainDetails stops at five levels', () => {
    const deep = { a: { b: { c: { d: { e: { f: 'too deep' } } } } } };
    expect(plainDetails(deep)).toEqual({ a: { b: { c: { d: {} } } } });
  });

  it('refuses a code that is not snake_case (core errorReply)', () => {
    expect(() => errorBody('NotFound', 'x')).toThrow();
    expect(() => errorBody('not-found', 'x')).toThrow();
    expect(() => errorBody('1st', 'x')).toThrow();
    expect(errorBody('not_found', 'x')).toEqual({ error: { code: 'not_found', message: 'x' } });
  });
});

describe('cursors', () => {
  it('round-trips an offset', () => {
    for (const n of [0, 1, 100, 123456]) expect(decodeCursor(encodeCursor(n))).toBe(n);
  });

  it('rejects a cursor this server did not issue', () => {
    expect(decodeCursor('abc')).toBeNull();
    expect(decodeCursor(Buffer.from('o:-1').toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from('x:5').toString('base64url'))).toBeNull();
    expect(decodeCursor('')).toBeNull();
    // Only a safe non-negative whole number.
    expect(decodeCursor(Buffer.from(`o:${'9'.repeat(300)}`).toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from('o:99999999999999999').toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from('o:1.5').toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from('o:1e3').toString('base64url'))).toBeNull();
    expect(decodeCursor(Buffer.from('o:999999999999999').toString('base64url'))).toBe(999999999999999);
  });
});

describe('readListQuery', () => {
  async function query(qs: string, defaultLimit?: number) {
    let seen: unknown = 'unset';
    const res = await request(appWith((req, r) => {
      seen = readListQuery(req, r, defaultLimit);
      if (seen) ok(r, seen);
    })).get(`/t${qs}`);
    return { res, seen };
  }

  it('defaults to the first page of 100, or the route default', async () => {
    expect((await query('')).seen).toEqual({ limit: DEFAULT_LIMIT, offset: 0 });
    expect((await query('', 25)).seen).toEqual({ limit: 25, offset: 0 });
  });

  it('reads limit and cursor', async () => {
    expect((await query(`?limit=5&cursor=${encodeCursor(10)}`)).seen).toEqual({ limit: 5, offset: 10 });
    expect((await query(`?limit=${MAX_LIMIT}`)).seen).toEqual({ limit: MAX_LIMIT, offset: 0 });
  });

  it.each(['?limit=0', `?limit=${MAX_LIMIT + 1}`, `?cursor=${Buffer.from('o:' + '9'.repeat(40)).toString('base64url')}`, '?limit=abc', '?limit=1.5', '?limit=1&limit=2', '?cursor=bogus', '?cursor=a&cursor=b'])(
    'answers 400 in the error shape for %s',
    async (qs) => {
      const { res, seen } = await query(qs);
      expect(seen).toBeNull();
      expect(res.status).toBe(400);
      expect(errorReply.parse(res.body).error.code).toBe('invalid_request');
    },
  );
});

describe('listReply and pageOf', () => {
  it('drops the look-ahead row and gives the next cursor', async () => {
    const res = await request(appWith((_q, r) => listReply(r, ROWS.slice(0, 4), { limit: 3, offset: 0 }))).get('/t');
    const body = rowList.parse(res.body);
    expect(body.data).toEqual(ROWS.slice(0, 3));
    expect(decodeCursor(body.next_cursor!)).toBe(3);
  });

  it('gives a null cursor on the last page', async () => {
    const res = await request(appWith((_q, r) => listReply(r, ROWS.slice(3, 5), { limit: 3, offset: 3 }))).get('/t');
    expect(rowList.parse(res.body)).toEqual({ data: ROWS.slice(3, 5), next_cursor: null });
  });

  it('pageOf pages a list in memory to the end', async () => {
    const pages: unknown[][] = [];
    let offset = 0;
    for (;;) {
      const res = await request(appWith((_q, r) => pageOf(r, ROWS, { limit: 3, offset }))).get('/t');
      const body = rowList.parse(res.body);
      pages.push(body.data);
      if (!body.next_cursor) break;
      offset = decodeCursor(body.next_cursor)!;
    }
    expect(pages).toEqual([ROWS.slice(0, 3), ROWS.slice(3, 6), ROWS.slice(6)]);
  });

  it('an empty list is one empty page', async () => {
    const res = await request(appWith((_q, r) => pageOf(r, [], { limit: 3, offset: 0 }))).get('/t');
    expect(res.body).toEqual({ data: [], next_cursor: null });
  });
});
