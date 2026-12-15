/**
 * Someone deleted in Helios stays deleted in the list, even when Google still has
 * their account suspended.
 *
 * On a real tenant (2026-12-01), after a bulk delete the Users tabs said
 * "All (4)" with two rows and "Suspended (2)" with none: the count request
 * includes deleted people, and the Google overlay turned the deleted ones whose
 * Google account was suspended back into "suspended".
 */
import { describe, it, expect, jest } from '@jest/globals';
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

const ROWS = [
  { id: 'u-active', email: 'active@example.com', firstName: 'A', lastName: 'One', userStatus: 'active', isActive: true, googleWorkspaceId: 'g-a' },
  { id: 'u-deleted', email: 'gone@example.com', firstName: 'G', lastName: 'Two', userStatus: 'deleted', isActive: false, googleWorkspaceId: 'g-d' },
  { id: 'u-susp', email: 'paused@example.com', firstName: 'P', lastName: 'Three', userStatus: 'active', isActive: true, googleWorkspaceId: 'g-s' },
];
const CACHE = [
  { id: 'c-a', external_id: 'g-a', email: 'active@example.com', is_suspended: false },
  { id: 'c-d', external_id: 'g-d', email: 'gone@example.com', is_suspended: true },
  { id: 'c-s', external_id: 'g-s', email: 'paused@example.com', is_suspended: true },
];

mockQuery.mockImplementation(async (text: string) => {
  if (text.includes('FROM organization_modules')) return { rows: [{ is_enabled: true }] };
  if (text.includes('FROM person_directory ou')) return { rows: ROWS };
  if (text.includes('FROM gw_synced_users')) return { rows: CACHE };
  if (text.includes('SELECT id, LOWER(email) AS email, google_workspace_id FROM person_directory')) {
    return { rows: ROWS.map((r) => ({ id: r.id, email: r.email, google_workspace_id: r.googleWorkspaceId })) };
  }
  return { rows: [] };
});

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

describe('GET /users?includeDeleted=true', () => {
  it('keeps a deleted person deleted although Google has them suspended', async () => {
    const res = await request(app()).get('/api/v1/organization/users?userType=staff&includeDeleted=true');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.data.map((u: any) => [u.id, u]));
    expect(byId['u-deleted'].status).not.toBe('suspended');
    expect(byId['u-deleted'].userStatus).toBe('deleted');
  });

  it('still shows a live person suspended in Google as suspended', async () => {
    const res = await request(app()).get('/api/v1/organization/users?userType=staff&includeDeleted=true');
    const byId = Object.fromEntries(res.body.data.map((u: any) => [u.id, u]));
    expect(byId['u-susp'].status).toBe('suspended');
  });
});
