/**
 * Operator password reset (lib/admin-password-reset.ts).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const endSessions = jest.fn(async (_id: string) => undefined);
jest.unstable_mockModule('../lib/session-gate.js', () => ({ endSessions }));

const { resetAdminPassword } = await import('../lib/admin-password-reset.js');

type Row = { id: string; email: string; organization_id: string | null };

function fakeClient(admins: Row[], opts: { provider?: string; failWrite?: boolean } = {}) {
  const calls: Array<{ sql: string; params?: any[] }> = [];
  const query = jest.fn(async (sql: string, params?: any[]) => {
    calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    if (sql.includes('FROM person_directory')) return { rows: admins, rowCount: admins.length };
    if (sql.includes('helios_audit_write(')) return { rows: [{ id: 'audit-1' }], rowCount: 1 };
    if (sql.includes('sign_in_providers')) return { rows: [{ key: opts.provider ?? 'credential' }], rowCount: 1 };
    if (sql.includes('UPDATE auth_accounts')) {
      if (opts.failWrite) throw new Error('write refused');
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  });
  return { client: { query } as any, calls };
}

beforeEach(() => endSessions.mockClear());

const one: Row = { id: 'u1', email: 'admin@corp.test', organization_id: 'org-1' };
const two: Row = { id: 'u2', email: 'second@corp.test', organization_id: 'org-1' };
const strong = 'a-long-enough-value';

describe('resetAdminPassword', () => {
  it('refuses a short password before touching the database', async () => {
    const { client, calls } = fakeClient([one]);
    const out = await resetAdminPassword(client, { password: 'short' });
    expect(out.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('refuses when there is no active admin', async () => {
    const { client } = fakeClient([]);
    expect((await resetAdminPassword(client, { password: strong })).ok).toBe(false);
  });

  it('asks which admin when there are several and none is named', async () => {
    const { client, calls } = fakeClient([one, two]);
    const out = await resetAdminPassword(client, { password: strong });
    expect(out.ok).toBe(false);
    expect(calls.some((c) => c.sql.startsWith('BEGIN'))).toBe(false);
  });

  it('refuses an address that is not an active admin', async () => {
    const { client } = fakeClient([one, two]);
    expect((await resetAdminPassword(client, { email: 'user@corp.test', password: strong })).ok).toBe(false);
  });

  it('changes the password and writes the audit row in one transaction, then ends sessions', async () => {
    const { client, calls } = fakeClient([one, two]);
    const out = await resetAdminPassword(client, { email: 'SECOND@corp.test', password: strong });
    expect(out).toMatchObject({ ok: true, email: 'second@corp.test' });

    const order = calls.map((c) => c.sql.split(' ').slice(0, 3).join(' '));
    expect(order).toEqual([
      'SELECT id, email,',
      'SELECT p.provider_key AS',
      'BEGIN',
      'UPDATE auth_accounts SET',
      'SELECT helios_audit_write($1, $2,',
      'COMMIT',
    ]);
    const write = calls[3];
    expect(write.params![0]).toBe('u2');
    const stored = write.params![1] as string;
    expect(stored).not.toContain(strong);
    expect(stored.startsWith('$2')).toBe(true);
    expect(JSON.stringify(calls[4])).not.toContain(strong);
    expect(endSessions).toHaveBeenCalledWith('u2');
  });

  it('refuses an admin who signs in with Google', async () => {
    const { client, calls } = fakeClient([one], { provider: 'google' });
    const out = await resetAdminPassword(client, { password: strong });
    expect(out.ok).toBe(false);
    expect(calls.some((c) => c.sql.startsWith('BEGIN'))).toBe(false);
  });

  it('rolls back when the password write fails', async () => {
    const { client, calls } = fakeClient([one], { failWrite: true });
    const out = await resetAdminPassword(client, { password: strong });
    expect(out.ok).toBe(false);
    expect(calls.at(-1)!.sql).toBe('ROLLBACK');
    expect(endSessions).not.toHaveBeenCalled();
  });
});
