/**
 * A failed audit write is best-effort for the caller, but never silent: it is
 * logged with the action and the actor, and counted (lib/audit-write-failures.ts).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const error = jest.fn();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error },
}));

const {
  getAuditWriteFailures, resetAuditWriteFailures, recordAuditWriteFailure, listedAction, listedActor,
} = await import('../lib/audit-write-failures.js');
const { securityAudit } = await import('../services/security-audit.service.js');

describe('failed audit writes', () => {
  beforeEach(() => {
    query.mockReset();
    error.mockReset();
    resetAuditWriteFailures();
  });

  it('starts at zero', () => {
    expect(getAuditWriteFailures()).toEqual({ sinceStart: 0, lastFailureAt: null, lastAction: null });
  });

  it('a successful write is not counted', async () => {
    query.mockResolvedValue({ rows: [{ id: 'row-1' }] });
    const id = await securityAudit.log({
      action: 'person.update', actorEmail: 'admin@corp.test', organizationId: 'org-1', outcome: 'success',
    } as any);
    expect(id).toBe('row-1');
    expect(getAuditWriteFailures().sinceStart).toBe(0);
    expect(error).not.toHaveBeenCalled();
  });

  it('a failed write returns null, is counted, and is logged with the action and the actor', async () => {
    query.mockRejectedValue(Object.assign(new Error('insert refused'), { code: '22P02' }));
    const id = await securityAudit.log({
      action: 'person.delete', actorEmail: 'admin@corp.test', organizationId: 'org-1', outcome: 'success',
    } as any);

    expect(id).toBeNull();
    const state = getAuditWriteFailures();
    expect(state.sinceStart).toBe(1);
    expect(state.lastAction).toBe('person.delete');
    expect(state.lastFailureAt).not.toBeNull();

    expect(error).toHaveBeenCalledTimes(1);
    const [, meta] = error.mock.calls[0] as [string, Record<string, unknown>];
    expect(meta).toMatchObject({
      action: 'person.delete', actor: 'admin@corp.test', source: 'security-audit.service',
      error: 'data', code: '22P02', failuresSinceStart: 1,
    });
  });

  it('keeps counting', async () => {
    query.mockRejectedValue(new Error('nope'));
    await securityAudit.log({ action: 'a.one', organizationId: 'org-1', outcome: 'success' } as any);
    await securityAudit.log({ action: 'a.two', organizationId: 'org-1', outcome: 'success' } as any);
    expect(getAuditWriteFailures().sinceStart).toBe(2);
    expect(getAuditWriteFailures().lastAction).toBe('a.two');
  });
});

describe('required audit writes (D-072 tier 1)', () => {
  beforeEach(() => {
    query.mockReset();
    error.mockReset();
    resetAuditWriteFailures();
  });

  it('returns the row id when the write succeeds', async () => {
    query.mockResolvedValue({ rows: [{ id: 'row-9' }] });
    await expect(securityAudit.logRequired({
      action: 'security.bulk.revoke.requested', organizationId: 'org-1', outcome: 'success',
    } as any)).resolves.toBe('row-9');
  });

  it('throws when the write fails, so the caller can refuse the act, and still counts it', async () => {
    query.mockRejectedValue(new Error('insert refused'));
    await expect(securityAudit.logRequired({
      action: 'security.bulk.revoke.requested', actorEmail: 'admin@corp.test', organizationId: 'org-1', outcome: 'success',
    } as any)).rejects.toThrow('insert refused');
    expect(getAuditWriteFailures().sinceStart).toBe(1);
    const [, meta] = error.mock.calls[0] as [string, Record<string, unknown>];
    expect(meta).toMatchObject({ action: 'security.bulk.revoke.requested', source: 'security-audit.service (required)' });
  });

  it('throws when the insert returns no row', async () => {
    query.mockResolvedValue({ rows: [] });
    await expect(securityAudit.logRequired({
      action: 'security.token.revoke.requested', organizationId: 'org-1', outcome: 'success',
    } as any)).rejects.toThrow();
  });
});

describe('what a failed audit write logs', () => {
  // Values with a secret's shape. None of them may reach the log line.
  const SECRETS = [
    'helios_prod_' + 'Q'.repeat(43), // an API key
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl', // a JWT
    '$2b$12$' + 'a'.repeat(53), // a bcrypt hash
    'correct horse battery staple', // a password
  ];

  beforeEach(() => {
    error.mockReset();
    resetAuditWriteFailures();
  });

  it.each(SECRETS)('logs %s as unlisted, as the action and as the actor', (secret) => {
    recordAuditWriteFailure({ action: secret, actor: secret, source: 'test', error: new Error('x') });
    const [, meta] = error.mock.calls[0] as [string, Record<string, unknown>];
    expect(meta.action).toBe('unlisted');
    expect(meta.actor).toBe('unlisted');
    expect(JSON.stringify(meta)).not.toContain(secret);
    expect(getAuditWriteFailures().lastAction).toBe('unlisted');
  });

  it('logs a real action and a real actor unchanged', () => {
    expect(listedAction('auth.sign_in.failure')).toBe('auth.sign_in.failure');
    expect(listedAction('api_key.revoke')).toBe('api_key.revoke');
    for (const actor of [
      'admin@corp.test',
      '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e',
      '203.0.113.7',
      '::1',
      'anonymous',
      'system',
    ]) {
      expect(listedActor(actor)).toBe(actor);
    }
    recordAuditWriteFailure({ action: 'person.update', actor: 'admin@corp.test', source: 'test', error: new Error('x') });
    const [, meta] = error.mock.calls[0] as [string, Record<string, unknown>];
    expect(meta).toMatchObject({ action: 'person.update', actor: 'admin@corp.test' });
  });

  it('never logs the error message, only its code and a fixed category', () => {
    const message = SECRETS.map((s) => `value "${s}"`).join(' and ');
    const dbError = Object.assign(new Error(`invalid input syntax: ${message}`), {
      code: '22P02', detail: message, hint: message, where: message,
    });
    recordAuditWriteFailure({
      action: 'api_key.create', actor: 'admin@corp.test', source: 'security-audit.service', error: dbError,
    });
    const [line, meta] = error.mock.calls[0] as [string, Record<string, unknown>];
    const serialized = JSON.stringify([line, meta]);
    for (const secret of SECRETS) expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('invalid input syntax');
    expect(meta).toMatchObject({ code: '22P02', error: 'data' });
  });

  it('logs an error without a known code shape as unlisted, and a non-error the same way', () => {
    for (const thrown of [
      Object.assign(new Error('x'), { code: SECRETS[0] }),
      SECRETS[3],
      { message: SECRETS[1] },
      undefined,
    ]) {
      error.mockReset();
      recordAuditWriteFailure({ action: 'person.update', actor: 'system', source: 'audit.middleware', error: thrown });
      const [line, meta] = error.mock.calls[0] as [string, Record<string, unknown>];
      const serialized = JSON.stringify([line, meta]);
      for (const secret of SECRETS) expect(serialized).not.toContain(secret);
      expect(meta.code).toBe('unlisted');
      expect(meta.error).toBe('other');
    }
  });

  it('names the error category from the SQLSTATE class', () => {
    const categoryOf = (code: string) => {
      error.mockReset();
      recordAuditWriteFailure({
        action: 'person.update', actor: 'system', source: 'audit.middleware', error: Object.assign(new Error('x'), { code }),
      });
      return (error.mock.calls[0] as [string, Record<string, unknown>])[1]['error'];
    };
    expect(categoryOf('42501')).toBe('permission');
    expect(categoryOf('42P01')).toBe('schema');
    expect(categoryOf('23505')).toBe('constraint');
    expect(categoryOf('08006')).toBe('connection');
    expect(categoryOf('ECONNREFUSED')).toBe('connection');
    expect(categoryOf('57014')).toBe('unavailable');
    expect(categoryOf('XX000')).toBe('other');
  });

  it('logs a known source unchanged and anything else as unlisted', () => {
    for (const source of [
      'audit.middleware', 'security-audit.service', 'security-audit.service (required)', 'google-proxy', 'microsoft-proxy',
    ]) {
      error.mockReset();
      recordAuditWriteFailure({ action: 'person.update', actor: 'system', source, error: new Error('x') });
      expect((error.mock.calls[0] as [string, Record<string, unknown>])[1]['source']).toBe(source);
    }
    for (const source of [...SECRETS, 'test', '']) {
      error.mockReset();
      recordAuditWriteFailure({ action: 'person.update', actor: 'system', source, error: new Error('x') });
      const [line, meta] = error.mock.calls[0] as [string, Record<string, unknown>];
      expect(meta['source']).toBe('unlisted');
      if (source) expect(JSON.stringify([line, meta])).not.toContain(source);
    }
  });

  it('an empty actor is unknown', () => {
    expect(listedActor(undefined)).toBe('unknown');
    expect(listedActor('')).toBe('unknown');
  });
});
