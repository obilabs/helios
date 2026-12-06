/**
 * Who may open the bulk-operations socket.
 *
 * A signed-in admin's browser holds a session cookie, not an access token, so a
 * gateway that accepted only `auth.token` refused every browser and live
 * progress never connected. The handshake now accepts the session cookie, and
 * only with the CSRF token echoed: a WebSocket handshake is not covered by CORS.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import jwt from 'jsonwebtoken';

const getSession = jest.fn<(...args: any[]) => Promise<any>>();
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>();

jest.unstable_mockModule('../lib/auth.js', () => ({ auth: { api: { getSession } } }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.unstable_mockModule('../services/bulk-operations.service.js', () => ({ bulkOperationsService: {} }));

/** Stands in for socket.io's Server: keeps the middleware the gateway registers. */
let handshakeMiddleware: ((socket: any, next: (err?: Error) => void) => Promise<void>) | undefined;
jest.unstable_mockModule('socket.io', () => ({
  Server: class {
    use(fn: any) { handshakeMiddleware = fn; }
    on() { /* connection handler not exercised here */ }
  },
}));

const { authenticateSocketHandshake } = await import('../middleware/socket-auth.js');
const { BulkOperationsGateway } = await import('../websocket/bulk-operations.gateway.js');
const { getJwtSecret } = await import('../config/secrets.js');
const { clearPasswordChangeCacheForTests } = await import('../lib/password-change-required.js');
const { clearRequestAccessCacheForTests } = await import('../lib/session-gate.js');

const ORG = 'org-1';
const CSRF = 'a'.repeat(64);
const SESSION = {
  session: { id: 's-1' },
  user: { id: 'u-admin', email: 'admin@corp.test', role: 'admin', organizationId: ORG },
};
/** The cookie header a browser sends on an https install (`__Secure-` prefix). */
const cookies = (csrf = CSRF) => `__Secure-helios.session_token=opaque; helios_csrf=${csrf}`;

let mustChange: boolean;
/** The person's account state, as the per-request gate reads it. */
let personState: Record<string, unknown>;
let lookupFails: boolean;

beforeEach(() => {
  getSession.mockReset();
  getSession.mockResolvedValue(SESSION);
  mustChange = false;
  personState = {};
  lookupFails = false;
  clearPasswordChangeCacheForTests();
  clearRequestAccessCacheForTests();
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('must_change_password')) {
      if (lookupFails) throw new Error('database unavailable');
      return { rows: [{ must_change_password: mustChange, ...personState }] };
    }
    if (text.includes('FROM organization_users')) {
      return { rows: [{ id: 'u-token', email: 'token@corp.test', organization_id: ORG, role: 'admin' }] };
    }
    return { rows: [] };
  });
});

