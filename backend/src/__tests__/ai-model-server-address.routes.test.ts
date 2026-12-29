/**
 * The assistant's routes and the address of the model server: every route that
 * calls it goes to the address that was checked, follows no redirect, and
 * answers in Helios's own words.
 *
 * The real router and service run against real servers on this machine. The
 * database is a stand-in, and so is the name lookup: nothing outside this
 * machine is looked up or contacted. The address that is not allowed is
 * written `::a9fe:a9fe`: the same rule, and no network carries it.
 */
import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';

const ORG = '00000000-0000-4000-8000-000000000001';
let saved: Record<string, any> | null;
let usage: unknown[][] = [];
let stored: unknown[] | null = null;
jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    query: async (sql: string, params: unknown[] = []) => {
      if (/INSERT INTO ai_usage_log/.test(sql)) usage.push(params);
      if (/INSERT INTO ai_config/.test(sql)) stored = params;
      return { rows: /FROM ai_config/.test(sql) && saved ? [saved] : [], rowCount: 0 };
    },
  },
}));
const logged: unknown[][] = [];
const log = (...line: unknown[]) => { logged.push(line); };
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { info: log, warn: log, error: log, debug: log } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: ORG, organizationId: ORG, permissions: ['admin:full'] };
    next();
  },
}));

/** Text only the model server knows: it must not come back in an error. */
const THEIRS = ['internal', 'detail', '7f3a'].join('-');
type Reply = (res: http.ServerResponse, url: string) => void;
const servers: http.Server[] = [];
async function start(): Promise<{ port: number; seen: string[]; reply: Reply }> {
  const it = { port: 0, seen: [] as string[], reply: (() => {}) as Reply };
  const server = http.createServer((req, res) => { it.seen.push(`${req.method} ${req.url}`); req.resume(); it.reply(res, req.url ?? ''); });
  servers.push(server);
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  it.port = (server.address() as AddressInfo).port;
  return it;
}
const model = await start();
const other = await start();
afterAll(() => { for (const server of servers) { server.closeAllConnections(); server.close(); } });

const works: Reply = (res, url) => res.end(JSON.stringify(url.endsWith('/api/tags')
  ? { models: [{ name: 'qwen3', size: 1 }] }
  : { id: '1', model: 'small', choices: [{ message: { role: 'assistant', content: '', tool_calls: undefined }, finish_reason: 'stop' }] }));

const app = express();
app.use(express.json());
app.use('/ai', (await import('../routes/ai.routes.js')).default);
const row = (primary: string, fallback: string | null = null) => ({
  primary_endpoint_url: primary, primary_model: 'small', fallback_endpoint_url: fallback, fallback_model: fallback && 'small', temperature: '0.5',
  is_enabled: true, requests_per_minute_limit: 1000, tokens_per_day_limit: 100000, mcp_enabled: false, ai_role: 'viewer',
});

/** Every route that calls the model server, asked about `base`, and the text of its answer. */
const CALLS: Array<[string, (base: string) => Promise<{ status: number; text: string }>]> = [
  ['a connection test', (base) => request(app).post('/ai/test-connection').send({ endpoint: base, model: 'small' })],
  ['a tool test', (base) => request(app).post('/ai/test-tools').send({ endpoint: base, model: 'small' })],
  ['the model list of an address', (base) => request(app).get('/ai/models').query({ endpoint: base })],
  ['the model list of the saved address', (base) => { saved = row(base); return request(app).get('/ai/models'); }],
  ['a chat', (base) => { saved = row(base); return request(app).post('/ai/chat').send({ message: 'Hello' }); }],
  ['a chat on the fallback address', (base) => { saved = row(`http://127.0.0.1:${other.port}/down/v1`, base); return request(app).post('/ai/chat').send({ message: 'Hello' }); }],
];

