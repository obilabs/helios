import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cassetteKey,
  cassetteStatus,
  recordCassetteEntry,
  replayFromCassette,
  resetCassette,
  useCassette,
  type CassetteEntry,
} from '../testing/google-cassette.js';
import { googleHttp } from '../testing/google-replay.js';

const HOST = 'admin.googleapis.com';
const USERS = 'admin/directory/v1/users';

function entry(seq: number, data: unknown, extra: Partial<CassetteEntry> = {}): CassetteEntry {
  return { seq, t: '', method: 'GET', host: HOST, path: USERS, query: { customer: 'my_customer' }, body: null, status: 200, headers: {}, data, ...extra };
}

describe('Google API cassettes', () => {
  afterEach(() => {
    resetCassette();
    delete process.env['HELIOS_GOOGLE_CASSETTE_DIR'];
    delete process.env['HELIOS_GOOGLE_CASSETTE_RECORD_DIR'];
    delete process.env['HELIOS_GOOGLE_CASSETTE_RUN'];
  });

  it('answers repeated reads in recorded order, then repeats the last', () => {
    useCassette({ name: 't', entries: [entry(1, { users: [] }), entry(2, { users: [{ id: 'a' }] })] });
    const q = { customer: 'my_customer' };
    // Google's lag is kept: the first read after a change can still be stale.
    expect(replayFromCassette('GET', HOST, USERS, q).data).toEqual({ users: [] });
    expect(replayFromCassette('GET', HOST, USERS, q).data).toEqual({ users: [{ id: 'a' }] });
    expect(replayFromCassette('GET', HOST, USERS, q).data).toEqual({ users: [{ id: 'a' }] });
    expect(cassetteStatus().misses).toEqual([]);
  });

  it('answers a read with the state after the last write, however often it is read', () => {
    const user = 'admin/directory/v1/users/u1';
    useCassette({
      name: 't',
      entries: [
        entry(1, { suspended: false }, { path: user, query: null }),
        entry(2, { suspended: false }, { path: user, query: null }),
        entry(3, { suspended: true }, { method: 'PUT', path: user, query: null }),
        entry(4, { suspended: true }, { path: user, query: null }),
        entry(5, { suspended: false }, { method: 'PUT', path: user, query: null }),
        entry(6, { suspended: false }, { path: user, query: null }),
      ],
    });
    // Read five times before the first write (the recorded run read twice).
    for (let i = 0; i < 5; i++) expect(replayFromCassette('GET', HOST, user, null).data).toEqual({ suspended: false });
    expect(replayFromCassette('PUT', HOST, user, null).data).toEqual({ suspended: true });
    expect(replayFromCassette('GET', HOST, user, null).data).toEqual({ suspended: true });
    expect(replayFromCassette('GET', HOST, user, null).data).toEqual({ suspended: true });
    expect(replayFromCassette('PUT', HOST, user, null).data).toEqual({ suspended: false });
    expect(replayFromCassette('GET', HOST, user, null).data).toEqual({ suspended: false });
  });

  it('ignores query values that are timestamps, and counts an unknown call as a miss', () => {
    useCassette({ name: 't', entries: [entry(1, { items: [1] }, { path: 'admin/reports/v1/activity/users/all/applications/admin', query: { startTime: '2026-12-03T10:00:00.000Z' } })] });
    const hit = replayFromCassette('GET', HOST, 'admin/reports/v1/activity/users/all/applications/admin', { startTime: '2026-12-09T08:00:00.000Z' });
    expect(hit.data).toEqual({ items: [1] });
    const miss = replayFromCassette('DELETE', HOST, 'admin/directory/v1/groups/x', null);
    expect(miss.status).toBe(404);
    expect(cassetteStatus().misses).toEqual([cassetteKey('DELETE', HOST, 'admin/directory/v1/groups/x', null)]);
  });

  it('makes the proxy seam throw like axios for a recorded refusal, and answers tokens itself', async () => {
    process.env['HELIOS_GOOGLE_CASSETTE_DIR'] = tmpdir();
    useCassette({ name: 't', entries: [entry(1, { error: { code: 403 } }, { status: 403, query: null })] });
    const token = await googleHttp.post('https://oauth2.googleapis.com/token', {});
    expect(token.data.access_token).toBe('cassette-access-token');
    await expect(googleHttp({ method: 'GET', url: `https://${HOST}/${USERS}` })).rejects.toMatchObject({
      response: { status: 403, data: { error: { code: 403 } } },
    });
  });

  it('records each call raw, in order, to the run file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cassette-'));
    try {
      process.env['HELIOS_GOOGLE_CASSETTE_RECORD_DIR'] = dir;
      process.env['HELIOS_GOOGLE_CASSETTE_RUN'] = 'run-test';
      recordCassetteEntry({ method: 'get', host: HOST, path: `/${USERS}`, status: 200, headers: { 'content-type': 'application/json', authorization: 'x' }, data: { a: 1 } });
      recordCassetteEntry({ method: 'POST', host: HOST, path: USERS, status: 409, data: { error: 'dup' } });
      const lines = readFileSync(join(dir, 'run-test.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.map((l) => [l.method, l.status])).toEqual([['GET', 200], ['POST', 409]]);
      expect(lines[0].path).toBe(USERS);
      expect(lines[0].headers).toEqual({ 'content-type': 'application/json' });
      expect(lines[1].seq).toBeGreaterThan(lines[0].seq);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
