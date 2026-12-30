/**
 * lib/model-server.ts, the one way Helios calls the AI model server, against
 * real local servers. Names are answered by a resolver the test hands in, so
 * nothing outside this machine is looked up or contacted. The address that is
 * not allowed is written `::a9fe:a9fe` here: the same rule, and no network
 * carries it.
 */
import { afterAll, afterEach, describe, expect, it, jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';
import { LlmEndpointError, type HostResolver } from '../lib/llm-endpoint.js';
import { ModelServerError, callModelServer } from '../lib/model-server.js';

const NOT_ALLOWED = { address: '::a9fe:a9fe', family: 6 };
const LOOPBACK = { address: '127.0.0.1', family: 4 };

const running: net.Server[] = [];
async function listen(server: net.Server, host = '127.0.0.1'): Promise<number> {
  running.push(server);
  await new Promise<void>((done, failed) => server.once('error', failed).listen(0, host, done));
  return (server.address() as AddressInfo).port;
}
interface Seen { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }
/** A model server that records what it is asked and answers with `reply`. */
async function modelServer(reply: (res: http.ServerResponse) => void = (res) => res.end('{"model":"m"}')) {
  const seen: Seen[] = [];
  const port = await listen(http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      reply(res);
    });
  }));
  return { port, seen };
}
/** A resolver that answers each lookup with the next list, and says how often it was asked. */
function names(...answers: Array<Array<{ address: string; family: number }>>): { resolve: HostResolver; asked: string[] } {
  const asked: string[] = [];
  return { asked, resolve: async (host) => { asked.push(host); return answers[Math.min(asked.length, answers.length) - 1]; } };
}
const get = { method: 'GET' } as const;
const caught = (call: Promise<unknown>): Promise<any> => call.then(() => { throw new Error('it was answered'); }, (e) => e);

