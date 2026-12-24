/**
 * The public asset proxy (/a) serves only images from inside the
 * organization's assets location, whatever a media_assets row says.
 *
 * The router, the storage service and the Google Drive service are real; the
 * database, the cache, the Drive API client and MinIO (s3.service) are stood
 * in for, so each case can assert what was fetched. Nothing calls Google or
 * storage.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';

const fn = () => jest.fn<(...a: any[]) => any>();

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
const ASSETS_DRIVE = 'assets-shared-drive-0001';
const ROOT_FOLDER = 'assets-root-folder-0001';

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('a signature logo')]);
const JPEG = Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.from('a banner')]);
const HTML = Buffer.from('<!doctype html><script>fetch("/api/v1/me")</script>');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

// ---- Database: one answer per statement ------------------------------------
const rows: Record<string, any> = {};
let settingsRow: Record<string, any> | null = null;
const query = fn();
function answer(raw: string, params: any[] = []): { rows: any[] } {
  const sql = raw.replace(/\s+/g, ' ');
  if (sql.includes('FROM media_assets WHERE access_token = $1')) return { rows: rows[params[0]] ? [rows[params[0]]] : [] };
  if (sql.includes('FROM media_asset_settings')) return { rows: settingsRow ? [settingsRow] : [] };
  if (sql.includes('SELECT service_account_key FROM gw_credentials')) return { rows: [{ service_account_key: 'stored' }] };
  if (sql.includes('SELECT admin_email FROM gw_credentials')) return { rows: [{ admin_email: 'admin@example.com' }] };
  return { rows: [] };
}

// ---- Google Drive API client ------------------------------------------------
/** Drive's metadata for each file id; content for `alt: 'media'`. */
const driveFiles: Record<string, { driveId?: string; parents?: string[]; trashed?: boolean; mimeType?: string; content?: Buffer }> = {};
const driveGet = fn();
const fakeDrive = { files: { get: driveGet } };
const mediaReads = () => driveGet.mock.calls.filter((c) => c[0]?.alt === 'media').map((c) => c[0].fileId);
const subjects: string[] = [];

jest.unstable_mockModule('googleapis', () => ({ google: { drive: () => fakeDrive } }));
jest.unstable_mockModule('google-auth-library', () => ({
  JWT: class { constructor(o: any) { subjects.push(o.subject); } },
}));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  decodeServiceAccountKey: () => ({ client_email: 'sa@example.iam.gserviceaccount.com', private_key: 'k' }),
}));
jest.unstable_mockModule('../lib/google-delegation-subject.js', () => ({ userClient: fn() }));

// ---- MinIO ------------------------------------------------------------------
const s3 = { downloadFile: fn(), uploadFile: fn(), deleteFile: fn(), initialize: fn(), listFiles: fn() };
jest.unstable_mockModule('../services/s3.service.js', () => ({ s3Service: s3 }));

// ---- Cache, logger -----------------------------------------------------------
const cache = { get: fn(), set: fn(), invalidate: fn(), getStats: fn() };
jest.unstable_mockModule('../services/media-asset-cache.service.js', () => ({ mediaAssetCacheService: cache }));
const logged = { debug: fn(), info: fn(), warn: fn(), error: fn() };
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: logged }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));

const { default: assetProxyRoutes } = await import('../routes/asset-proxy.routes.js');

function app(): Express {
  const a = express();
  a.use('/a', assetProxyRoutes);
  return a;
}

/** A media_assets row reachable at /a/<token>. */
function asset(token: string, storageType: string, storagePath: string, mimeType = 'image/png', org = ORG) {
  rows[token] = {
    id: `id-${token}`, organization_id: org, storage_type: storageType, storage_path: storagePath, name: token, filename: 'logo.png',
    mime_type: mimeType, is_public: true, access_token: token,
  };
}

const driveSettings = (extra: Record<string, any> = {}) => {
  settingsRow = { organization_id: ORG, storage_backend: 'google_drive', drive_shared_drive_id: ASSETS_DRIVE, drive_root_folder_id: null,
    cache_ttl_seconds: 600, max_file_size_mb: 10, allowed_mime_types: null, is_configured: true, ...extra };
};

