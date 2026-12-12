/**
 * Syncing third-party app access with no Google Workspace connection used to
 * answer 200 "Token sync completed", which the page showed as
 * "Synced 0 apps from 0 users". It now says Google is not connected.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const isGoogleConnected = jest.fn<(org: string) => Promise<boolean>>();
const syncAllTokens = jest.fn<(org: string) => Promise<any>>();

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
jest.unstable_mockModule('../services/oauth-token-sync.service.js', () => ({
  oauthTokenSyncService: { isGoogleConnected, syncAllTokens },
}));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(), logRequired: jest.fn() },
  AuditActions: {},
}));

const { default: securityRoutes } = await import('../routes/security.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization/security', securityRoutes);
  return a;
}

const sync = () => request(app()).post('/api/v1/organization/security/oauth-apps/sync');

beforeEach(() => {
  isGoogleConnected.mockReset();
  syncAllTokens.mockReset().mockResolvedValue({
    success: true, appsFound: 0, tokensProcessed: 0, usersProcessed: 0, errors: 0,
  });
});

describe('POST /oauth-apps/sync', () => {
  it('says Google Workspace is not connected instead of reporting an empty sync', async () => {
    isGoogleConnected.mockResolvedValue(false);
    const res = await sync();

    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    expect(JSON.stringify(res.body.error)).toMatch(/Google Workspace is not connected/);
    expect(syncAllTokens).not.toHaveBeenCalled();
  });

  it('syncs when Google Workspace is connected', async () => {
    isGoogleConnected.mockResolvedValue(true);
    const res = await sync();

    expect(res.status).toBe(200);
    expect(syncAllTokens).toHaveBeenCalledWith('org-1');
  });
});