afterEach(async () => {
  for (const server of running.splice(0)) {
    if (server instanceof http.Server || server instanceof https.Server) server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

describe('a call to the model server', () => {
  it('sends the key and the body, and returns any answer with its status', async () => {
    const server = await modelServer((res) => { res.statusCode = 418; res.end('text'); });
    const reply = await callModelServer(`http://127.0.0.1:${server.port}/v1/chat/completions`, { method: 'POST', bearer: 'key\n', json: { a: 'é' } });
    expect(reply).toEqual({ status: 418, ok: false, text: 'text' });
    expect(server.seen).toEqual([expect.objectContaining({ method: 'POST', url: '/v1/chat/completions', body: '{"a":"é"}' })]);
    expect(server.seen[0].headers).toMatchObject({ authorization: 'Bearer key', 'content-type': 'application/json', 'content-length': '10', 'accept-encoding': 'identity' });
  });

  it('an answer sent in pieces is returned whole', async () => {
    const server = await modelServer((res) => {
      const text = Buffer.from('{"model":"é"}');
      res.write(text.subarray(0, 11)); // in the middle of a character
      setTimeout(() => { res.write(text.subarray(11)); setTimeout(() => res.end(), 20); }, 20);
    });
    expect((await callModelServer(`http://127.0.0.1:${server.port}/v1`, get)).text).toBe('{"model":"é"}');
  });

  it('a key that cannot be sent is said', async () => {
    const error = await caught(callModelServer('http://127.0.0.1:1234/v1', { ...get, bearer: 'one\ntwo' }));
    expect(error).toBeInstanceOf(ModelServerError);
    expect(error.message).toMatch(/API key/);
  });
});

describe('the address is checked when Helios connects', () => {
  it('connects to the address the name resolved to, and keeps the name in the request', async () => {
    const server = await modelServer();
    const { resolve, asked } = names([LOOPBACK]);
    expect((await callModelServer(`http://models.example.test:${server.port}/v1`, get, { resolve })).ok).toBe(true);
    expect(asked).toEqual(['models.example.test']);
    expect(server.seen[0].headers.host).toBe(`models.example.test:${server.port}`);
  });

  it.each([
    ['only that address', [NOT_ALLOWED]],
    ['several, the last not allowed', [LOOPBACK, NOT_ALLOWED]],
    ['several, the first not allowed', [NOT_ALLOWED, LOOPBACK]],
  ])('a name that resolves to an address that is not allowed is refused: %s', async (_case, addresses) => {
    const server = await modelServer();
    const error = await caught(callModelServer(`http://models.example.test:${server.port}/v1`, get, { resolve: names(addresses).resolve }));
    expect(error).toBeInstanceOf(LlmEndpointError);
    expect(error.message).toMatch(/^models\.example\.test resolves to an address that is not allowed\./);
    expect(server.seen).toEqual([]);
  });

  it('a name that changes between lookups: one lookup for each call, checked, and used for that call', async () => {
    const server = await modelServer();
    const { resolve, asked } = names([LOOPBACK], [NOT_ALLOWED], [LOOPBACK]);
    const call = () => callModelServer(`http://models.example.test:${server.port}/v1`, get, { resolve });
    expect((await call()).ok).toBe(true);
    expect(asked).toHaveLength(1);
    expect(await caught(call())).toBeInstanceOf(LlmEndpointError);
    expect(asked).toHaveLength(2);
    expect((await call()).ok).toBe(true);
    expect([asked.length, server.seen.length]).toEqual([3, 2]);
  });

  it('an address written as an IP is checked without a lookup', async () => {
    const { resolve, asked } = names([LOOPBACK]);
    for (const host of ['[::a9fe:a9fe]', '[::169.254.169.254]', 'metadata.google.internal.']) {
      expect(await caught(callModelServer(`http://${host}/v1`, get, { resolve }))).toBeInstanceOf(LlmEndpointError);
    }
    expect(asked).toEqual([]);
  });

  it('it is the address that was looked up that is connected to', async () => {
    const port = await listen(http.createServer((_req, res) => res.end('{}')), '127.0.0.2');
    const { resolve } = names([{ address: '127.0.0.2', family: 4 }]);
    expect((await callModelServer(`http://localhost:${port}/v1`, get, { resolve })).ok).toBe(true);
  });
});

describe('redirects are not followed', () => {
  it.each([
    ['another address that is allowed', (port: number) => `http://127.0.0.1:${port}/v1`, (port: number) => `It points to http://127.0.0.1:${port}.`],
    ['an address that is not allowed', () => 'http://[::a9fe:a9fe]/x', () => 'It points to an address Helios does not use for a model server.'],
    ['a name that is not allowed', () => 'http://metadata.google.internal/x', () => 'It points to an address Helios does not use for a model server.'],
    ['another path', () => '/elsewhere', () => 'Check the path in the address'],
    ['something that is not an address', () => 'http://[', () => 'Check the path in the address'],
  ])('to %s', async (_case, location, says) => {
    const other = await modelServer();
    for (const status of [301, 302, 307, 308]) {
      const server = await modelServer((res) => { res.writeHead(status, { location: location(other.port) }); res.end('moved'); });
      const error = await caught(callModelServer(`http://127.0.0.1:${server.port}/v1`, { method: 'POST', json: {} }));
      expect(error).toBeInstanceOf(ModelServerError);
      expect(error.reason).toBe('redirect');
      expect(error.message).toContain('Helios does not follow redirects.');
      expect(error.message).toContain(says(other.port));
      if (says(0).includes('does not use')) expect(error.message).not.toMatch(/a9fe|metadata|enter that address/);
      expect(server.seen).toHaveLength(1);
    }
    expect(other.seen).toEqual([]);
  });
});

describe('no answer', () => {
  it('nothing listens there: the message says where the address must be reachable from', async () => {
    const { port } = await modelServer();
    await new Promise((done) => running.splice(0)[0].close(done));
    const error = await caught(callModelServer(`http://127.0.0.1:${port}/v1`, get));
    expect([error.reason, error.message]).toEqual(['unreachable', expect.stringContaining(`could not reach http://127.0.0.1:${port}`)]);
    expect(error.message).toContain('reachable from the server Helios runs on');
  });

  it.each<[string, HostResolver]>([
    ['a name that does not resolve', async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); }],
    ['a name with no address', async () => []],
  ])('%s', async (_case, resolve) => {
    expect((await caught(callModelServer('http://gone.example.test/v1', get, { resolve }))).reason).toBe('unreachable');
  });

  it('a lookup that hangs ends at the time allowed to connect', async () => {
    const error = await caught(callModelServer('http://slow.example.test/v1', get, { resolve: () => new Promise(() => {}), connectTimeoutMs: 50 }));
    expect(error.reason).toBe('unreachable');
  });

  it('a secure connection that is never completed ends at the time allowed to connect', async () => {
    const sockets: net.Socket[] = [];
    const port = await listen(net.createServer((socket) => { sockets.push(socket.on('error', () => {})); }));
    const error = await caught(callModelServer(`https://127.0.0.1:${port}/v1`, get, { connectTimeoutMs: 100 }));
    expect(error.reason).toBe('unreachable');
    for (const socket of sockets) socket.destroy();
  });

  it.each<[string, (res: http.ServerResponse) => void]>([
    ['before it answers', () => {}],
    ['in the middle of its answer', (res) => res.write('{')],
  ])('a server that goes quiet %s ends at the time allowed', async (_case, reply) => {
    const server = await modelServer(reply);
    const error = await caught(callModelServer(`http://127.0.0.1:${server.port}/v1`, get, { idleTimeoutMs: 100 }));
    expect([error.reason, error.message]).toEqual(['timeout', expect.stringContaining('took too long to answer')]);
  });

  it('a slow answer that keeps coming is waited for', async () => {
    const server = await modelServer((res) => {
      let sent = 0;
      const timer = setInterval(() => { res.write('.'); if (++sent === 8) { clearInterval(timer); res.end(); } }, 50);
    });
    expect((await callModelServer(`http://127.0.0.1:${server.port}/v1`, get, { idleTimeoutMs: 250, connectTimeoutMs: 200 })).text).toBe('........');
  });

  it.each<[string, (res: http.ServerResponse) => void]>([
    ['hangs up without answering', (res) => res.socket?.destroy()],
    ['hangs up in the middle', (res) => { res.writeHead(200, { 'content-length': '10' }); res.write('{'); setTimeout(() => res.socket?.destroy(), 20); }],
    ['switches protocol', (res) => { res.writeHead(101, { connection: 'upgrade', upgrade: 'x' }); res.end(); }],
  ])('a server that %s', async (_case, reply) => {
    const server = await modelServer(reply);
    expect((await caught(callModelServer(`http://127.0.0.1:${server.port}/v1`, get))).reason).toBe('unreachable');
  });
});

describe('an answer Helios cannot use', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  /** Resolves when the server's side of the connection is closed. */
  const closed = (res: http.ServerResponse) => new Promise<void>((done) => { res.on('close', done); });

  it.each<[string, (res: http.ServerResponse) => void]>([
    ['said in its length', (res) => { res.writeHead(200, { 'content-length': '5000' }); res.write('.'); }],
    ['sent without an end', (res) => { const timer = setInterval(() => res.write('.'.repeat(400)), 5); res.on('close', () => clearInterval(timer)); }],
    ['of an error', (res) => { res.statusCode = 500; res.write('.'.repeat(1001)); }],
  ])('larger than the limit, %s: it stops reading, closes the connection and says so', async (_case, reply) => {
    let gone: Promise<void> | undefined;
    const server = await modelServer((res) => { gone = closed(res); reply(res); });
    const error = await caught(callModelServer(`http://127.0.0.1:${server.port}/v1`, get, { maxReplyBytes: 1000 }));
    expect(error).toBeInstanceOf(ModelServerError);
    expect([error.reason, error.message]).toEqual(['too_large', expect.stringContaining('Helios stopped reading')]);
    await gone;
  });

  it('exactly at the limit is returned', async () => {
    const server = await modelServer((res) => res.end('.'.repeat(1000)));
    expect((await callModelServer(`http://127.0.0.1:${server.port}/v1`, get, { maxReplyBytes: 1000 })).text).toHaveLength(1000);
  });

  it('the limit is 32 MB when none is given', async () => {
    const server = await modelServer((res) => { res.writeHead(200, { 'content-length': String(32 * 1024 * 1024 + 1) }); res.write('.'); });
    const error = await caught(callModelServer(`http://127.0.0.1:${server.port}/v1`, get, { idleTimeoutMs: 500 }));
    expect([error.reason, error.message]).toEqual(['too_large', expect.stringContaining('larger than 32 MB')]);
  });

  it.each(['gzip', 'br', 'identity, GZIP', 'something'])('compressed although plain was asked for (%s) is said', async (encoding) => {
    const server = await modelServer((res) => { res.setHeader('content-encoding', encoding); res.end('{}'); });
    const error = await caught(callModelServer(`http://127.0.0.1:${server.port}/v1`, get));
    expect([error.reason, error.message]).toEqual(['compressed', expect.stringMatching(/compressed its answer.*Turn compression off/)]);
    expect(error.message).not.toContain('something');
  });

  it('an error status is told as that error, compressed or not; identity is plain', async () => {
    const server = await modelServer((res) => { res.statusCode = 401; res.setHeader('content-encoding', 'gzip'); res.end('x'); });
    expect((await callModelServer(`http://127.0.0.1:${server.port}/v1`, get)).status).toBe(401);
    const plain = await modelServer((res) => { res.setHeader('content-encoding', 'Identity'); res.end('{}'); });
    expect((await callModelServer(`http://127.0.0.1:${plain.port}/v1`, get)).text).toBe('{}');
  });

  it('that cannot be turned into text fails the call', async () => {
    const server = await modelServer();
    jest.spyOn(TextDecoder.prototype, 'decode').mockImplementation(() => { throw new RangeError('their words'); });
    const error = await caught(callModelServer(`http://127.0.0.1:${server.port}/v1`, get));
    expect(error).toBeInstanceOf(ModelServerError);
    expect([error.reason, error.message]).toEqual(['unreadable', expect.stringContaining('could not read the answer')]);
  });

  it.each(['its head', 'a piece of its body'])('a failure while handling %s fails the call', async (part) => {
    const server = await modelServer();
    const boom = () => { throw new Error('their words'); };
    const emit = http.ClientRequest.prototype.emit;
    jest.spyOn(http.ClientRequest.prototype, 'emit').mockImplementation(function (this: http.ClientRequest, event: any, ...rest: any[]) {
      if (event === 'response' && part === 'its head') Object.defineProperty(rest[0], 'headers', { get: boom });
      const answered = emit.call(this, event, ...rest);
      if (event === 'response' && part !== 'its head') rest[0].emit('data', Object.defineProperty({}, 'length', { get: boom }));
      return answered;
    } as any);
    const error = await caught(callModelServer(`http://127.0.0.1:${server.port}/v1`, get));
    expect(error).toBeInstanceOf(ModelServerError);
    expect(error.reason).toBe('unreadable');
  });

  it.each([['an error', new Error('their words')], ['nothing', undefined], ['null', null]])('a failure (%s) while the connection takes the addresses fails the call', async (_what, thrown) => {
    const server = await modelServer();
    const emit = net.Socket.prototype.emit;
    jest.spyOn(net.Socket.prototype, 'emit').mockImplementation(function (this: net.Socket, event: any, ...rest: any[]) {
      if (event === 'lookup') throw thrown;
      return emit.call(this, event, ...rest);
    } as any);
    const error = await caught(callModelServer(`http://models.example.test:${server.port}/v1`, get, { resolve: names([LOOPBACK]).resolve }));
    expect(error).toBeInstanceOf(ModelServerError);
    expect(server.seen).toEqual([]);
  });
});