beforeEach(() => {
  for (const f of [query, driveGet, ...Object.values(s3), ...Object.values(cache), ...Object.values(logged)]) f.mockReset();
  for (const k of Object.keys(rows)) delete rows[k];
  for (const k of Object.keys(driveFiles)) delete driveFiles[k];
  subjects.length = 0;
  query.mockImplementation(async (sql: string, params: any[]) => answer(sql, params));
  driveGet.mockImplementation(async (params: any) => {
    const file = driveFiles[params.fileId];
    if (!file) throw Object.assign(new Error('File not found'), { code: 404 });
    if (params.alt === 'media') return { data: file.content!.buffer.slice(file.content!.byteOffset, file.content!.byteOffset + file.content!.length) };
    return { data: { id: params.fileId, name: 'f', size: '10', mimeType: file.mimeType ?? 'image/png', driveId: file.driveId, parents: file.parents, trashed: !!file.trashed } };
  });
  s3.downloadFile.mockResolvedValue(PNG);
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue(undefined);
  driveSettings();
});

const get = (token: string) => request(app()).get(`/a/${token}/logo.png`);

/** The headers every image answer carries. */
function expectImageHeaders(res: request.Response, type: string) {
  expect(res.headers['content-type']).toBe(type);
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['content-security-policy']).toBe("default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
  expect(res.headers['content-disposition']).toBe('inline');
}

