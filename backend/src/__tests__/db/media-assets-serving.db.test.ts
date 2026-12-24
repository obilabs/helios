/**
 * Uploads record who made them, and the public asset proxy serves an upload
 * from the assets location, against a real database (CI "Seed Schema
 * Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 *   POST /api/v1/media-files/upload   media_assets.created_by is the session's account
 *   GET  /a/:token                     the row, the storage settings and the access count
 *
 * The session, MinIO (s3.service), the asset cache and Google Drive are stood
 * in for; the routers, the storage service and the SQL are real.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const account = randomUUID();
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('logo')]);

const session = (req: any, _res: any, next: any) => {
  req.user = { userId: account, organizationId: org, role: 'user', permissions: ['admin:full'] };
  next();
};
jest.unstable_mockModule('../../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));

const stored = new Map<string, Buffer>();
const downloads: string[] = [];
jest.unstable_mockModule('../../services/s3.service.js', () => ({
  s3Service: {
    uploadFile: async (buffer: Buffer, meta: any, isPublic: boolean) => {
      const key = `${meta.organizationId}/${meta.category}/2026/12/${Date.now()}_${randomUUID().slice(0, 8)}.png`;
      if (isPublic) stored.set(key, buffer);
      return { success: true, key, url: 'unused' };
    },
    downloadFile: async (key: string, isPublic: boolean) => {
      downloads.push(key);
      return isPublic ? stored.get(key) ?? null : null;
    },
    initialize: async (): Promise<void> => undefined,
    listFiles: async (): Promise<string[]> => [],
    deleteFile: async () => true,
  },
}));
jest.unstable_mockModule('../../services/media-asset-cache.service.js', () => ({
  mediaAssetCacheService: {
    get: async (): Promise<null> => null,
    set: async (): Promise<void> => undefined,
    invalidate: async (): Promise<void> => undefined,
    getStats: async () => ({ connected: false }),
  },
}));
jest.unstable_mockModule('../../services/google-drive.service.js', () => ({
  googleDriveService: { testConnection: async () => ({ success: false }) },
}));

const { db } = await import('../../database/connection.js');
const { default: mediaRoutes } = await import('../../routes/media-files.routes.js');
const { default: assetProxyRoutes } = await import('../../routes/asset-proxy.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/a', assetProxyRoutes);
  a.use('/api/v1/media-files', mediaRoutes);
  return a;
}

run('media uploads and the asset proxy (real database)', () => {
  beforeAll(async () => {
    await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [org, `Media serving ${org.slice(0, 8)}`]);
    await db.query(
      `INSERT INTO media_asset_settings (organization_id, storage_backend, is_configured) VALUES ($1, 'minio', true)`,
      [org],
    );
  });

  afterAll(async () => {
    await db.query('DELETE FROM media_assets WHERE organization_id = $1', [org]);
    await db.query('DELETE FROM media_asset_settings WHERE organization_id = $1', [org]);
    await db.close();
  });

  it('an upload records the signed-in account as created_by, and the proxy serves it', async () => {
    const uploaded = await request(app()).post('/api/v1/media-files/upload')
      .attach('file', PNG, { filename: 'logo.png', contentType: 'image/png' });
    expect(uploaded.status).toBe(201);
    expect(uploaded.body.data.created_by).toBe(account);

    const row = (await db.query('SELECT created_by, mime_type, storage_type, storage_path, access_token FROM media_assets WHERE id = $1',
      [uploaded.body.data.id])).rows[0];
    expect([row.created_by, row.mime_type, row.storage_type]).toEqual([account, 'image/png', 'minio']);
    expect(row.storage_path.startsWith(`${org}/public/`)).toBe(true);

    const served = await request(app()).get(`/a/${row.access_token}/logo.png`);
    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toBe('image/png');
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(served.body as Buffer, PNG)).toBe(0);

    // The access count is kept (written without waiting for it).
    let count = 0;
    for (let i = 0; i < 20 && count === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
      count = (await db.query('SELECT access_count FROM media_assets WHERE id = $1', [uploaded.body.data.id])).rows[0].access_count;
    }
    expect(count).toBe(1);
  });

  it('a row whose path is outside the media uploads is not served, and nothing is fetched', async () => {
    const outside = `${org}/profile/2026/12/photo.png`;
    stored.set(outside, PNG);
    const r = await db.query(
      `INSERT INTO media_assets (organization_id, storage_type, storage_path, name, filename, mime_type)
       VALUES ($1, 'minio', $2, 'Outside', 'photo.png', 'image/png') RETURNING access_token`,
      [org, outside],
    );
    downloads.length = 0;

    const res = await request(app()).get(`/a/${r.rows[0].access_token}`);

    expect(res.status).toBe(404);
    expect(downloads).toEqual([]);
  });
});
