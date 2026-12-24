/**
 * An upload that answers 201 gives a link that serves, and an upload with no
 * assets location writes nothing.
 *
 * The upload route, the asset proxy, the storage service and s3.service (its
 * key building) are real. The AWS SDK client, Google Drive, the database and
 * the cache are stood in for; nothing calls storage or Google.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();
const ORG = '11111111-1111-4111-8111-111111111111';
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('company logo')]);
const JPEG = Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.from('a banner')]);

// ---- MinIO, through the real s3.service: the AWS SDK client is stood in for --
const objects = new Map<string, Buffer>();
const s3Sent: Array<{ type: string; input: any }> = [];
class Command { constructor(public input: any) {} }
class PutObjectCommand extends Command {}
class GetObjectCommand extends Command {}
class DeleteObjectCommand extends Command {}
class HeadObjectCommand extends Command {}
class ListObjectsV2Command extends Command {}
class CreateBucketCommand extends Command {}
jest.unstable_mockModule('@aws-sdk/client-s3', () => ({
  S3Client: class {
    async send(cmd: Command) {
      s3Sent.push({ type: cmd.constructor.name, input: cmd.input });
      const id = `${cmd.input.Bucket}/${cmd.input.Key}`;
      if (cmd instanceof PutObjectCommand) { objects.set(id, cmd.input.Body); return {}; }
      if (cmd instanceof GetObjectCommand) {
        const body = objects.get(id);
        if (!body) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
        return { Body: Readable.from([body]) };
      }
      return {};
    }
  },
  PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand, ListObjectsV2Command, CreateBucketCommand,
}));
jest.unstable_mockModule('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: async () => 'signed' }));

// ---- Google Drive ------------------------------------------------------------
const drive = { uploadFile: fn(), downloadAssetFile: fn(), testConnection: fn(), createFolder: fn(), deleteFile: fn() };
jest.unstable_mockModule('../services/google-drive.service.js', () => ({ googleDriveService: drive }));

// ---- Database: the rows these routes read and write ---------------------------
let settingsRow: Record<string, any> | null = null;
const assets = new Map<string, Record<string, any>>();
const query = fn();
function answer(raw: string, params: any[] = []): { rows: any[] } {
  const sql = raw.replace(/\s+/g, ' ');
  if (sql.includes('FROM media_asset_settings')) return { rows: settingsRow ? [settingsRow] : [] };
  if (sql.includes('INSERT INTO media_assets')) {
    const [organizationId, storageType, storagePath, name, filename, mimeType, sizeBytes, folderId, category, createdBy] = params;
    const row = {
      id: randomUUID(), organization_id: organizationId, storage_type: storageType, storage_path: storagePath, name, filename,
      mime_type: mimeType, size_bytes: sizeBytes, folder_id: folderId, category, access_token: randomUUID().replace(/-/g, ''),
      is_public: true, access_count: 0, created_by: createdBy,
    };
    assets.set(row.access_token, row);
    return { rows: [row] };
  }
  if (sql.includes('FROM media_assets WHERE access_token = $1')) {
    const row = assets.get(params[0]);
    return { rows: row ? [row] : [] };
  }
  return { rows: [] };
}

const cache = { get: fn(), set: fn(), invalidate: fn(), getStats: fn() };
const logged = { debug: fn(), info: fn(), warn: fn(), error: fn() };
const session = (req: any, _res: any, next: any) => {
  req.user = { userId: 'u-admin', email: 'admin@example.com', organizationId: ORG, role: 'user', permissions: ['admin:full'] };
  next();
};

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../services/media-asset-cache.service.js', () => ({ mediaAssetCacheService: cache }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: logged }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);

const { default: mediaRoutes } = await import('../routes/media-files.routes.js');
const { default: assetProxyRoutes } = await import('../routes/asset-proxy.routes.js');

function app(): Express {
  const a = express();
  a.use('/a', assetProxyRoutes);
  a.use('/api/v1/media-files', mediaRoutes);
  return a;
}

const upload = (buffer: Buffer, filename: string, contentType: string) =>
  request(app()).post('/api/v1/media-files/upload').attach('file', buffer, { filename, contentType });

const puts = () => s3Sent.filter((c) => c.type === 'PutObjectCommand');

beforeEach(() => {
  for (const f of [query, ...Object.values(drive), ...Object.values(cache), ...Object.values(logged)]) f.mockReset();
  objects.clear();
  assets.clear();
  s3Sent.length = 0;
  query.mockImplementation(async (sql: string, params: any[]) => answer(sql, params));
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue(undefined);
  settingsRow = { organization_id: ORG, storage_backend: 'minio', is_configured: true, allowed_mime_types: null, max_file_size_mb: 10 };
});

describe('MinIO: the link of an accepted upload serves, whatever the browser named the file', () => {
  it.each([
    ['no extension', 'Company Logo', PNG, 'image/png', 'png'],
    ['a non-ASCII extension', 'logo.pñg', PNG, 'image/png', 'png'],
    ['spaces and brackets', 'Banner (final v2).jpeg', JPEG, 'image/jpeg', 'jpg'],
    ['an extension that is not the type', 'photo.gif', PNG, 'image/png', 'png'],
  ])('%s', async (_label, filename, buffer, type, extension) => {
    const res = await upload(buffer, filename, type);
    expect(res.status).toBe(201);

    // The stored key takes its extension from the file's type.
    const key: string = res.body.data.storage_path;
    expect(key).toMatch(new RegExp(`^${ORG}/public/\\d{4}/\\d{2}/\\d+_[0-9a-f]+\\.${extension}$`));

    const served = await request(app()).get(`/a/${res.body.data.access_token}/x`);
    expect(served.status).toBe(200);
    expect(served.headers['content-type']).toBe(type);
    expect(Buffer.compare(served.body as Buffer, buffer)).toBe(0);
  });
});

describe('no assets location: the upload is refused and nothing is written', () => {
  it.each([
    ['no storage settings (an upload would go to Google Drive)', null],
    ['Google Drive set up with no Shared Drive or root folder', { storage_backend: 'google_drive', is_configured: true }],
    ['MinIO not yet configured', { storage_backend: 'minio', is_configured: false }],
  ])('%s', async (_label, row) => {
    settingsRow = row ? { organization_id: ORG, allowed_mime_types: null, ...row } : null;

    const res = await upload(PNG, 'logo.png', 'image/png');

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('not_configured');
    expect(res.body.error.message).toMatch(/Media storage is not set up/);
    expect(drive.uploadFile).not.toHaveBeenCalled();
    expect(puts()).toEqual([]);
    expect(query.mock.calls.some((c) => String(c[0]).includes('INSERT INTO media_assets'))).toBe(false);
  });

  it('Google Drive with an assets Shared Drive uploads there', async () => {
    settingsRow = { organization_id: ORG, storage_backend: 'google_drive', is_configured: true, drive_shared_drive_id: 'assets-drive' };
    drive.uploadFile.mockResolvedValue({ success: true, result: { storagePath: 'newDriveFileId0001' } });

    const res = await upload(PNG, 'logo.png', 'image/png');

    expect(res.status).toBe(201);
    expect(drive.uploadFile).toHaveBeenCalledWith(ORG, expect.any(Buffer), 'logo.png', 'image/png', 'assets-drive');
  });
});
