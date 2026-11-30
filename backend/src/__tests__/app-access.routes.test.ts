/**
 * App register routes: admin only; the summary is built from stored Google
 * events and the pull state, with the Google pages it links to.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const loadEvents = jest.fn<(org: string) => Promise<any[]>>();
const loadPullState = jest.fn<(org: string) => Promise<any>>();
const pull = jest.fn<(org: string) => Promise<any>>();
const loadDenyGroups = jest.fn<(org: string) => Promise<any[]>>();
const loadChildOrgUnitNames = jest.fn<(org: string) => Promise<string[] | null>>();
let role = 'admin';

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'u1', email: 'someone@corp.test', organizationId: 'org-1', role }; next(); },
  requireAdmin: (req: any, res: any, next: any) => (req.user.role === 'admin' ? next() : res.status(403).json({ success: false })),
}));
jest.unstable_mockModule('../services/app-access-activity-sync.service.js', () => ({ appAccessActivitySync: { loadEvents, loadPullState, pull, loadDenyGroups, loadChildOrgUnitNames } }));
jest.unstable_mockModule('../services/oauth-token-sync.service.js', () => ({ oauthTokenSyncService: {} }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({ securityAudit: {}, AuditActions: {} }));

const { default: securityRoutes } = await import('../routes/security.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization/security', securityRoutes);
  return a;
}

beforeEach(() => {
  role = 'admin';
  loadEvents.mockReset().mockResolvedValue([]);
  loadPullState.mockReset().mockResolvedValue({ lastSuccessAt: null, lastAttemptAt: null, lastError: null, coveredFrom: null, truncated: false });
  pull.mockReset().mockResolvedValue({ success: true, fetched: 3, stored: 1, truncated: false, window: {} });
  loadDenyGroups.mockReset().mockResolvedValue([]);
  loadChildOrgUnitNames.mockReset().mockResolvedValue(null);
});

describe('GET /app-access/summary', () => {
  it('is refused for a non-admin', async () => {
    role = 'user';
    const res = await request(app()).get('/api/v1/organization/security/app-access/summary');
    expect(res.status).toBe(403);
    expect(loadEvents).not.toHaveBeenCalled();
  });

  it('says "not checked" before any pull, and links the Google pages and the guide', async () => {
    const res = await request(app()).get('/api/v1/organization/security/app-access/summary');
    expect(res.status).toBe(200);
    expect(res.body.data.posture.status).toBe('not_checked');
    expect(res.body.data.links).toMatchObject({
      googleSettings: 'https://admin.google.com/ac/owl/settings',
      pendingReview: 'https://admin.google.com/ac/owl/list?tab=pendingReviewApps',
      guideId: 'guide-app-access-safeguard',
    });
    expect(res.body.data).toHaveProperty('requests');
    expect(res.body.data).toHaveProperty('blockedAttempts');
    expect(res.body.data).toHaveProperty('appDecisions');
  });
});

describe('POST /app-access/sync', () => {
  it('is refused for a non-admin', async () => {
    role = 'user';
    const res = await request(app()).post('/api/v1/organization/security/app-access/sync');
    expect(res.status).toBe(403);
    expect(pull).not.toHaveBeenCalled();
  });

  it('pulls and reports counts', async () => {
    const res = await request(app()).post('/api/v1/organization/security/app-access/sync');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ success: true, fetched: 3, stored: 1, truncated: false });
  });
});
