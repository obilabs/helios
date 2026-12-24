/**
 * The audit log's CSV export applies the same filters as the table: the search
 * box, technician and ticket filters were ignored, so the file held rows the
 * admin had filtered out on screen.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const query = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@corp.test', organizationId: 'org-1', role: 'admin', permissions: ['admin:full'] };
    // What middleware/auth.ts records for a session.
    req.auditActor = { actorType: 'account', actorId: req.user.userId, actorEmail: req.user.email };
    next();
  },
}));

const { default: router } = await import('../routes/audit-logs.routes.js');
const { auditLogFilterSql } = await import('../lib/audit-log-filters.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/audit-logs', router);
  return a;
}

/** The SQL and parameters of the one query that reads the audit rows. */
function auditQuery(): [string, unknown[]] {
  const call = query.mock.calls.find(([text]) => /FROM helios_audit_entries al/.test(text));
  expect(call).toBeDefined();
  return [call![0], call![1] ?? []];
}

const FILTERS = 'search=nia&technician=sam&ticket_reference=T-42&outcome=failure';

beforeEach(() => {
  // The export records itself (audit_logs.export) before sending the file.
  query.mockReset().mockImplementation(async (text: string) =>
    (/helios_audit_write/.test(text) ? { rows: [{ id: 'audit-row' }] } : { rows: [] }));
});

describe('audit log export', () => {
  it('applies the search box, technician and ticket filters', async () => {
    const res = await request(app()).get(`/audit-logs/export?${FILTERS}`);
    expect(res.status).toBe(200);

    const [sql, params] = auditQuery();
    expect(sql).toMatch(/al\.target_name ILIKE \$\d+ OR al\.actor_name ILIKE/);
    expect(sql).toMatch(/_audit'->>'reported_name' ILIKE/);
    expect(sql).toMatch(/_audit'->>'ticket_reference' ILIKE/);
    expect(params).toEqual(['org-1', '%nia%', '%sam%', '%T-42%', 'failure']);
  });

  it('records itself as audit_logs.export on the target type audit_logs', async () => {
    await request(app()).get('/audit-logs/export');
    const written = query.mock.calls.filter(([text]) => /helios_audit_write/.test(text));
    expect(written).toHaveLength(1);
    // AUDIT_WRITE_SQL: $6 is the action, $8 the target type.
    expect([written[0]![1]![5], written[0]![1]![7]]).toEqual(['audit_logs.export', 'audit_logs']);
  });

  it('filters exactly like the table', async () => {
    await request(app()).get(`/audit-logs?${FILTERS}`);
    const [listSql, listParams] = auditQuery();
    query.mockClear();
    await request(app()).get(`/audit-logs/export?${FILTERS}`);
    const [exportSql, exportParams] = auditQuery();

    const where = (sql: string) => sql.slice(sql.indexOf('WHERE'), sql.indexOf('ORDER BY'));
    expect(where(exportSql)).toBe(where(listSql));
    expect(exportParams).toEqual(listParams.slice(0, exportParams.length));
  });
});

describe('auditLogFilterSql', () => {
  it('adds nothing when no filter is set', () => {
    const params: unknown[] = ['org-1'];
    expect(auditLogFilterSql({}, params)).toBe('');
    expect(params).toEqual(['org-1']);
  });

  it('numbers parameters after the ones already there', () => {
    const params: unknown[] = ['org-1'];
    expect(auditLogFilterSql({ action: 'person.update', outcome: 'success' }, params)).toBe(
      ' AND al.action = $2 AND al.outcome = $3',
    );
    expect(params).toEqual(['org-1', 'person.update', 'success']);
  });

  it('a value outside core\'s lists, or an actor id that is not a uuid, matches nothing', () => {
    const params: unknown[] = ['org-1'];
    expect(auditLogFilterSql({ outcome: 'denied', actor_type: 'vendor' }, params)).toBe(' AND false AND false');
    expect(auditLogFilterSql({ actor_id: 'not-a-uuid' }, params)).toBe(' AND false');
    expect(params).toEqual(['org-1']);
  });

  it('escapes LIKE wildcards in the search box', () => {
    const params: unknown[] = ['org-1'];
    auditLogFilterSql({ search: '50%_off' }, params);
    expect(params[1]).toBe('%50\\%\\_off%');
  });
});