describe('asset proxy: Google Drive', () => {
  it('serves an upload on the assets Shared Drive (existing signature images keep working)', async () => {
    driveFiles['uploadedFileId0001'] = { driveId: ASSETS_DRIVE, parents: ['signatures-folder'], content: PNG };
    asset('drive-upload', 'google_drive', 'uploadedFileId0001');

    const res = await get('drive-upload');

    expect(res.status).toBe(200);
    expectImageHeaders(res, 'image/png');
    expect(Buffer.compare(res.body as Buffer, PNG)).toBe(0);
    expect(mediaReads()).toEqual(['uploadedFileId0001']);
    // Location checked from Drive's own metadata, as the stored admin subject.
    expect(driveGet.mock.calls[0][0]).toMatchObject({ fileId: 'uploadedFileId0001', fields: expect.stringContaining('driveId') });
    expect(subjects).toEqual(['admin@example.com']);
  });

  it('serves an upload under the assets root folder (a folder below it)', async () => {
    driveSettings({ drive_shared_drive_id: null, drive_root_folder_id: ROOT_FOLDER });
    driveFiles['nestedFileId00001'] = { parents: ['banners-folder'], content: JPEG };
    driveFiles['banners-folder'] = { parents: [ROOT_FOLDER] };
    asset('drive-nested', 'google_drive', 'nestedFileId00001', 'image/jpeg');

    const res = await get('drive-nested');

    expect(res.status).toBe(200);
    expectImageHeaders(res, 'image/jpeg');
  });

  it('does not serve a Drive file outside the assets drive or folder, and never reads its content', async () => {
    driveFiles['someonesPrivateFile'] = { driveId: 'another-shared-drive', parents: ['x'], mimeType: 'application/pdf', content: Buffer.from('%PDF-1.7 payroll') };
    driveFiles['myDriveFile000001'] = { parents: ['my-drive-root'], content: PNG };
    driveFiles['my-drive-root'] = {};
    asset('drive-elsewhere', 'google_drive', 'someonesPrivateFile', 'image/png');
    asset('drive-mydrive', 'google_drive', 'myDriveFile000001');

    for (const token of ['drive-elsewhere', 'drive-mydrive']) {
      const res = await get(token);
      expect([token, res.status, res.body]).toEqual([token, 404, { error: { code: 'not_found', message: 'Asset not found.' } }]);
    }
    expect(mediaReads()).toEqual([]);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('does not serve a trashed file, or any file when no assets location is set', async () => {
    driveFiles['trashedFileId0001'] = { driveId: ASSETS_DRIVE, trashed: true, content: PNG };
    asset('drive-trashed', 'google_drive', 'trashedFileId0001');
    expect((await get('drive-trashed')).status).toBe(404);

    driveSettings({ drive_shared_drive_id: null, drive_root_folder_id: null });
    driveFiles['anyFileId00000001'] = { driveId: ASSETS_DRIVE, content: PNG };
    asset('drive-unset', 'google_drive', 'anyFileId00000001');
    expect((await get('drive-unset')).status).toBe(404);
    expect(mediaReads()).toEqual([]);
  });

  it('fetches nothing for a path that is not a Drive file id', async () => {
    asset('drive-badpath', 'google_drive', '../../etc/passwd');
    expect((await get('drive-badpath')).status).toBe(404);
    expect(driveGet).not.toHaveBeenCalled();
  });

  it('refuses a non-image file in the assets drive, whatever type the row stores', async () => {
    driveFiles['htmlFileId0000001'] = { driveId: ASSETS_DRIVE, mimeType: 'text/html', content: HTML };
    asset('drive-html', 'google_drive', 'htmlFileId0000001', 'text/html');
    driveFiles['scriptFileId00001'] = { driveId: ASSETS_DRIVE, mimeType: 'image/png', content: HTML };
    asset('drive-script-as-png', 'google_drive', 'scriptFileId00001', 'image/png');

    for (const token of ['drive-html', 'drive-script-as-png']) {
      const res = await get(token);
      expect([token, res.status]).toEqual([token, 404]);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
    }
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('refuses SVG by default', async () => {
    driveFiles['svgFileId00000001'] = { driveId: ASSETS_DRIVE, mimeType: 'image/svg+xml', content: SVG };
    asset('drive-svg', 'google_drive', 'svgFileId00000001', 'image/svg+xml');

    const res = await get('drive-svg');

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).not.toMatch(/svg/);
  });

  it('refuses SVG even when the organization lists it as an upload type', async () => {
    driveSettings({ allowed_mime_types: ['image/png', 'image/svg+xml'] });
    driveFiles['svgFileId00000002'] = { driveId: ASSETS_DRIVE, content: SVG };
    asset('drive-svg-listed', 'google_drive', 'svgFileId00000002', 'image/svg+xml');

    expect((await get('drive-svg-listed')).status).toBe(404);
  });

  it('logs fixed text and the organization id at most: no token, path or what Google said', async () => {
    driveGet.mockRejectedValue(new Error('Drive said something private'));
    asset('drive-down-token', 'google_drive', 'downFileId0000001');

    expect((await get('drive-down-token')).status).toBe(503);
    const lines = JSON.stringify(Object.values(logged).flatMap((f) => f.mock.calls));
    for (const secret of ['Drive said something private', 'drive-down-token', 'downFileId0000001']) expect(lines).not.toContain(secret);
  });
});

describe('asset proxy: MinIO', () => {
  const uploadedKey = `${ORG}/public/2026/12/1765000000000_0123456789abcdef.png`;

  beforeEach(() => {
    settingsRow = { organization_id: ORG, storage_backend: 'minio', cache_ttl_seconds: 600, allowed_mime_types: null, is_configured: true };
  });

  it('serves an upload from the public bucket (existing signature images keep working)', async () => {
    asset('minio-upload', 'minio', uploadedKey);

    const res = await get('minio-upload');

    expect(res.status).toBe(200);
    expectImageHeaders(res, 'image/png');
    expect(s3.downloadFile.mock.calls).toEqual([[uploadedKey, true]]);
  });

  it('does not serve, or fetch, a key outside the organization\'s media uploads', async () => {
    const outside = [
      `${OTHER_ORG}/public/2026/12/1765000000000_0123456789abcdef.png`,
      `${ORG}/profile/2026/12/1765000000000_0123456789abcdef.png`,
      `${ORG}/public/../profile/photo.png`,
      'backups/db.sql',
    ];
    outside.forEach((key, i) => asset(`minio-out-${i}`, 'minio', key));

    for (let i = 0; i < outside.length; i++) {
      const res = await get(`minio-out-${i}`);
      expect([outside[i], res.status]).toEqual([outside[i], 404]);
    }
    expect(s3.downloadFile).not.toHaveBeenCalled();
  });

  it('refuses a non-image object, whatever type the row stores', async () => {
    s3.downloadFile.mockResolvedValue(HTML);
    asset('minio-html', 'minio', `${ORG}/public/2026/12/1765000000000_0123456789abcdef.html`, 'text/html');

    expect((await get('minio-html')).status).toBe(404);
  });
});

describe('asset proxy: other storage types and the headers on every answer', () => {
  it('serves nothing from a storage type it does not know', async () => {
    asset('local-file', 'local', '/var/lib/helios/secret.png');
    expect((await get('local-file')).status).toBe(404);
    expect(driveGet).not.toHaveBeenCalled();
    expect(s3.downloadFile).not.toHaveBeenCalled();
  });

  it('a refusal also carries nosniff and the restrictive policy', async () => {
    const res = await get('no-such-token');
    expect(res.status).toBe(404);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  });
});
