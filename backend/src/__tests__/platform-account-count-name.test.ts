/**
 * How many accounts a platform holds for the organization is read under one
 * name, `platform_account_count` (the shared vocabulary: a platform account is
 * an account Google Workspace or Microsoft 365 holds, not a person and not a
 * Helios sign-in). Each query below names its count that way and the code that
 * reads the row reads the same name, so the number on screen is the count and
 * never a silent 0 or "undefined".
 *
 * The sync status replies with the same name; an org unit keeps `userCount` until
 * its own route is converted.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const CREDS = { type: 'service_account', project_id: 'proj', client_email: 'sa@proj.iam.example', private_key: 'not-a-key', client_id: '1' };
const OLD = 'user_count'; // vocabulary-allow: the old alias, quoted to refuse it

const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>();
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: (work: () => Promise<unknown>) => work() },
}));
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
jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  encodeServiceAccountKey: () => 'stored',
  decodeServiceAccountKey: () => CREDS,
}));
const orgUnitsList = jest.fn(async () => ({
  data: { organizationUnits: [{ orgUnitId: 'ou1', name: 'Sales', orgUnitPath: '/Sales', parentOrgUnitPath: '/' }] },
}));
jest.unstable_mockModule('google-auth-library', () => ({ JWT: jest.fn(() => ({})) }));
jest.unstable_mockModule('googleapis', () => ({
  google: { auth: { JWT: jest.fn(() => ({})) }, admin: jest.fn(() => ({ orgunits: { list: orgUnitsList } })) },
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');
const { googleWorkspaceService } = await import('../services/google-workspace.service.js');
const { executeGetSyncStatus } = await import('../knowledge/tools/query-data.tool.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

/** The SQL text of the first query matching `pattern`. */
const sqlOf = (pattern: RegExp) => mockQuery.mock.calls.find(([t]) => pattern.test(t))![0];

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
});

describe('platform_account_count', () => {
  it('GET /organization/sync-status reads the synced-account counts', async () => {
    mockQuery.mockImplementation(async (text) => {
      if (/FROM organization_modules om/.test(text)) {
        return { rows: [{ last_sync_at: null, sync_status: 'completed', sync_error: null, platform_account_count: '12' }] };
      }
      if (/FROM ms_credentials/.test(text)) {
        return { rows: [{ last_sync_at: null, sync_status: 'completed', sync_error: null, platform_account_count: '4' }] };
      }
      return { rows: [] };
    });
    const res = await request(app()).get('/api/v1/organization/sync-status');
    expect(res.status).toBe(200);
    expect(res.body.data.google.platform_account_count).toBe(12);
    expect(res.body.data.microsoft.platform_account_count).toBe(4);
    for (const sql of [sqlOf(/FROM organization_modules om/), sqlOf(/FROM ms_credentials/)]) {
      expect(sql).toMatch(/\bAS platform_account_count\b/);
      expect(sql).not.toMatch(new RegExp(`\\b${OLD}\\b`));
    }
  });

  it("Google org units carry each unit's synced-account count", async () => {
    mockQuery.mockImplementation(async (text) => {
      if (/FROM organizations/.test(text)) return { rows: [{ domain: 'example.com' }] };
      if (/FROM gw_credentials/.test(text)) return { rows: [{ service_account_key: 'stored', admin_email: 'it@example.com' }] };
      if (/GROUP BY org_unit_path/.test(text)) return { rows: [{ org_unit_path: '/Sales', platform_account_count: '9' }] };
      return { rows: [] };
    });
    const result = await googleWorkspaceService.getOrgUnits(ORG_ID);
    expect(result.success).toBe(true);
    expect(result.data.orgUnits).toEqual([expect.objectContaining({ path: '/Sales', userCount: 9 })]);
    expect(sqlOf(/GROUP BY org_unit_path/)).toMatch(/\bas platform_account_count\b/);
  });

  it('the AI sync-status tool reports the Google synced-account count', async () => {
    mockQuery.mockImplementation(async (text) =>
      /FROM gw_module_status/.test(text)
        ? { rows: [{ is_enabled: true, platform_account_count: '15', group_count: '3', last_user_sync: null, last_group_sync: null }] }
        : { rows: [] });
    const output = await executeGetSyncStatus(ORG_ID, { platform: 'google' });
    expect(output).toContain('- **Users Synced:** 15\n');
    expect(sqlOf(/FROM gw_module_status/)).toMatch(/\bas platform_account_count\b/);
  });
});
