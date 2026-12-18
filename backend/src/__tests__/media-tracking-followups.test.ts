/**
 * Follow-ups on the media and tracking routes, through the real routers and
 * services with the database, MinIO, Drive and the cache stood in for.
 *
 *   tracking figures     a failed query answers 500, never a set of zeros
 *   /a (asset proxy)     the health check and the rate limit's 429 carry the asset headers
 *   upload               Drive set up with no assets location still answers 409, and is
 *                        not switched to MinIO
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const fn = () => jest.fn<(...a: any[]) => any>();
const query = fn();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
const logged = { debug: fn(), info: fn(), warn: fn(), error: fn() };
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: logged }));
const cache = { get: fn(), set: fn(), invalidate: fn(), getStats: fn() };
jest.unstable_mockModule('../services/media-asset-cache.service.js', () => ({ mediaAssetCacheService: cache }));
const s3 = { initialize: fn(), listFiles: fn(), uploadFile: fn(), downloadFile: fn(), deleteFile: fn() };
jest.unstable_mockModule('../services/s3.service.js', () => ({ s3Service: s3 }));
const drive = { createFolder: fn(), uploadFile: fn(), assetLocationOf: fn(), testConnection: fn(), downloadAssetFile: fn(), deleteFile: fn() };
jest.unstable_mockModule('../services/google-drive.service.js', () => ({ googleDriveService: drive }));

const ORG = '00000000-0000-4000-8000-00000000000a';
const session = (req: any, _res: any, next: any) => {
  req.user = { userId: '00000000-0000-4000-8000-00000000000b', organizationId: ORG, role: 'user', permissions: ['admin:full'] };
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));

const { default: trackingAnalyticsRoutes } = await import('../routes/tracking-analytics.routes.js');
const { default: assetProxyRoutes } = await import('../routes/asset-proxy.routes.js');
const { default: mediaRoutes } = await import('../routes/media-files.routes.js');
const { ASSET_RESPONSE_HEADERS } = await import('../lib/asset-images.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/a', assetProxyRoutes);
  a.use('/api/v1', session);
  a.use('/api/v1/media-files', mediaRoutes);
  a.use('/api/v1', trackingAnalyticsRoutes);
  return a;
}

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const DB_TEXT = ['relation', '"signature_tracking_events"', 'does not exist'].join(' ');

beforeEach(() => {
  for (const f of [query, ...Object.values(logged), ...Object.values(cache), ...Object.values(s3), ...Object.values(drive)]) f.mockReset();
  query.mockResolvedValue({ rows: [] });
  cache.getStats.mockResolvedValue({ connected: true, keyCount: 0 });
  cache.get.mockResolvedValue(null);
});

describe('tracking figures: a failed query is an error, never zeros', () => {
  const ROUTES = [
    '/api/v1/tracking/my-stats',
    '/api/v1/tracking/my-stats/daily',
    '/api/v1/admin/tracking/organization-stats',
    '/api/v1/admin/tracking/trend',
    '/api/v1/admin/tracking/peak-hours',
    '/api/v1/admin/tracking/devices',
    '/api/v1/admin/tracking/inactive-users',
  ];

  it.each(ROUTES)('%s: 500 in fixed text, no figures', async (path) => {
    query.mockRejectedValue(new Error(DB_TEXT));
    const res = await request(app()).get(path);
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('internal_error');
    expect(res.body.data).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('does not exist');
    expect(JSON.stringify(logged.error.mock.calls)).not.toContain('does not exist');
  });
});

describe('asset proxy: every answer carries the asset headers', () => {
  const hasAssetHeaders = (res: request.Response) => {
    for (const [name, value] of Object.entries(ASSET_RESPONSE_HEADERS)) {
      expect(res.headers[name.toLowerCase()]).toBe(value);
    }
  };

  it('the health check', async () => {
    const res = await request(app()).get('/a/_health');
    expect(res.status).toBe(200);
    hasAssetHeaders(res);
  });

  it('the rate limit refusal (429)', async () => {
    const a = app();
    let last: request.Response | undefined;
    for (let i = 0; i < 101; i++) last = await request(a).get('/a/unknown-token');
    expect(last!.status).toBe(429);
    hasAssetHeaders(last!);
  });
});

describe('upload: storage set up as Drive with no assets location', () => {
  it('still answers 409 and is not switched to MinIO', async () => {
    query.mockImplementation(async (text: string) => {
      if (text.includes('FROM media_asset_settings')) {
        return { rows: [{ organization_id: ORG, storage_backend: 'google_drive', drive_shared_drive_id: null, drive_root_folder_id: null, is_configured: true }] };
      }
      return { rows: [] };
    });
    s3.initialize.mockResolvedValue(undefined);
    s3.listFiles.mockResolvedValue([]);

    const res = await request(app()).post('/api/v1/media-files/upload').attach('file', PNG, 'logo.png');
    expect([res.status, res.body.error?.code]).toEqual([409, 'not_configured']);
    expect(s3.initialize).not.toHaveBeenCalled();
    expect(drive.uploadFile).not.toHaveBeenCalled();
    expect(query.mock.calls.some(([t]) => String(t).includes('INSERT INTO media_asset_settings'))).toBe(false);
  });
});
