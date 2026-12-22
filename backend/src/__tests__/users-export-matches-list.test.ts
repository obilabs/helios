/**
 * The Users export holds the people the list shows for the same tab.
 *
 * With no status (the All tab) the list leaves deleted people out, and the
 * export did not: a file of 47 rows for a list of 10. "Pending" also meant one
 * status in the export and three in the list.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const ORG_ID = 'org-1';
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>();
// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@example.com', role: 'admin', permissions: ['admin:full'], organizationId: ORG_ID };
    next();
  },
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({ PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'sent', queueId: 'q' })) } }));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({ syncScheduler: { manualSync: jest.fn(async () => ({ success: true })) } }));

const { default: organizationRouter } = await import('../routes/organization.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim();

/** The export's SELECT and its parameters. */
function exportCall(): [string, unknown[] | undefined] {
  const call = mockQuery.mock.calls.find(([text]) => /FROM person_directory ou\s+WHERE ou\.organization_id = \$1/.test(text));
  if (!call) throw new Error('the export did not query person_directory');
  return [flat(call[0]), call[1]];
}

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
});

describe('GET /organization/users/export', () => {
  it('leaves deleted people out when no status is chosen (the All tab)', async () => {
    const res = await request(app()).get('/api/v1/organization/users/export?person_type=staff&format=json');
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('users-staff-export.json');
    const [sql, params] = exportCall();
    expect(sql).toContain('AND ou.person_type = $2');
    expect(sql).toContain("AND (ou.status IS NULL OR ou.status != 'deleted')");
    expect(params).toEqual([ORG_ID, 'staff']);
  });

  it('exports staff when no person type is given', async () => {
    await request(app()).get('/api/v1/organization/users/export?format=json');
    expect(exportCall()[1]).toEqual([ORG_ID, 'staff']);
  });

  it('does the same for status=all', async () => {
    await request(app()).get('/api/v1/organization/users/export?person_type=staff&format=csv&status=all');
    expect(exportCall()[0]).toContain("AND (ou.status IS NULL OR ou.status != 'deleted')");
  });

  it('exports deleted people from the Deleted tab', async () => {
    await request(app()).get('/api/v1/organization/users/export?person_type=staff&format=csv&status=deleted');
    const [sql, params] = exportCall();
    expect(sql).toContain('AND ou.status = $3');
    expect(sql).not.toContain("!= 'deleted'");
    expect(params).toEqual([ORG_ID, 'staff', 'deleted']);
  });

  it('pending means the same three statuses as in the list', async () => {
    await request(app()).get('/api/v1/organization/users/export?person_type=staff&format=csv&status=pending');
    const [sql, params] = exportCall();
    expect(sql).toContain("AND ou.status IN ('staged', 'invited', 'pending')");
    expect(params).toEqual([ORG_ID, 'staff']);
  });

  it('the Guests tab: contacts with a guest account, then the status', async () => {
    const res = await request(app()).get('/api/v1/organization/users/export?person_type=contact&has_guest_account=true&format=csv&status=active');
    expect(res.headers['content-disposition']).toContain('users-guests-export.csv');
    const [sql, params] = exportCall();
    expect(sql).toContain('AND ou.person_type = $2 AND ou.has_guest_account');
    expect(sql).toContain('AND ou.status = $3');
    expect(params).toEqual([ORG_ID, 'contact', 'active']);
  });

  it('the Contacts tab: contacts with no guest account', async () => {
    await request(app()).get('/api/v1/organization/users/export?person_type=contact&has_guest_account=false&format=csv');
    expect(exportCall()[0]).toContain('AND ou.person_type = $2 AND NOT ou.has_guest_account');
  });

  it('refuses a retired person type instead of exporting nobody', async () => {
    for (const q of ['person_type=guest', 'person_type=local', 'has_guest_account=yes']) {
      const res = await request(app()).get(`/api/v1/organization/users/export?${q}&format=csv`);
      expect(res.status).toBe(400);
    }
  });
});
