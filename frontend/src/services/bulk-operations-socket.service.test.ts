/**
 * The bulk-operations socket must reach the server's default namespace over the
 * `/socket.io/` transport path.
 *
 * The client used to be given `wss://host/socket.io/` as its URL. Socket.IO
 * reads a URL's path as a namespace name, so it asked for a namespace called
 * "/socket.io/", the server refused ("Invalid namespace") and live progress
 * never connected. The real client library is used here (never opening a
 * connection) so the test reads what the library would actually request.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Socket } from 'socket.io-client';

const created: Socket[] = [];

vi.mock('socket.io-client', async (importOriginal) => {
  const real = await importOriginal<typeof import('socket.io-client')>();
  const io = (...args: unknown[]) => {
    const [first, second] = args as [unknown, Record<string, unknown> | undefined];
    const opts = { ...(typeof first === 'string' ? second : (first as Record<string, unknown>)), autoConnect: false };
    const socket = typeof first === 'string' ? real.io(first, opts) : real.io(opts);
    created.push(socket);
    return socket;
  };
  return { ...real, io };
});

const PAGE = { protocol: 'https:', host: 'helios.example.test', hostname: 'helios.example.test', port: '' };

beforeEach(() => {
  created.length = 0;
  vi.stubGlobal('location', PAGE);
  vi.stubGlobal('window', { location: PAGE });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('bulk operations socket', () => {
  it('asks for the default namespace on the /socket.io/ path of the page origin', async () => {
    const { bulkOperationsSocket } = await import('./bulk-operations-socket.service');
    void bulkOperationsSocket.connect('');

    expect(created).toHaveLength(1);
    const socket = created[0] as Socket & { nsp: string; io: { uri: string } };
    expect(socket.nsp).toBe('/');
    expect(socket.io.opts.path).toBe('/socket.io/');
    expect(socket.io.uri).toBe('https://helios.example.test');
  });
});

describe('bulk operations socket handshake', () => {
  const CSRF = 'c'.repeat(64);

  it('echoes the CSRF cookie, so the server can accept the session cookie the browser attaches', async () => {
    vi.stubGlobal('document', { cookie: `theme=dark; helios_csrf=${CSRF}` });
    vi.stubGlobal('localStorage', { getItem: () => null });
    const { bulkOperationsSocket } = await import('./bulk-operations-socket.service');
    void bulkOperationsSocket.connect();

    const socket = created[0] as Socket & { auth: (cb: (data: object) => void) => void };
    const sent = await new Promise<object>((resolve) => socket.auth(resolve));
    expect(sent).toEqual({ token: '', csrfToken: CSRF });
    expect(socket.io.opts.withCredentials).toBe(true);
  });

  it('sends the access token a first-run setup stored, when there is one', async () => {
    vi.stubGlobal('document', { cookie: '' });
    vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'helios_token' ? 'stored-access-token' : null) });
    const { bulkOperationsSocket } = await import('./bulk-operations-socket.service');
    void bulkOperationsSocket.connect();

    const socket = created[0] as Socket & { auth: (cb: (data: object) => void) => void };
    const sent = await new Promise<object>((resolve) => socket.auth(resolve));
    expect(sent).toEqual({ token: 'stored-access-token', csrfToken: '' });
  });
});

describe('socketOrigin', () => {
  it('is the page origin (undefined) when no API URL is configured', async () => {
    const { socketOrigin } = await import('../config/api');
    expect(socketOrigin('')).toBeUndefined();
  });

  it('is the API origin only, never a path the client would read as a namespace', async () => {
    const { socketOrigin, SOCKET_PATH } = await import('../config/api');
    expect(socketOrigin('http://localhost:3001')).toBe('http://localhost:3001');
    expect(socketOrigin('https://api.example.test/helios')).toBe('https://api.example.test');
    expect(SOCKET_PATH).toBe('/socket.io/');
  });
});
