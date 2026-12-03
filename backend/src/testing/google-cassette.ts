/**
 * Google API cassettes: every call of a scripted run, in order.
 * =====================================================================
 *
 * The per-endpoint fixtures in `google-replay.ts` keep one file per kind of
 * call, so a call made twice (a user list before and after an Add User) keeps
 * only the last answer. A scripted browser test needs the whole conversation in
 * order. A cassette is that conversation.
 *
 *   RECORD  (`HELIOS_GOOGLE_CASSETTE_RECORD_DIR=<dir>`): every Google API call
 *           (proxy and googleapis SDK) is appended, raw, to
 *           `<dir>/<run>.jsonl` with a sequence number and a timestamp. Raw
 *           files hold real tenant data: they stay on the machine that
 *           recorded them and are anonymised offline
 *           (`scripts/anonymize-cassette.ts`) before anything is committed.
 *   REPLAY  (`HELIOS_GOOGLE_CASSETTE_DIR=<dir>`): answers come from an
 *           anonymised cassette in that directory, chosen by name through
 *           the test-only route in `routes/test-cassette.routes.ts`. Calls
 *           are matched by method, host, path and query; repeated calls get
 *           the recorded answers in order, and the last answer repeats once a
 *           queue runs out. Reads (GET) are answered by the state of the run:
 *           the last recording made before the next write not yet made. A call with no recording gets a 404-shaped Google
 *           error and is counted as a miss, so a test can fail on misses
 *           instead of passing silently.
 *
 * With neither variable set this module does nothing.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface CassetteEntry {
  seq: number;
  /** ISO time the call was made (used to split a run into per-test cassettes). */
  t: string;
  method: string;
  host: string;
  path: string;
  query: Record<string, string> | null;
  body: unknown;
  status: number;
  headers: Record<string, string>;
  data: unknown;
}

export interface Cassette {
  name: string;
  entries: CassetteEntry[];
}

export type CassetteMode = 'off' | 'record' | 'replay';

const state = {
  seq: 0,
  runFile: '',
  loaded: null as Cassette | null,
  queues: new Map<string, CassetteEntry[]>(),
  byPath: new Map<string, CassetteEntry[]>(),
  served: new Map<string, number>(),
  misses: [] as string[],
  /** Seq of the last write answered; reads are answered relative to it. */
  cursor: 0,
  /** Seqs of all recorded writes, ascending. */
  writes: [] as number[],
};

export function cassetteMode(): CassetteMode {
  if (process.env['HELIOS_GOOGLE_CASSETTE_RECORD_DIR']) return 'record';
  if (process.env['HELIOS_GOOGLE_CASSETTE_DIR']) return 'replay';
  return 'off';
}

// Query values that change on every run (report windows, cache busters) are
// left out of the match key.
const VOLATILE_QUERY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function stripSlash(p: string): string {
  return p.startsWith('/') ? p.slice(1) : p;
}

export function cassetteKey(
  method: string,
  host: string,
  path: string,
  query: Record<string, unknown> | null | undefined,
): string {
  const q = Object.entries(query ?? {})
    .filter(([, v]) => !(typeof v === 'string' && VOLATILE_QUERY.test(v)))
    .map(([k, v]) => `${k}=${String(v)}`)
    .sort()
    .join('&');
  return `${method.toUpperCase()} ${host}/${stripSlash(path)}${q ? `?${q}` : ''}`;
}

function pathKey(method: string, host: string, path: string): string {
  return `${method.toUpperCase()} ${host}/${stripSlash(path)}`;
}

/** Keep only headers a replay needs; never auth or cookies. */
function keptHeaders(h: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h ?? {})) {
    if (/^(content-type|location)$/i.test(k)) out[k.toLowerCase()] = String(v);
  }
  return out;
}

// ---------------------------------------------------------------- record ---

