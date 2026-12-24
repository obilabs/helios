import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import express, { Express } from 'express';

// Mock database
const mockQuery = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    query: mockQuery,
  },
}));

// Mock logger
const mockLogger = {
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn(),
};
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: mockLogger }));

// Mock cache service
const mockCacheService = {
  get: jest.fn<(...args: any[]) => Promise<any>>(),
  set: jest.fn<(...args: any[]) => Promise<any>>(),
  invalidate: jest.fn<(...args: any[]) => Promise<any>>(),
  getStats: jest.fn<(...args: any[]) => Promise<any>>(),
};

jest.unstable_mockModule('../services/media-asset-cache.service.js', () => ({
  mediaAssetCacheService: mockCacheService,
}));

// Mock storage service
const mockStorageService = {
  getAssetFile: jest.fn<(...args: any[]) => Promise<any>>(),
  getSettings: jest.fn<(...args: any[]) => Promise<any>>(),
};

jest.unstable_mockModule('../services/media-asset-storage.service.js', () => ({
  mediaAssetStorageService: mockStorageService,
}));

// Import routes after mocking
const { default: assetProxyRoutes } = await import('../routes/asset-proxy.routes.js');

/** The first bytes of each served type. */
const IMAGES: Record<string, Buffer> = {
  'image/png': Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('png body')]),
  'image/jpeg': Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.from('jpeg body')]),
  'image/gif': Buffer.from('GIF89a gif body'),
  'image/webp': Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 body')]),
};