describe('https', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helios-model-server-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [keyFile, certFile] = [path.join(dir, 'k.pem'), path.join(dir, 'c.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
    '-subj', '/CN=models.example.test', '-addext', 'subjectAltName=DNS:models.example.test,DNS:localhost,IP:127.0.0.1', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
  const cert = fs.readFileSync(certFile, 'utf8');
  async function secureServer() {
    const asked: unknown[] = [];
    const port = await listen(https.createServer({ key: fs.readFileSync(keyFile), cert }, (req, res) => {
      asked.push((req.socket as TLSSocket & { servername?: string | false }).servername);
      res.end('{}');
    }).on('tlsClientError', () => {}));
    return { port, asked };
  }

  it('the name, not the address it resolved to, is asked for and checked against the certificate', async () => {
    const server = await secureServer();
    const { resolve } = names([LOOPBACK]);
    expect((await callModelServer(`https://models.example.test:${server.port}/v1`, get, { resolve, ca: cert })).ok).toBe(true);
    expect(server.asked).toEqual(['models.example.test']);
    expect((await caught(callModelServer(`https://other.example.test:${server.port}/v1`, get, { resolve, ca: cert }))).reason).toBe('secure_connection');
    expect(server.asked).toHaveLength(1);
  });

  it('a loopback address over https', async () => {
    const server = await secureServer();
    expect((await callModelServer(`https://127.0.0.1:${server.port}/v1`, get, { ca: cert })).ok).toBe(true);
  });

  it('a name that resolves to an address that is not allowed is refused', async () => {
    const server = await secureServer();
    const error = await caught(callModelServer(`https://models.example.test:${server.port}/v1`, get, { resolve: names([LOOPBACK, NOT_ALLOWED]).resolve, ca: cert }));
    expect(error).toBeInstanceOf(LlmEndpointError);
    expect(server.asked).toEqual([]);
  });

  it('a certificate that is not trusted, and a server that speaks plain http, are said', async () => {
    const secure = await secureServer();
    const plain = await modelServer();
    for (const port of [secure.port, plain.port]) {
      const error = await caught(callModelServer(`https://127.0.0.1:${port}/v1`, get));
      expect([error.reason, error.message]).toEqual(['secure_connection', expect.stringContaining('could not make a secure connection')]);
    }
  });
});