/** What a name resolves to, by name. */
let names: Record<string, Array<{ address: string; family: number }>> = {};
const lookup = jest.spyOn(dns, 'lookup');
beforeEach(() => {
  saved = null;
  stored = null;
  usage = [];
  logged.length = 0;
  names = {};
  model.seen.length = 0;
  other.seen.length = 0;
  model.reply = works;
  other.reply = (res) => { res.statusCode = 500; res.end(THEIRS); };
  lookup.mockImplementation(((host: string, options: any, done: any) => {
    const found = names[host];
    if (!found) return done(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
    return options.all ? done(null, found) : done(null, found[0].address, found[0].family);
  }) as any);
});

describe.each(CALLS)('%s', (name, call) => {
  const chat = name.startsWith('a chat');

  it('a model server on this machine or the local network is called', async () => {
    names['ollama.lan'] = [{ address: '127.0.0.1', family: 4 }];
    for (const base of [`http://127.0.0.1:${model.port}/v1`, `http://ollama.lan:${model.port}/v1`]) {
      model.seen.length = 0;
      expect((await call(base)).status).toBe(200);
      expect(model.seen).toHaveLength(1);
    }
  });

  it('a redirect is not followed, and is said', async () => {
    model.reply = (res) => { res.writeHead(302, { location: `http://127.0.0.1:${other.port}/moved` }); res.end(); };
    const res = await call(`http://127.0.0.1:${model.port}/v1`);
    expect(model.seen).toHaveLength(1);
    expect(other.seen.filter((line) => line.includes('/moved'))).toEqual([]);
    expect(res.text).toContain(chat ? 'an administrator should check the server address in Settings' : 'Helios does not follow redirects');
    if (chat) expect(JSON.stringify(usage)).toContain('Helios does not follow redirects');
  });

  it('a name that resolves to an address that is not allowed is refused, wherever it stands in the list', async () => {
    const [allowed, not] = [{ address: '127.0.0.1', family: 4 }, { address: '::a9fe:a9fe', family: 6 }];
    for (const found of [[not], [allowed, not]]) {
      names['models.example.test'] = found;
      const res = await call(`http://models.example.test:${model.port}/v1`);
      expect(res.status).toBe(chat ? 502 : 400);
      if (!chat) expect(JSON.parse(res.text).error.message).toMatch(/^(The saved address was refused\. )?models\.example\.test resolves to an address that is not allowed/);
    }
    expect(model.seen).toEqual([]);
  });

  it('a server that compresses its answer is said to, not taken for something else', async () => {
    model.reply = (res) => { res.setHeader('content-encoding', 'gzip'); res.end('{}'); };
    const res = await call(`http://127.0.0.1:${model.port}/v1`);
    expect(chat ? JSON.stringify(usage) : res.text).toContain('Turn compression off');
  });

  it('a metadata host name is refused with a trailing dot too, and is not looked up', async () => {
    names['metadata.google.internal.'] = [{ address: '127.0.0.1', family: 4 }];
    const res = await call(`http://metadata.google.internal.:${model.port}/v1`);
    expect(res.status).toBe(chat ? 502 : 400);
    expect([model.seen, lookup.mock.calls]).toEqual([[], []]);
  });

  it('a server that cannot be reached: the message says what to check', async () => {
    const res = await call('http://gone.example.test:1234/v1');
    expect(res.text).toContain(chat ? 'could not reach its model server' : 'Helios could not reach http://gone.example.test:1234.');
    if (!name.includes('test')) expect(res.status).toBe(502);
  });

  it.each<[string, Reply]>([
    ['an error in JSON', (res) => { res.statusCode = 400; res.end(JSON.stringify({ error: { message: THEIRS } })); }],
    ['an error in text', (res) => { res.statusCode = 503; res.end(THEIRS); }],
    ['a refused key', (res) => { res.statusCode = 401; res.end(THEIRS); }],
    ['text', (res) => res.end(THEIRS)],
    ['other JSON', (res) => res.end(JSON.stringify({ models: THEIRS, secret: THEIRS }))],
  ])('the server\'s own words do not come back, nor reach the log: %s', async (_case, reply) => {
    model.reply = reply;
    const res = await call(`http://127.0.0.1:${model.port}/v1`);
    expect(model.seen).toHaveLength(1);
    expect(res.text).not.toContain(THEIRS);
    expect(JSON.stringify([usage, logged])).not.toContain(THEIRS);
  });
});

describe('what a status from the model server means', () => {
  it.each([[401, /refused the API key \(HTTP 401\)/], [404, /no such model/], [429, /Rate limit reached/], [400, /did not accept the request \(HTTP 400\)/], [500, /answered with an error \(HTTP 500\)/]])(
    '%s', async (status, says) => {
      model.reply = (res) => { res.statusCode = status; res.end(THEIRS); };
      const base = `http://127.0.0.1:${model.port}/v1`;
      expect((await request(app).post('/ai/test-connection').send({ endpoint: base, model: 'small' })).body.data)
        .toEqual({ success: false, message: 'Connection failed', error: expect.stringMatching(says) });
      expect((await request(app).post('/ai/test-tools').send({ endpoint: base, model: 'small' })).body.data)
        .toEqual({ supports_tools: false, test_result: 'error', details: expect.stringMatching(says) });
    });

  it('a chat the model server has no room for is 429', async () => {
    model.reply = (res) => { res.statusCode = 429; res.end(); };
    saved = row(`http://127.0.0.1:${model.port}/v1`);
    expect((await request(app).post('/ai/chat').send({ message: 'Hello' })).status).toBe(429);
  });
});

it('the model list: a refused address names the `endpoint` field only when one was sent', async () => {
  const refused = 'http://[::a9fe:a9fe]/v1';
  const given = await request(app).get('/ai/models').query({ endpoint: refused });
  expect([given.status, given.body.error.details.fields[0].field]).toEqual([400, 'endpoint']);
  saved = row(refused);
  const own = await request(app).get('/ai/models');
  expect([own.status, own.body.error]).toEqual([400, { code: 'validation_failed', message: expect.stringMatching(/^The saved address was refused\. This address is not allowed/) }]);
});

describe('saving the settings', () => {
  const save = (body: object) => request(app).put('/ai/config').send({ primary_model: 'small', ...body });
  it.each(['primary_endpoint_url', 'fallback_endpoint_url'])('%s: a name that resolves to an address that is not allowed is refused, and nothing is stored', async (field) => {
    names['ollama.lan'] = [{ address: '192.168.1.20', family: 4 }];
    names['models.example.test'] = [{ address: '192.168.1.20', family: 4 }, { address: '::a9fe:a9fe', family: 6 }];
    const res = await save({ primary_endpoint_url: 'http://ollama.lan:11434', [field]: 'http://models.example.test/v1' });
    expect([res.status, res.body.error]).toEqual([400, {
      code: 'validation_failed', message: expect.stringMatching(/^models\.example\.test resolves to an address that is not allowed/),
      details: { fields: [{ field, message: res.body.error.message }] },
    }]);
    expect(stored).toBeNull();
  });

  it('a server on the local network, and one whose name does not resolve now, are stored', async () => {
    names['ollama.lan'] = [{ address: '192.168.1.20', family: 4 }];
    expect((await save({ primary_endpoint_url: 'http://ollama.lan:11434', fallback_endpoint_url: 'https://gone.example.test/v1' })).status).toBe(200);
    expect(stored).toEqual(expect.arrayContaining(['http://ollama.lan:11434/v1', 'https://gone.example.test/v1']));
  });
});

it('the service calls the model server through callModelServer only', () => {
  const source = fs.readFileSync(new URL('../services/llm-gateway.service.ts', import.meta.url), 'utf8');
  expect(source).not.toMatch(/\bfetch\(|axios|node:https?|from 'https?'/);
  expect(source.match(/callModelServer\(/g)).toHaveLength(4);
});
