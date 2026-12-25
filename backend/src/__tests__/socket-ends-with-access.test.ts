/**
 * An open bulk-operations socket closes when the access it was opened with
 * ends: sign-out, a removed session, suspension, or the loss of the
 * administrator role. The handshake alone is not enough.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const getSession = jest.fn<(...args: any[]) => Promise<any>>();
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>>();

jest.unstable_mockModule('../lib/auth.js', () => ({ auth: { api: { getSession } } }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
const getBulkOperation = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../services/bulk-operations.service.js', () => ({ bulkOperationsService: { getBulkOperation } }));

/** Stands in for socket.io's Server: keeps the handshake and connection handlers. */
let handshake: ((socket: any, next: (err?: Error) => void) => Promise<void>) | undefined;
let onConnection: ((socket: any) => void) | undefined;
jest.unstable_mockModule('socket.io', () => ({
  Server: class {
    use(fn: any) { handshake = fn; }
    on(event: string, fn: any) { if (event === 'connection') onConnection = fn; }
    to(): { emit: () => undefined } { return { emit: () => undefined }; }
  },
}));

const { BulkOperationsGateway } = await import('../websocket/bulk-operations.gateway.js');
const { clearRequestAccessCacheForTests, forgetRequestAccess, endSessions, endOtherSessions, sessionRemoved } =
  await import('../lib/session-gate.js');
const { clearPasswordChangeCacheForTests } = await import('../lib/password-change-required.js');

const ORG = 'org-1';
const CSRF = 'b'.repeat(64);
const SESSION = { session: { id: 's-1' }, user: { id: 'u-admin', email: 'admin@corp.test', role: 'admin', organizationId: ORG } };

let person: Record<string, unknown>;
let gateway: InstanceType<typeof BulkOperationsGateway>;

function fakeSocket(id = 'sock-1') {
  const handlers: Record<string, (...args: any[]) => any> = {};
  return {
    id,
    data: {} as Record<string, any>,
    handshake: { auth: { csrfToken: CSRF }, headers: { cookie: `helios.session_token=opaque; helios_csrf=${CSRF}` } },
    handlers,
    on(event: string, fn: any) { handlers[event] = fn; },
    join: jest.fn(),
    leave: jest.fn(),
    emit: jest.fn(),
    disconnect: jest.fn(function (this: any) { handlers['disconnect']?.(); }),
  };
}

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

async function connect(id?: string) {
  const socket = fakeSocket(id);
  let refused: Error | undefined;
  await handshake!(socket, (err?: Error) => { refused = err; });
  expect(refused).toBeUndefined();
  onConnection!(socket);
  return socket;
}

beforeEach(() => {
  getSession.mockReset();
  getSession.mockResolvedValue(SESSION);
  getBulkOperation.mockReset();
  getBulkOperation.mockResolvedValue({ id: 'op-1', organization_id: ORG, status: 'running', total_items: 2, processed_items: 1, success_count: 1, failure_count: 0 });
  person = { is_active: true, status: 'active', deleted_at: null, must_change_password: false, role: 'admin' };
  clearRequestAccessCacheForTests();
  clearPasswordChangeCacheForTests();
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (text: string) => {
    // The per-request gate (lib/session-gate.ts) reads the account, its
    // person and whether it holds an administrator role.
    if (text.includes('AS account_status')) {
      return { rows: [{
        account_status: person.status === 'active' && person.is_active ? 'active' : 'suspended',
        person_deleted_at: person.deleted_at,
        must_change_password: person.must_change_password,
        permissions: (person.role === 'admin') ? ['admin:full'] : ['ai:write'], is_owner: false,
        is_contact: false,
      }] };
    }
    return { rows: [], rowCount: 0 };
  });
  gateway?.close();
  gateway = new BulkOperationsGateway({} as any);
});

describe('an open socket closes when access ends', () => {
  it('on sign-out (the session is removed)', async () => {
    const socket = await connect();
    getSession.mockResolvedValue(null);
    sessionRemoved('u-admin');
    await settle();
    expect(socket.disconnect).toHaveBeenCalled();
  });

  it('when every session is ended (suspension, deletion, offboarding)', async () => {
    const socket = await connect();
    await endSessions('u-admin');
    await settle();
    expect(socket.disconnect).toHaveBeenCalled();
  });

  it('when the session it rode is ended from another one', async () => {
    const socket = await connect();
    getSession.mockResolvedValue(null);
    await endOtherSessions('u-admin', 'another-session');
    await settle();
    expect(socket.disconnect).toHaveBeenCalled();
  });

  it('on suspension', async () => {
    const socket = await connect();
    person.status = 'suspended';
    forgetRequestAccess('u-admin');
    await settle();
    expect(socket.disconnect).toHaveBeenCalled();
  });

  it('when the administrator role is removed', async () => {
    const socket = await connect();
    person.role = 'user';
    forgetRequestAccess('u-admin');
    await settle();
    expect(socket.disconnect).toHaveBeenCalled();
  });

  it('before answering an event, if the session is gone', async () => {
    const socket = await connect();
    getSession.mockResolvedValue(null);
    await socket.handlers['bulk:status']({ operation_id: 'op-1' });
    expect(socket.disconnect).toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalledWith('bulk:status:response', expect.anything());
  });

  it('on the regular sweep, with no signal', async () => {
    const socket = await connect();
    getSession.mockResolvedValue(null);
    await gateway.recheckAll();
    expect(socket.disconnect).toHaveBeenCalled();
  });
});

describe('a socket whose access is unchanged stays open', () => {
  it('a change that leaves the person allowed does not close it', async () => {
    const socket = await connect();
    forgetRequestAccess('u-admin');
    await settle();
    expect(socket.disconnect).not.toHaveBeenCalled();
    await socket.handlers['bulk:status']({ operation_id: 'op-1' });
    expect(socket.emit).toHaveBeenCalledWith('bulk:status:response', expect.objectContaining({ bulk_operation_id: 'op-1' }));
  });

  it("another person's change does not touch it", async () => {
    const socket = await connect();
    await endSessions('someone-else');
    await settle();
    expect(socket.disconnect).not.toHaveBeenCalled();
  });
});
