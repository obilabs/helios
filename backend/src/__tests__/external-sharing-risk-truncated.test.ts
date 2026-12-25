/**
 * GET /external-sharing/risk/:level scans at most 500 files. When the scan
 * stops at that limit, or cannot list an account, the answer says so instead of
 * passing the partial list off as complete.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn(async () => ({ rows: [] })) } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', organizationId: 'org-1', permissions: ['admin:full'] };
    next();
  },
}));

const { driveSharingAuditService } = await import('../services/drive-sharing-audit.service.js');
const { default: router } = await import('../routes/external-sharing.routes.js');

const share = (fileId: string, riskLevel: 'high' | 'low') => ({ file_id: fileId, file_name: fileId, risk_level: riskLevel } as any);

function scanAnswers(truncated: boolean, accounts_not_scanned: Array<{ email: string; reason: string }> = []) {
  jest.spyOn(driveSharingAuditService, 'scanForExternalSharing').mockResolvedValue({
    success: true,
    shares: [share('f1', 'high'), share('f2', 'low'), share('f3', 'high')],
    summary: { truncated, accounts_not_scanned } as any,
  });
}

beforeEach(() => jest.restoreAllMocks());

describe('getSharesByRiskLevel', () => {
  it('passes the scan\'s truncated flag and unscanned accounts through', async () => {
    scanAnswers(true, [{ email: 'b@example.com', reason: 'File limit reached before this account' }]);
    const r = await driveSharingAuditService.getSharesByRiskLevel('org-1', 'high');
    expect(r.shares?.map((s) => s.file_id)).toEqual(['f1', 'f3']);
    expect(r.truncated).toBe(true);
    expect(r.accounts_not_scanned).toEqual([{ email: 'b@example.com', reason: 'File limit reached before this account' }]);
  });

  it('a complete scan says it is complete', async () => {
    scanAnswers(false);
    const r = await driveSharingAuditService.getSharesByRiskLevel('org-1', 'high');
    expect(r.truncated).toBe(false);
    expect(r.accounts_not_scanned).toEqual([]);
  });
});

describe('GET /risk/:level', () => {
  const app = () => express().use(express.json()).use('/api/v1/external-sharing', router);

  it('answers with truncated and the accounts not scanned', async () => {
    scanAnswers(true, [{ email: 'b@example.com', reason: 'File limit reached before this account' }]);
    const res = await request(app()).get('/api/v1/external-sharing/risk/high');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ truncated: true });
    expect(res.body.data.shares).toHaveLength(2);
    expect(res.body.data.accounts_not_scanned).toHaveLength(1);
  });
});