describe('authenticateSocketHandshake', () => {
  it('accepts the browser session cookie when the CSRF token is echoed', async () => {
    const user = await authenticateSocketHandshake({ auth: { token: '', csrfToken: CSRF }, headers: { cookie: cookies() } });
    expect(user).toEqual({ id: 'u-admin', email: 'admin@corp.test', organizationId: ORG, role: 'admin' });
    // The session is read from the handshake's own headers.
    const sent = getSession.mock.calls[0][0].headers as Headers;
    expect(sent.get('cookie')).toBe(cookies());
  });

  it('refuses the session cookie without the CSRF token, and does not read the session', async () => {
    expect(await authenticateSocketHandshake({ auth: { token: '' }, headers: { cookie: cookies() } })).toBeNull();
    expect(await authenticateSocketHandshake({ auth: {}, headers: { cookie: cookies() } })).toBeNull();
    expect(await authenticateSocketHandshake({ headers: { cookie: cookies() } })).toBeNull();
    expect(getSession).not.toHaveBeenCalled();
  });

  it('refuses a CSRF token that does not match the cookie', async () => {
    const user = await authenticateSocketHandshake({ auth: { csrfToken: 'b'.repeat(64) }, headers: { cookie: cookies() } });
    expect(user).toBeNull();
    expect(getSession).not.toHaveBeenCalled();
  });

  it('refuses when there is no CSRF cookie at all, whatever the handshake claims', async () => {
    const user = await authenticateSocketHandshake({
      auth: { csrfToken: CSRF },
      headers: { cookie: '__Secure-helios.session_token=opaque' },
    });
    expect(user).toBeNull();
  });

  it('refuses when the cookie carries no valid session', async () => {
    getSession.mockResolvedValue(null);
    const user = await authenticateSocketHandshake({ auth: { csrfToken: CSRF }, headers: { cookie: cookies() } });
    expect(user).toBeNull();
  });

  it('refuses a person who must still choose their own password', async () => {
    mustChange = true;
    const user = await authenticateSocketHandshake({ auth: { csrfToken: CSRF }, headers: { cookie: cookies() } });
    expect(user).toBeNull();
  });

  it.each([
    ['suspended', { is_active: false, status: 'suspended', deleted_at: null }],
    ['deleted', { is_active: false, status: 'deleted', deleted_at: new Date() }],
    ['blocked', { is_active: true, status: 'blocked', deleted_at: null }],
  ])('refuses a %s person who still holds a valid cookie and CSRF token', async (_label, state) => {
    personState = state;
    const user = await authenticateSocketHandshake({ auth: { csrfToken: CSRF }, headers: { cookie: cookies() } });
    expect(user).toBeNull();
  });

  it('refuses when the account state cannot be read', async () => {
    lookupFails = true;
    const user = await authenticateSocketHandshake({ auth: { csrfToken: CSRF }, headers: { cookie: cookies() } });
    expect(user).toBeNull();
  });

  it('still accepts an access token, without consulting the session', async () => {
    const token = jwt.sign({ userId: 'u-token', organizationId: ORG, type: 'access' }, getJwtSecret(), { expiresIn: '5m' });
    const user = await authenticateSocketHandshake({ auth: { token }, headers: {} });
    expect(user).toEqual({ id: 'u-token', email: 'token@corp.test', organizationId: ORG, role: 'admin' });
    expect(getSession).not.toHaveBeenCalled();
  });

  it('refuses a handshake with neither', async () => {
    expect(await authenticateSocketHandshake({ auth: { token: '' }, headers: {} })).toBeNull();
  });
});

describe('bulk operations gateway', () => {
  function connect(handshake: { auth: Record<string, unknown>; headers: Record<string, string> }) {
    new BulkOperationsGateway({} as any);
    const socket: any = { handshake, data: {} };
    const next = jest.fn<(err?: Error) => void>();
    return handshakeMiddleware!(socket, next).then(() => ({ socket, next }));
  }

  it('lets a signed-in browser connect with no access token', async () => {
    const { socket, next } = await connect({ auth: { token: '', csrfToken: CSRF }, headers: { cookie: cookies() } });
    expect(next).toHaveBeenCalledWith();
    expect(socket.data.user).toMatchObject({ id: 'u-admin', organizationId: ORG });
  });

  it('refuses a signed-in person who is not an administrator', async () => {
    getSession.mockResolvedValue({ ...SESSION, user: { ...SESSION.user, id: 'u-staff', role: 'user' } });
    const { socket, next } = await connect({ auth: { token: '', csrfToken: CSRF }, headers: { cookie: cookies() } });
    expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
    expect((next.mock.calls[0][0] as Error).message).toBe('Authentication failed');
    expect(socket.data.user).toBeUndefined();
  });

  it('refuses a connection that is not signed in', async () => {
    getSession.mockResolvedValue(null);
    const { socket, next } = await connect({ auth: { token: '', csrfToken: CSRF }, headers: { cookie: cookies() } });
    expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(socket.data.user).toBeUndefined();
  });
});
