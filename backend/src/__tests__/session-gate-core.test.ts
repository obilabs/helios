/**
 * Who may hold a Helios session (lib/session-gate.ts): an account that is
 * active, whose person is not deleted. The role comes from core's
 * account_roles on every request, and signing out ends sessions (core keeps
 * them as history) instead of deleting rows.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));

const gate = await import('../lib/session-gate.js');

const row = (over: Record<string, unknown> = {}) => ({
  account_status: 'active',
  person_deleted_at: null as string | null,
  must_change_password: false,
  permissions: ['ai:write'], is_owner: false,
  is_contact: false,
  ...over,
});

describe('who may hold a session', () => {
  it('an active account whose person is not deleted', () => {
    expect(gate.mayHaveSession(row())).toBe(true);
  });

  it.each(['invited', 'suspended', 'locked', 'deleted'])('not a %s account', (status) => {
    expect(gate.mayHaveSession(row({ account_status: status }))).toBe(false);
  });

  it('not when the person is deleted, whatever the account says', () => {
    expect(gate.mayHaveSession(row({ person_deleted_at: '2026-12-01T00:00:00Z' }))).toBe(false);
  });

  it('not without an account', () => {
    expect(gate.mayHaveSession(undefined)).toBe(false);
    expect(gate.mayHaveSession(null)).toBe(false);
  });

  it('an invited account may use its password setup link; a suspended one may not', () => {
    expect(gate.maySetPassword(row({ account_status: 'invited' }))).toBe(true);
    expect(gate.maySetPassword(row({ account_status: 'suspended' }))).toBe(false);
    expect(gate.maySetPassword(row({ person_deleted_at: '2026-12-01' }))).toBe(false);
  });
});

describe('every request', () => {
  beforeEach(() => {
    query.mockReset();
    gate.clearRequestAccessCacheForTests();
  });

  it('reads the account, its person and its roles', async () => {
    query.mockResolvedValue({ rows: [row({ permissions: ['admin:full'], is_owner: false })] });
    const access = await gate.requestAccess('acc-1');
    expect(access).toEqual({
      allowed: true, mustChangePassword: false, role: 'admin', isEmployee: true, isOwner: false, permissions: ['admin:full'],
    });
    const sql = String(query.mock.calls[0][0]);
    expect(sql).toMatch(/FROM accounts a JOIN people p ON p\.id = a\.person_id/);
    expect(sql).toMatch(/helios_account_permissions\(a\.id\)/);
  });

  it('a member is a user; a contact is not an employee', async () => {
    query.mockResolvedValue({ rows: [row({ is_contact: true })] });
    expect(await gate.requestAccess('acc-2')).toMatchObject({ role: 'user', isEmployee: false });
  });

  it('refuses at once after a suspension: a refusal is never kept', async () => {
    query.mockResolvedValueOnce({ rows: [row()] });
    expect((await gate.requestAccess('acc-3', 1000)).allowed).toBe(true);
    gate.forgetRequestAccess('acc-3');
    query.mockResolvedValueOnce({ rows: [row({ account_status: 'suspended' })] });
    expect((await gate.requestAccess('acc-3', 1001)).allowed).toBe(false);
    query.mockResolvedValueOnce({ rows: [row({ account_status: 'suspended' })] });
    expect((await gate.requestAccess('acc-3', 1002)).allowed).toBe(false);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('refuses when the person is deleted after signing in', async () => {
    query.mockResolvedValue({ rows: [row({ person_deleted_at: '2026-12-01' })] });
    expect((await gate.requestAccess('acc-4')).allowed).toBe(false);
  });
});

describe('ending sessions', () => {
  beforeEach(() => query.mockReset());

  it('ends every live session through core and closes open sockets', async () => {
    query.mockResolvedValue({ rows: [] });
    const ended: string[] = [];
    const onEnded = (id: string) => ended.push(id);
    gate.accessEvents.on('ended', onEnded);
    await gate.endSessions('acc-5');
    gate.accessEvents.off('ended', onEnded);

    const sql = query.mock.calls.map((c) => String(c[0]));
    expect(sql).toEqual([expect.stringMatching(/core_end_sessions\(core_live_session_ids\(\$1::uuid\)/)]);
    expect(sql.some((s) => /DELETE FROM auth_sessions/.test(s))).toBe(false);
    expect(ended).toEqual(['acc-5']);
  });

  it('keeps the session in use when asked to end the others', async () => {
    query.mockImplementation(async (sql: string) =>
      /SELECT id FROM auth_sessions/.test(sql) ? { rows: [{ id: 'sess-keep' }] } : { rows: [{ n: 2 }] },
    );
    expect(await gate.endOtherSessions('acc-6', 'token-keep')).toBe(2);
    const end = query.mock.calls.find((c) => /core_end_sessions/.test(String(c[0]))) as [string, any[]];
    expect(end[1]).toEqual(['acc-6', 'sess-keep']);
  });
});
