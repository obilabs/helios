/**
 * GET /google-workspace/users returns every user. It asked Google for one page
 * of 100 and returned that as the list.
 */
import { jest, describe, it, expect } from '@jest/globals';
import express from 'express';
import request from 'supertest';

// The saved service account: the read acts as its admin.
const stored = { admin_email: ['admin', 'example.com'].join('@'), domain: 'example.com' };
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: jest.fn(async (sql: string) => ({ rows: sql.includes('FROM gw_credentials') ? [stored] : [] })) },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', organizationId: 'org-1', permissions: ['admin:full'] };
    next();
  },
}));
const getUsers = jest.fn(async (..._args: any[]) => ({ success: true, users: [] }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { getUsers },
  GoogleWorkspaceService: class {},
}));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({
  syncScheduler: { manualSync: jest.fn(), scheduleFromSettings: jest.fn(), startTokenSync: jest.fn(), pullLoginActivity: jest.fn() },
}));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit'), logRequired: jest.fn(async () => 'audit') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));

const { default: gwRouter } = await import('../routes/google-workspace.routes.js');

describe('GET /google-workspace/users', () => {
  it('asks for every page', async () => {
    const app = express().use(express.json()).use('/gw', gwRouter);
    const res = await request(app).get('/gw/users?maxResults=10');
    expect(res.status).toBe(200);
    expect(getUsers).toHaveBeenCalledWith('org-1', 'example.com', stored.admin_email, 500, { allPages: true });
  });
});