export function recordCassetteEntry(e: {
  method: string;
  host: string;
  path: string;
  query?: Record<string, unknown> | null;
  body?: unknown;
  status: number;
  headers?: Record<string, string>;
  data: unknown;
}): void {
  const dir = process.env['HELIOS_GOOGLE_CASSETTE_RECORD_DIR'];
  if (!dir) return;
  try {
    if (!state.runFile) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const run = process.env['HELIOS_GOOGLE_CASSETTE_RUN'] || new Date().toISOString().replace(/[:.]/g, '-');
      state.runFile = join(dir, `${run}.jsonl`);
    }
    const entry: CassetteEntry = {
      seq: ++state.seq,
      t: new Date().toISOString(),
      method: e.method.toUpperCase(),
      host: e.host,
      path: stripSlash(e.path),
      query: e.query ? Object.fromEntries(Object.entries(e.query).map(([k, v]) => [k, String(v)])) : null,
      body: e.body ?? null,
      status: e.status,
      headers: keptHeaders(e.headers),
      data: e.data ?? null,
    };
    appendFileSync(state.runFile, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    // Recording must never break the live request path.
    // eslint-disable-next-line no-console
    console.warn(`[google-cassette] could not record: ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------- replay ---

/** Load a cassette by name from HELIOS_GOOGLE_CASSETTE_DIR and reset the queues. */
export function loadCassette(name: string): { entries: number } {
  const dir = process.env['HELIOS_GOOGLE_CASSETTE_DIR'];
  if (!dir) throw new Error('HELIOS_GOOGLE_CASSETTE_DIR is not set');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error('invalid cassette name');
  const file = join(dir, `${name}.json`);
  if (!existsSync(file)) throw new Error(`cassette not found: ${name}`);
  const cassette = JSON.parse(readFileSync(file, 'utf8')) as Cassette;
  useCassette(cassette);
  return { entries: cassette.entries.length };
}

/** Activate a cassette already in memory (tests). */
export function useCassette(cassette: Cassette): void {
  state.loaded = cassette;
  state.queues.clear();
  state.byPath.clear();
  state.served.clear();
  state.misses = [];
  state.cursor = 0;
  state.writes = cassette.entries.filter((e) => e.method !== 'GET').map((e) => e.seq).sort((a, b) => a - b);
  for (const e of [...cassette.entries].sort((a, b) => a.seq - b.seq)) {
    const k = cassetteKey(e.method, e.host, e.path, e.query);
    if (!state.queues.has(k)) state.queues.set(k, []);
    state.queues.get(k)!.push(e);
    const pk = pathKey(e.method, e.host, e.path);
    if (!state.byPath.has(pk)) state.byPath.set(pk, []);
    state.byPath.get(pk)!.push(e);
  }
}

export function resetCassette(): void {
  state.loaded = null;
  state.queues.clear();
  state.byPath.clear();
  state.served.clear();
  state.misses = [];
  state.cursor = 0;
  state.writes = [];
}

export function cassetteStatus(): { name: string | null; entries: number; misses: string[] } {
  return { name: state.loaded?.name ?? null, entries: state.loaded?.entries.length ?? 0, misses: [...state.misses] };
}

function nextFrom(key: string, list: CassetteEntry[]): CassetteEntry {
  const n = state.served.get(key) ?? 0;
  state.served.set(key, n + 1);
  return list[Math.min(n, list.length - 1)];
}

/**
 * Reads follow the run's state rather than a plain count, because a test may
 * load a page more or fewer times than the recorded run did, while writes
 * happen in the same order. Between two writes, the reads recorded in that
 * window are answered in order (so Google's lag after a write is kept), and the
 * last one repeats if the test reads more often. If the recorded run made no
 * such read in the window, the latest earlier recording is used.
 */
function readFor(key: string, list: CassetteEntry[]): CassetteEntry {
  const nextWrite = state.writes.find((w) => w > state.cursor) ?? Number.POSITIVE_INFINITY;
  const inWindow = list.filter((e) => e.seq > state.cursor && e.seq < nextWrite);
  if (inWindow.length) {
    const k = `${key}@${state.cursor}`;
    const n = state.served.get(k) ?? 0;
    state.served.set(k, n + 1);
    return inWindow[Math.min(n, inWindow.length - 1)];
  }
  const before = list.filter((e) => e.seq < state.cursor);
  return before.length ? before[before.length - 1] : list[0];
}

function answer(key: string, list: CassetteEntry[], method: string): CassetteEntry {
  if (method.toUpperCase() === 'GET') return readFor(key, list);
  const e = nextFrom(key, list);
  state.cursor = Math.max(state.cursor, e.seq);
  return e;
}

/**
 * The recorded answer for a call: exact key (with query) first, then the same
 * method and path with any query. Unknown calls are misses.
 */
export function replayFromCassette(
  method: string,
  host: string,
  path: string,
  query: Record<string, unknown> | null | undefined,
): { status: number; data: unknown; headers: Record<string, string> } {
  const key = cassetteKey(method, host, path, query);
  const exact = state.queues.get(key);
  if (exact?.length) {
    const e = answer(key, exact, method);
    return { status: e.status, data: e.data, headers: e.headers };
  }
  const pk = pathKey(method, host, path);
  const loose = state.byPath.get(pk);
  if (loose?.length) {
    const e = answer(`path:${pk}`, loose, method);
    return { status: e.status, data: e.data, headers: e.headers };
  }
  state.misses.push(key);
  // eslint-disable-next-line no-console
  console.warn(`[google-cassette] no recording for ${key}`);
  return {
    status: 404,
    data: { error: { code: 404, message: `No cassette entry for ${key}`, status: 'NOT_FOUND' } },
    headers: { 'content-type': 'application/json' },
  };
}

/** A synthetic token answer for replay; tokens are never recorded. */
export const CASSETTE_TOKEN = { access_token: 'cassette-access-token', expires_in: 3600, token_type: 'Bearer' };
