/**
 * The outcome row of an audited change or a proxied call: a failed write
 * leaves the call open, so a later close still records it; an answer that
 * cannot be measured never breaks the close. And start-up refuses a database
 * that lacks this build's audit objects.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const log = jest.fn<(...args: any[]) => Promise<string | null>>();
const logRequired = jest.fn<(...args: any[]) => Promise<string>>();
const query = jest.fn<(sql: string, params?: unknown[]) => Promise<any>>();

jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log, logRequired },
  AuditActions: {},
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { beginAudit } = await import('../lib/audited-change.js');
const { openProxyAudit, responseSize } = await import('../lib/proxy-audit.js');
const { assertSchemaCurrent, REQUIRED_OBJECTS } = await import('../database/schema-check.js');

const req = () => ({
  method: 'POST',
  ip: '127.0.0.1',
  body: {},
  query: {},
  user: { organizationId: 'org-1' },
  get: (): undefined => undefined,
}) as any;

describe('closing an audited change', () => {
  beforeEach(() => {
    log.mockReset();
    logRequired.mockReset();
    logRequired.mockResolvedValue('requested-row');
  });

  it('a failed outcome write leaves it open; the next close writes it, and only once', async () => {
    const audit = (await beginAudit(req(), { action: 'person.delete', targetType: 'person', targetIdentifier: 'p' }))!;
    log.mockResolvedValueOnce(null).mockResolvedValue('outcome-row');
    await audit.done('success');
    await audit.done('success');
    await audit.done('failure');
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1][0]).toMatchObject({ action: 'person.delete', outcome: 'success' });
  });
});

describe('closing a proxied call', () => {
  beforeEach(() => {
    logRequired.mockReset();
  });

  it('the outcome is a required write; a failure returns false and a later close retries', async () => {
    logRequired.mockResolvedValueOnce('requested-row');
    const audit = await openProxyAudit(req(), { api: 'google_api', path: 'admin/directory/v1/users' });
    logRequired.mockRejectedValueOnce(new Error('down')).mockResolvedValue('outcome-row');
    expect(await audit.done({ status: 'failure', statusCode: 404, duration: 1 })).toBe(false);
    expect(await audit.done({ status: 'failure', statusCode: 404, duration: 1 })).toBe(true);
    expect(await audit.done({ status: 'failure', statusCode: 404, duration: 1 })).toBe(true);
    expect(logRequired).toHaveBeenCalledTimes(3);
    expect(logRequired.mock.calls[2][0]).toMatchObject({
      action: 'google_api.post', outcome: 'failure', changesAfter: expect.objectContaining({ status_code: 404 }),
    });
  });

  it('keeps the size of the answer, never the answer', async () => {
    logRequired.mockResolvedValue('row');
    const audit = await openProxyAudit(req(), { api: 'google_api', path: 'admin/directory/v1/users' });
    await audit.done({ status: 'success', statusCode: 200, duration: 1, responseBody: { users: [{ primaryEmail: 'a@example.com' }] } });
    const after = logRequired.mock.calls[1][0].changesAfter;
    expect(JSON.stringify(after)).not.toContain('a@example.com');
    expect(after.response_bytes).toBeGreaterThan(0);
  });

  it('an answer that does not stringify does not break the close', async () => {
    logRequired.mockResolvedValue('row');
    const audit = await openProxyAudit(req(), { api: 'google_api', path: 'x' });
    const odd = { toJSON: (): undefined => undefined };
    const circular: any = {};
    circular.self = circular;
    expect(responseSize(odd)).toBeNull();
    expect(responseSize(circular)).toBeNull();
    expect(responseSize(() => 1)).toBeNull();
    expect(await audit.done({ status: 'success', statusCode: 200, duration: 1, responseBody: odd })).toBe(true);
  });
});

describe('start-up schema check', () => {
  beforeEach(() => {
    query.mockReset();
  });

  /** A database lacking `missing` and still holding `retired`. */
  function database(missing: string[], retired: string[] = []) {
    query.mockImplementation(async (sql: string, params?: unknown[]) => {
      expect(sql).toContain('jsonb_to_recordset');
      const asked = JSON.parse(String(params?.[0])) as Array<{ name: string; kind: string }>;
      return {
        rows: asked.map((o) => ({
          ...o,
          present: o.kind === 'retired' ? retired.includes(o.name) : !missing.includes(o.name),
        })),
      };
    });
    return { query };
  }

  it('refuses a database without this build\'s audit objects, naming them', async () => {
    const db = database(['helios_erased_people', 'helios_audit_review']);
    await expect(assertSchemaCurrent(db)).rejects.toThrow(/earlier Helios build.*helios_audit_review missing.*helios_erased_people missing/);
  });

  it('refuses a database still holding the earlier audit table', async () => {
    await expect(assertSchemaCurrent(database([], ['security_audit_logs']))).rejects.toThrow(/security_audit_logs/); // vocabulary-allow: the retired table, quoted to check it is gone
  });

  it('passes a database with every audit object', async () => {
    await expect(assertSchemaCurrent(database([]))).resolves.toBeUndefined();
    expect(REQUIRED_OBJECTS.map((o) => o.name)).toEqual(expect.arrayContaining([
      'helios_audit_write', 'helios_audit_entries', 'helios_audit_reviews', 'helios_erased_people',
    ]));
  });
});
