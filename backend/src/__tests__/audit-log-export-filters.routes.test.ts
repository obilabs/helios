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
    req.user = { userId: 'admin-1', email: 'admin@corp.test', organizationId: 'org-1', role: 'admin' };
    next();
  },
  requireAdmin: (_req: any, _res: any, next: any) => next(),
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
  const call = query.mock.calls.find(([text]) => /FROM audit_logs_unified al/.test(text));
  expect(call).toBeDefined();
  return [call![0], call![1] ?? []];
}

const FILTERS = 'search=nia&technician=sam&ticketReference=T-42&result=failure';

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
});

describe('audit log export', () => {
  it('applies the search box, technician and ticket filters', async () => {
    const res = await request(app()).get(`/audit-logs/export?${FILTERS}`);
    expect(res.status).toBe(200);

    const [sql, params] = auditQuery();
    expect(sql).toMatch(/al\.description ILIKE \$\d+ OR al\.metadata::text ILIKE/);
    expect(sql).toMatch(/al\.vendor_technician_name ILIKE/);
    expect(sql).toMatch(/al\.ticket_reference ILIKE/);
    expect(params).toEqual(['org-1', '%nia%', '%sam%', '%T-42%', 'failure']);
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
    expect(auditLogFilterSql({ action: 'user.%', result: 'success' }, params)).toBe(
      ' AND al.action LIKE $2 AND al.result = $3',
    );
    expect(params).toEqual(['org-1', 'user.%', 'success']);
  });
});