describe('Asset Proxy Routes', () => {
  let app: Express;

  const testAsset = {
    id: 'asset-uuid-123',
    organization_id: 'org-uuid',
    storage_type: 'google_drive',
    storage_path: 'file-id-1234567890',
    name: 'Test Image',
    filename: 'test-image.png',
    mime_type: 'image/png',
    size_bytes: 1024,
    folder_id: null as string | null,
    category: 'signatures',
    access_token: 'public-token-abc',
    is_public: true,
    access_count: 0,
    last_accessed_at: null as Date | null,
    created_by: 'user-uuid',
    created_at: new Date(),
    updated_at: new Date(),
  };

  const testFileContent = IMAGES['image/png'];

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/a', assetProxyRoutes);

    mockQuery.mockReset();
    jest.clearAllMocks();
    mockCacheService.get.mockResolvedValue(null);
    mockCacheService.getStats.mockResolvedValue({ connected: true, keyCount: 10 });
    mockStorageService.getSettings.mockResolvedValue({ cacheTtlSeconds: 3600 });
  });

  describe('GET /a/_health', () => {
    it('should return health status', async () => {
      const response = await request(app).get('/a/_health').expect(200);

      expect(response.body).toEqual({ data: { service: 'asset-proxy', cache: { connected: true, key_count: 10 } } });
    });
  });

  describe('GET /a/:token', () => {
    it('should return 404 for non-existent asset', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await request(app).get('/a/non-existent-token').expect(404);

      expect(response.body).toEqual({ error: { code: 'not_found', message: 'Asset not found.' } });
      expect(mockStorageService.getAssetFile).not.toHaveBeenCalled();
    });

    it('should serve asset from cache on cache hit', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [testAsset] });
      mockQuery.mockResolvedValueOnce({ rows: [] }); // access stats
      mockCacheService.get.mockResolvedValueOnce({ data: testFileContent, mimeType: 'image/png', cachedAt: new Date() });

      const response = await request(app).get(`/a/${testAsset.access_token}`).expect(200);

      expect(response.headers['content-type']).toBe('image/png');
      expect(response.headers['x-cache']).toBe('HIT');
      expect(response.headers['cache-control']).toBe('public, max-age=3600');
      expect(response.body).toEqual(testFileContent);
      expect(mockStorageService.getAssetFile).not.toHaveBeenCalled();
      // The columns keep their own names: the statement renames none.
      expect(mockQuery.mock.calls[0][0]).not.toMatch(/"[a-z]+[A-Z]\w*"/);
    });

    it('should fetch from storage on cache miss, and cache the type read from the file', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [testAsset] });
      mockQuery.mockResolvedValueOnce({ rows: [] });
      mockStorageService.getAssetFile.mockResolvedValueOnce({ status: 'ok', data: testFileContent });

      const response = await request(app).get(`/a/${testAsset.access_token}`).expect(200);

      expect(response.headers['content-type']).toBe('image/png');
      expect(response.headers['x-cache']).toBe('MISS');
      expect(response.body).toEqual(testFileContent);
      expect(mockStorageService.getAssetFile).toHaveBeenCalledWith('org-uuid', 'file-id-1234567890', 'google_drive');
      expect(mockCacheService.set).toHaveBeenCalledWith(testAsset.access_token, testFileContent, 'image/png', 3600);
    });

    it('should return 403 for non-public assets', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ ...testAsset, is_public: false }] });

      const response = await request(app).get(`/a/${testAsset.access_token}`).expect(403);

      expect(response.body).toEqual({ error: { code: 'forbidden', message: 'This asset is not public.' } });
    });

    it('should return 404 when storage says the file is outside the assets location', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [testAsset] });
      mockStorageService.getAssetFile.mockResolvedValueOnce({ status: 'outside' });

      const response = await request(app).get(`/a/${testAsset.access_token}`).expect(404);

      expect(response.body).toEqual({ error: { code: 'not_found', message: 'Asset not found.' } });
      expect(mockCacheService.set).not.toHaveBeenCalled();
    });

    it('should return 503 when storage is unavailable', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [testAsset] });
      mockStorageService.getAssetFile.mockResolvedValueOnce({ status: 'unavailable' });

      const response = await request(app).get(`/a/${testAsset.access_token}`).expect(503);

      expect(response.body).toEqual({ error: { code: 'unavailable', message: 'Storage is temporarily unavailable.' } });
    });

    it('should handle server errors gracefully, logging fixed text only', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [testAsset] });
      mockCacheService.get.mockRejectedValueOnce(new Error('Unexpected error'));

      const response = await request(app).get(`/a/${testAsset.access_token}`).expect(500);

      expect(response.body).toEqual({ error: { code: 'internal_error', message: 'Something went wrong.' } });
      const logged = JSON.stringify(Object.values(mockLogger).flatMap((f) => (f as jest.Mock).mock.calls));
      expect(logged).not.toContain('Unexpected error');
      expect(logged).not.toContain(testAsset.access_token);
    });
  });

  describe('GET /a/:token/:filename', () => {
    it('should serve asset with filename in URL', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [testAsset] });
      mockQuery.mockResolvedValueOnce({ rows: [] });
      mockCacheService.get.mockResolvedValueOnce({ data: testFileContent, mimeType: 'image/png', cachedAt: new Date() });

      const response = await request(app).get(`/a/${testAsset.access_token}/custom-name.png`).expect(200);

      expect(response.headers['content-type']).toBe('image/png');
      expect(response.body).toEqual(testFileContent);
    });
  });

  describe('Rate Limiting', () => {
    it('should allow requests within rate limit', async () => {
      mockCacheService.get.mockResolvedValue({ data: testFileContent, mimeType: 'image/png', cachedAt: new Date() });
      mockQuery.mockResolvedValue({ rows: [testAsset] });

      for (let i = 0; i < 5; i++) {
        await request(app).get(`/a/${testAsset.access_token}`).expect(200);
      }
    });
  });

  describe('Access Tracking', () => {
    it('should increment access count asynchronously', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [testAsset] });
      mockQuery.mockResolvedValueOnce({ rows: [] });
      mockCacheService.get.mockResolvedValueOnce({ data: testFileContent, mimeType: 'image/png', cachedAt: new Date() });

      await request(app).get(`/a/${testAsset.access_token}`).expect(200);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('UPDATE media_assets'), [testAsset.id]);
    });
  });

  describe('Content Headers', () => {
    it('should set Content-Length header', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [testAsset] });
      mockQuery.mockResolvedValueOnce({ rows: [] });
      mockCacheService.get.mockResolvedValueOnce({ data: testFileContent, mimeType: 'image/png', cachedAt: new Date() });

      const response = await request(app).get(`/a/${testAsset.access_token}`).expect(200);

      expect(response.headers['content-length']).toBe(testFileContent.length.toString());
    });

    it('should set Cache-Control header from the organization settings', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [testAsset] });
      mockQuery.mockResolvedValueOnce({ rows: [] });
      mockStorageService.getAssetFile.mockResolvedValueOnce({ status: 'ok', data: testFileContent });
      mockStorageService.getSettings.mockResolvedValueOnce({ cacheTtlSeconds: 7200 });

      const response = await request(app).get(`/a/${testAsset.access_token}`).expect(200);

      expect(response.headers['cache-control']).toBe('public, max-age=7200');
    });
  });

  describe('File types: the type is read from the file, never the stored column', () => {
    it.each(Object.entries(IMAGES))('serves %s', async (mime, data) => {
      // The stored column says something else: it is not used.
      mockQuery.mockResolvedValueOnce({ rows: [{ ...testAsset, mime_type: 'application/octet-stream' }] });
      mockQuery.mockResolvedValueOnce({ rows: [] });
      mockStorageService.getAssetFile.mockResolvedValueOnce({ status: 'ok', data });

      const response = await request(app).get(`/a/${testAsset.access_token}`).expect(200);

      expect(response.headers['content-type']).toBe(mime);
    });

    it.each([
      ['text/html', Buffer.from('<html><script>alert(1)</script></html>')],
      ['text/javascript', Buffer.from('fetch("/api/v1/me")')],
      ['image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')],
      ['application/pdf', Buffer.from('%PDF-1.7')],
      ['video/mp4', Buffer.from('....ftypmp42')],
    ])('refuses a %s file, whatever the stored column says', async (mime, data) => {
      mockQuery.mockResolvedValueOnce({ rows: [{ ...testAsset, mime_type: mime }] });
      mockStorageService.getAssetFile.mockResolvedValueOnce({ status: 'ok', data });

      const response = await request(app).get(`/a/${testAsset.access_token}`).expect(404);

      expect(response.headers['content-type']).toMatch(/^application\/json/);
      expect(mockCacheService.set).not.toHaveBeenCalled();
    });

    it('refuses a cached entry that is not a served image', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [testAsset] });
      mockCacheService.get.mockResolvedValueOnce({ data: Buffer.from('<html></html>'), mimeType: 'image/png', cachedAt: new Date() });

      await request(app).get(`/a/${testAsset.access_token}`).expect(404);
    });
  });
});
