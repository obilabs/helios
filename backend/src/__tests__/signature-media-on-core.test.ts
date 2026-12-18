/**
 * The media library (/api/v1/media-files) and the tracking figures
 * (/api/v1/tracking/my-stats*, /api/v1/admin/tracking/*, /api/v1/settings/tracking)
 * answer core's reply shapes (7c-5b): `{ data }`, `{ data, next_cursor }` and
 * `{ error: { code, message, details? } }`, with the statuses they had.
 *
 * The database, the session check, the target rule, storage, Google Drive and
 * the analytics services are mocked; the routers, `requirePermission`, multer
 * and the reply helpers are real. The status table pins every status the old
 * bodies had, so it passes before and after the move; the body assertions are
 * the move. The public asset proxy (/a) and tracking pixel (/api/t) live in
 * sent mail: their replies are pinned here as they were.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();

const query = fn();
const storage: Record<string, any> = {};
for (const m of ['getSettings', 'updateSettings', 'uploadFile', 'deleteFile', 'getFile', 'createFolder', 'getStatus', 'setupStorage']) storage[m] = fn();
const cache: Record<string, any> = {};
for (const m of ['get', 'set', 'invalidate', 'getStats']) cache[m] = fn();
const drive = { testConnection: fn() };
const mine: Record<string, any> = {};
for (const m of ['getMyStats', 'getDailyStats', 'getQuickSummary']) mine[m] = fn();
const admin: Record<string, any> = {};
for (const m of ['getOrganizationStats', 'getUserStats', 'getEngagementTrend', 'getOrgPeakHours', 'getOrgDeviceStats', 'getInactiveTrackedUsers']) admin[m] = fn();
const pixels = { recordEvent: fn(), recordUserEvent: fn() };
const logged = { debug: fn(), info: fn(), warn: fn(), error: fn() };

const SESSIONS: Record<string, any> = {
  admin: { userId: 'u-admin', email: 'admin@example.com', organizationId: 'org-1', permissions: ['admin:full'] },
  member: { userId: 'u-member', email: 'member@example.com', organizationId: 'org-1', permissions: [] },
};

const authenticate = (req: any, res: any, next: any) => {
  const who = req.headers['x-as'];
  if (!who) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  req.user = { ...SESSIONS[who as string], role: 'user' };
  next();
};

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: logged }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: authenticate, requireAuth: authenticate }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../services/media-asset-storage.service.js', () => ({
  mediaAssetStorageService: storage,
  DEFAULT_ALLOWED_MIME_TYPES: ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/x-icon'],
}));
jest.unstable_mockModule('../services/media-asset-cache.service.js', () => ({ mediaAssetCacheService: cache }));
jest.unstable_mockModule('../services/google-drive.service.js', () => ({ googleDriveService: drive }));
jest.unstable_mockModule('../services/user-analytics.service.js', () => ({ userAnalyticsService: mine }));
jest.unstable_mockModule('../services/admin-analytics.service.js', () => ({ adminAnalyticsService: admin }));
jest.unstable_mockModule('../services/tracking-events.service.js', () => ({ trackingEventsService: pixels }));

const { default: mediaRoutes } = await import('../routes/media-files.routes.js');
const { default: trackingAnalyticsRoutes } = await import('../routes/tracking-analytics.routes.js');
const { default: assetProxyRoutes } = await import('../routes/asset-proxy.routes.js');
const { default: trackingRoutes } = await import('../routes/tracking.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  // As api-mount: the public routes first, then the session check before every /api/v1 router.
  a.use('/a', assetProxyRoutes);
  a.use('/api/t', trackingRoutes);
  a.use('/api/v1', authenticate);
  a.use('/api/v1/media-files', mediaRoutes);
  a.use('/api/v1', trackingAnalyticsRoutes);
  return a;
}

// Built at run time so no fixture looks like real data.
const DB_TEXT = ['relation', '"media_assets"', 'does not exist'].join(' ');
const STORAGE_TEXT = ['The specified bucket', 'does not exist'].join(' ');
const GOOGLE_TEXT = ['Drive API has not been used', 'in project'].join(' ');
const CAUGHT = [DB_TEXT, STORAGE_TEXT, GOOGLE_TEXT];

const ID = '11111111-1111-4111-8111-111111111111';
const FOLDER_ID = '22222222-2222-4222-8222-222222222222';
const asset = (id: string, name = 'Logo'): Record<string, any> => ({
  id, organizationId: 'org-1', storageType: 'google_drive', storagePath: 'drive-file', name, filename: 'logo.png',
  mimeType: 'image/png', sizeBytes: 10, folderId: null, category: null, accessToken: `tok-${id.slice(0, 4)}`,
  isPublic: true, accessCount: 0, lastAccessedAt: null, createdBy: null, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
});
const ASSET = asset(ID);
const urlOf = (a: Record<string, any>) => expect.stringMatching(new RegExp(`/a/${a.accessToken}/${a.filename}$`));
const FOLDER: Record<string, any> = { id: FOLDER_ID, organizationId: 'org-1', name: 'Logos', path: '/logos', parentId: null, driveFolderId: null };
const SETTINGS = { organizationId: 'org-1', storageBackend: 'google_drive', maxFileSizeMb: 1, allowedMimeTypes: ['image/png'], isConfigured: true };
const STORAGE_STATUS = { isConfigured: true, backend: 'google_drive', canUpload: true };
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/** One SQL answer per statement the routes send (main and branch spell some differently). */
function answer(raw: string): { rows: any[]; rowCount?: number } {
  const sql = raw.replace(/\s+/g, ' ');
  if (sql.includes('SELECT storage_type, storage_path, access_token')) return { rows: [{ storage_type: 'google_drive', storage_path: 'drive-file', access_token: 'tok' }] };
  if (sql.includes('COUNT(*) as total FROM media_assets')) return { rows: [{ total: '3' }] };
  if (sql.includes('INSERT INTO media_assets')) return { rows: [ASSET] };
  if (sql.includes('UPDATE media_assets')) return { rows: [{ ...ASSET, name: 'Renamed' }] };
  if (sql.includes('DELETE FROM media_assets')) return { rows: [], rowCount: 1 };
  if (sql.includes('FROM media_assets WHERE id = $1 AND organization_id = $2')) return { rows: [ASSET] };
  if (sql.includes('COUNT(*) as count FROM media_assets WHERE folder_id')) return { rows: [{ count: '0' }] };
  if (sql.includes('COUNT(*) as count FROM media_assets WHERE organization_id')) return { rows: [{ count: '3' }] };
  if (sql.includes('FROM media_assets WHERE organization_id = $1')) return { rows: [asset(ID), asset('33333333-3333-4333-8333-333333333333'), asset('44444444-4444-4444-8444-444444444444')] };
  if (sql.includes('SELECT drive_folder_id FROM media_asset_folders')) return { rows: [] };
  if (sql.includes('INSERT INTO media_asset_folders')) return { rows: [FOLDER] };
  if (sql.includes('SELECT id, path FROM media_asset_folders WHERE id = $1')) return { rows: [{ id: FOLDER_ID, path: '/logos' }] };
  if (sql.includes('SELECT id, path FROM media_asset_folders WHERE organization_id = $1 AND path')) return { rows: [] };
  if (sql.includes('SELECT id FROM media_asset_folders WHERE organization_id = $1 AND path')) return { rows: [] };
  if (sql.includes('COUNT(*) as count FROM media_asset_folders WHERE parent_id')) return { rows: [{ count: '0' }] };
  if (sql.includes('COUNT(*) as count FROM media_asset_folders WHERE organization_id')) return { rows: [{ count: '1' }] };
  if (sql.includes('FROM media_asset_folders WHERE organization_id = $1')) {
    return { rows: [FOLDER, { ...FOLDER, id: '55555555-5555-4555-8555-555555555555', name: 'Small', path: '/logos/small', parentId: FOLDER_ID }] };
  }
  if (sql.includes('FROM organization_modules')) return { rows: [{ is_enabled: false }] };
  if (sql.includes('SELECT key, value FROM organization_settings')) return { rows: [{ key: 'tracking_retention_days', value: '30' }] };
  return { rows: [], rowCount: 1 };
}

beforeEach(() => {
  for (const f of [query, ...Object.values(storage), ...Object.values(cache), drive.testConnection, ...Object.values(mine),
    ...Object.values(admin), pixels.recordEvent, pixels.recordUserEvent, ...Object.values(logged)]) f.mockReset();
  query.mockImplementation(async (sql: string) => answer(sql));
  storage.getSettings.mockResolvedValue(null);
  storage.updateSettings.mockResolvedValue({ success: true });
  storage.uploadFile.mockResolvedValue({ success: true, result: { storagePath: 'drive-file' } });
  storage.deleteFile.mockResolvedValue({ success: true });
  storage.createFolder.mockResolvedValue({ success: true, folderId: 'drive-folder' });
  storage.getStatus.mockResolvedValue(STORAGE_STATUS);
  storage.setupStorage.mockResolvedValue({ success: true });
  storage.getFile.mockResolvedValue({ success: true, data: PNG });
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue(undefined);
  cache.invalidate.mockResolvedValue(undefined);
  cache.getStats.mockResolvedValue({ connected: true, keyCount: 2 });
  drive.testConnection.mockResolvedValue({ success: true });
  mine.getMyStats.mockResolvedValue({ today: { opens: 1, unique: 1 } });
  mine.getDailyStats.mockResolvedValue([{ date: '2026-12-03', opens: 1 }, { date: '2026-12-02', opens: 2 }, { date: '2026-12-01', opens: 3 }]);
  mine.getQuickSummary.mockResolvedValue({ todayOpens: 1 });
  admin.getOrganizationStats.mockResolvedValue({ summary: { totalOpens: 4 } });
  admin.getUserStats.mockResolvedValue({ today: { opens: 2, unique: 1 } });
  admin.getEngagementTrend.mockResolvedValue({ trend: { opens: 10 } });
  admin.getOrgPeakHours.mockResolvedValue([{ hour: 9, day: 'Monday', avgOpens: 5 }, { hour: 10, day: 'Monday', avgOpens: 4 }]);
  admin.getOrgDeviceStats.mockResolvedValue({ desktop: 1, mobile: 2, tablet: 0, total: 3 });
  admin.getInactiveTrackedUsers.mockResolvedValue([{ userId: 'p1', name: 'Pat', email: 'pat@example.com', lastActivity: null }]);
  pixels.recordEvent.mockResolvedValue(undefined);
  pixels.recordUserEvent.mockResolvedValue(undefined);
});

/** A request; `file` attaches a multipart upload (with optional form fields). */
const send = (verb: string, path: string, as?: string, body?: object, file?: { buffer: Buffer; name: string; type: string }) => {
  let r = (request(app()) as any)[verb](path);
  if (as) r = r.set('x-as', as);
  if (file) {
    r = r.attach('file', file.buffer, { filename: file.name, contentType: file.type });
    for (const [k, v] of Object.entries(body ?? {})) r = r.field(k, String(v));
  } else if (body) {
    r = r.send(body);
  }
  return r as request.Test;
};

interface Case { name: string; status: number; code?: string; file?: boolean; call: () => request.Test }

const M = '/api/v1/media-files';
const T = '/api/v1/tracking';
const AT = '/api/v1/admin/tracking';
const ST = '/api/v1/settings/tracking';
const PNG_FILE = { buffer: PNG, name: 'logo.png', type: 'image/png' };
const NEW_ASSET = { name: 'Logo', filename: 'logo.png', mimeType: 'image/png', storagePath: 'drive-file' };

/** [verb, path, permission, body, file] for every moved route that a permission guards. */
const ROUTES: Array<[string, string, string, object?, typeof PNG_FILE?]> = [
  ['get', M, 'signatures:read'],
  ['get', `${M}/${ID}`, 'signatures:read'],
  ['post', M, 'signatures:write', NEW_ASSET],
  ['put', `${M}/${ID}`, 'signatures:write', { name: 'Renamed' }],
  ['delete', `${M}/${ID}`, 'signatures:delete'],
  ['post', `${M}/upload`, 'signatures:write', {}, PNG_FILE],
  ['get', `${M}/folders`, 'signatures:read'],
  ['post', `${M}/folders`, 'signatures:write', { name: 'Logos' }],
  ['delete', `${M}/folders/${FOLDER_ID}`, 'signatures:delete'],
  ['get', `${M}/settings`, 'settings:read'],
  ['put', `${M}/settings`, 'settings:write', { maxFileSizeMb: 5 }],
  ['get', `${M}/status`, 'signatures:read'],
  ['post', `${M}/setup`, 'admin:full', { backend: 'google_drive' }],
  ['get', `${AT}/organization-stats`, 'signatures:read'],
  ['get', `${AT}/user/p1/stats`, 'signatures:read'],
  ['get', `${AT}/trend`, 'signatures:read'],
  ['get', `${AT}/peak-hours`, 'signatures:read'],
  ['get', `${AT}/devices`, 'signatures:read'],
  ['get', `${AT}/inactive-users`, 'signatures:read'],
  ['get', ST, 'settings:read'],
  ['put', ST, 'settings:write', { retentionDays: 30 }],
];

/** The caller's own figures: any signed-in person. */
const OWN = [`${T}/my-stats`, `${T}/my-stats/daily`, `${T}/my-stats/summary`];

/** No session: 401. A member holds no permission: 403 `forbidden` naming the route's permission. */
const REFUSALS: Case[] = [
  ...ROUTES.flatMap(([verb, path, _perm, body, file]) => [
    { name: `${verb} ${path}: no session`, status: 401, code: 'unauthorized', call: () => send(verb, path, undefined, body, file) },
    { name: `${verb} ${path}: member`, status: 403, code: 'forbidden', call: () => send(verb, path, 'member', body, file) },
  ]),
  ...OWN.map((path) => ({ name: `get ${path}: no session`, status: 401, code: 'unauthorized', call: () => send('get', path) })),
];

const created201 = new Set([`post ${M}`, `post ${M}/upload`, `post ${M}/folders`]);
const SUCCESSES: Case[] = [
  ...ROUTES.map(([verb, path, _p, body, file]) => ({
    name: `${verb} ${path}: admin`, status: created201.has(`${verb} ${path}`) ? 201 : 200, call: () => send(verb, path, 'admin', body, file),
  })),
  ...OWN.map((path) => ({ name: `get ${path}: member`, status: 200, call: () => send('get', path, 'member') })),
];

const none = (): void => undefined;
const resolves = (f: any, value: any) => (): void => { f.mockResolvedValue(value); };
const throws = (f: any, text = DB_TEXT) => (): void => { f.mockRejectedValue(new Error(text)); };
const dbThrows = (): void => { query.mockRejectedValue(new Error(DB_TEXT)); };
const sqlAnswers = (match: string, rows: any[]) => (): void => {
  query.mockImplementation(async (sql: string) => (sql.replace(/\s+/g, ' ').includes(match) ? { rows } : answer(sql)));
};
const withCase = (name: string, status: number, code: string, setup: () => void, verb: string, path: string,
  body?: object, file?: typeof PNG_FILE): Case =>
  ({ name, status, code, call: () => { setup(); return send(verb, path, 'admin', body, file); } });

const OUTCOMES: Case[] = [
  // Assets
  withCase('assets: throws', 500, 'internal_error', dbThrows, 'get', M),
  withCase('asset: not found', 404, 'not_found', sqlAnswers('FROM media_assets WHERE id = $1 AND organization_id = $2', []), 'get', `${M}/${ID}`),
  withCase('asset: throws', 500, 'internal_error', dbThrows, 'get', `${M}/${ID}`),
  withCase('register: missing fields', 400, 'validation_failed', none, 'post', M, { name: 'Logo' }),
  withCase('register: throws', 500, 'internal_error', dbThrows, 'post', M, NEW_ASSET),
  withCase('update: nothing to change', 400, 'validation_failed', none, 'put', `${M}/${ID}`, { other: 1 }),
  withCase('update: not found', 404, 'not_found', sqlAnswers('UPDATE media_assets', []), 'put', `${M}/${ID}`, { name: 'Renamed' }),
  withCase('update: throws', 500, 'internal_error', dbThrows, 'put', `${M}/${ID}`, { name: 'Renamed' }),
  withCase('delete: not found', 404, 'not_found', sqlAnswers('SELECT storage_type, storage_path, access_token', []), 'delete', `${M}/${ID}`),
  withCase('delete: throws', 500, 'internal_error', dbThrows, 'delete', `${M}/${ID}`),
  withCase('delete: storage throws', 500, 'internal_error', throws(storage.deleteFile, STORAGE_TEXT), 'delete', `${M}/${ID}?deleteFile=true`),
  // Upload
  withCase('upload: no file', 400, 'validation_failed', none, 'post', `${M}/upload`, { name: 'Logo' }),
  withCase('upload: type not allowed', 400, 'file_type_not_allowed', none, 'post', `${M}/upload`, {}, { buffer: PNG, name: 'notes.txt', type: 'text/plain' }),
  withCase('upload: too large', 400, 'file_too_large', resolves(storage.getSettings, SETTINGS), 'post', `${M}/upload`, {},
    { buffer: Buffer.alloc(1024 * 1024 + 1), name: 'big.png', type: 'image/png' }),
  withCase('upload: storage refused', 500, 'internal_error', resolves(storage.uploadFile, { success: false, error: STORAGE_TEXT }), 'post', `${M}/upload`, {}, PNG_FILE),
  withCase('upload: storage throws', 500, 'internal_error', throws(storage.uploadFile, STORAGE_TEXT), 'post', `${M}/upload`, {}, PNG_FILE),
  withCase('upload: throws', 500, 'internal_error', dbThrows, 'post', `${M}/upload`, {}, PNG_FILE),
  // Folders
  withCase('folders: throws', 500, 'internal_error', dbThrows, 'get', `${M}/folders`),
  withCase('new folder: no name', 400, 'validation_failed', none, 'post', `${M}/folders`, {}),
  withCase('new folder: exists', 409, 'folder_exists', sqlAnswers('SELECT id FROM media_asset_folders WHERE organization_id = $1 AND path', [{ id: FOLDER_ID }]), 'post', `${M}/folders`, { name: 'Logos' }),
  withCase('new folder: throws', 500, 'internal_error', dbThrows, 'post', `${M}/folders`, { name: 'Logos' }),
  withCase('delete folder: not found', 404, 'not_found', sqlAnswers('SELECT id, path FROM media_asset_folders WHERE id = $1', []), 'delete', `${M}/folders/${FOLDER_ID}`),
  withCase('delete folder: has subfolders', 400, 'folder_not_empty', sqlAnswers('COUNT(*) as count FROM media_asset_folders WHERE parent_id', [{ count: '1' }]), 'delete', `${M}/folders/${FOLDER_ID}`),
  withCase('delete folder: has assets', 400, 'folder_not_empty', sqlAnswers('COUNT(*) as count FROM media_assets WHERE folder_id', [{ count: '2' }]), 'delete', `${M}/folders/${FOLDER_ID}`),
  withCase('delete folder: throws', 500, 'internal_error', dbThrows, 'delete', `${M}/folders/${FOLDER_ID}`),
  // Settings, status, setup
  withCase('settings: stored', 200, '', resolves(storage.getSettings, SETTINGS), 'get', `${M}/settings`),
  withCase('settings: throws', 500, 'internal_error', throws(storage.getSettings), 'get', `${M}/settings`),
  withCase('save settings: refused', 500, 'internal_error', resolves(storage.updateSettings, { success: false, error: DB_TEXT }), 'put', `${M}/settings`, { maxFileSizeMb: 5 }),
  withCase('save settings: throws', 500, 'internal_error', throws(storage.updateSettings), 'put', `${M}/settings`, { maxFileSizeMb: 5 }),
  withCase('status: throws', 500, 'internal_error', throws(storage.getStatus), 'get', `${M}/status`),
  withCase('setup: refused', 500, 'internal_error', resolves(storage.setupStorage, { success: false, error: GOOGLE_TEXT }), 'post', `${M}/setup`, {}),
  withCase('setup: throws', 500, 'internal_error', throws(storage.setupStorage, GOOGLE_TEXT), 'post', `${M}/setup`, {}),
  // Tracking figures
  withCase('my stats: throws', 500, 'internal_error', throws(mine.getMyStats), 'get', `${T}/my-stats`),
  withCase('my daily: throws', 500, 'internal_error', throws(mine.getDailyStats), 'get', `${T}/my-stats/daily`),
  withCase('my summary: throws', 500, 'internal_error', throws(mine.getQuickSummary), 'get', `${T}/my-stats/summary`),
  withCase('organization stats: throws', 500, 'internal_error', throws(admin.getOrganizationStats), 'get', `${AT}/organization-stats`),
  withCase('person stats: throws', 500, 'internal_error', throws(admin.getUserStats), 'get', `${AT}/user/p1/stats`),
  withCase('trend: throws', 500, 'internal_error', throws(admin.getEngagementTrend), 'get', `${AT}/trend`),
  withCase('peak hours: throws', 500, 'internal_error', throws(admin.getOrgPeakHours), 'get', `${AT}/peak-hours`),
  withCase('devices: throws', 500, 'internal_error', throws(admin.getOrgDeviceStats), 'get', `${AT}/devices`),
  withCase('inactive people: throws', 500, 'internal_error', throws(admin.getInactiveTrackedUsers), 'get', `${AT}/inactive-users`),
  // Tracking settings
  withCase('tracking settings: throws', 500, 'internal_error', dbThrows, 'get', ST),
  withCase('save tracking settings: retention too short', 400, 'validation_failed', none, 'put', ST, { retentionDays: 3 }),
  withCase('save tracking settings: nothing valid', 400, 'validation_failed', none, 'put', ST, { userTrackingEnabled: 'yes' }),
  withCase('save tracking settings: throws', 500, 'internal_error', dbThrows, 'put', ST, { excludeBots: false }),
];

/** Every list, for the paging cases: a `limit` outside 1 to 500 or a cursor this server did not issue is 400. */
const LISTS = [M, `${T}/my-stats/daily`, `${AT}/peak-hours`, `${AT}/inactive-users`];

/**
 * New with the move (list paging): before, these were ignored (200). Kept out
 * of the status table, which is the same on main.
 */
const PAGING: Case[] = LISTS.flatMap((path) => [
  withCase(`${path}: bad limit`, 400, 'invalid_request', none, 'get', `${path}?limit=0`),
  withCase(`${path}: bad cursor`, 400, 'invalid_request', none, 'get', `${path}?cursor=nope`),
]);

const ALL = [...REFUSALS, ...SUCCESSES, ...OUTCOMES];

describe('media and tracking routes: statuses (the same before and after the move)', () => {
  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });

  it('a path that is not an asset id is passed on, as before', async () => {
    expect((await send('get', `${M}/not-an-id`, 'admin')).status).toBe(404);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('media and tracking routes: core reply shapes', () => {
  it.each(ALL.filter((c) => c.status >= 400).map((c) => [c.name, c] as const))('%s: core error body', async (_n, c) => {
    const res = await c.call();
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(res.body.success).toBeUndefined();
    if (c.code) expect(res.body.error.code).toBe(c.code);
  });

  it.each(ALL.filter((c) => c.status < 400).map((c) => [c.name, c] as const))('%s: `{ data }` body', async (_n, c) => {
    const res = await c.call();
    expect(res.body).toHaveProperty('data');
    expect(res.body.success).toBeUndefined();
    expect(res.body.message).toBeUndefined();
  });

  it.each(PAGING.map((c) => [c.name, c] as const))('paging: %s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
    expect(res.body.error.code).toBe(c.code);
  });

  it('a member is refused with the route\'s own permission named', async () => {
    // GET and PUT /:id are declared before /settings and pass a path that is not an
    // asset id on, so their guard runs first there (as on main): the refusal names it.
    const firstGuard: Record<string, string> = { [`get ${M}/settings`]: 'signatures:read', [`put ${M}/settings`]: 'signatures:write' };
    for (const [verb, path, perm, body, file] of ROUTES) {
      const res = await send(verb, path, 'member', body, file);
      const named = firstGuard[`${verb} ${path}`] ?? perm;
      expect({ path, permission: res.body.error?.details?.permission }).toEqual({ path, permission: named });
    }
  });

  it('a server error sends fixed text and logs the organization only, never what was caught', async () => {
    const serverErrors = OUTCOMES.filter((o) => o.status === 500);
    expect(serverErrors.length).toBeGreaterThan(25);
    for (const c of serverErrors) {
      for (const f of Object.values(logged)) f.mockClear();
      const res = await c.call();
      const text = JSON.stringify(res.body);
      for (const caught of CAUGHT) expect(text).not.toContain(caught);
      expect(logged.error).toHaveBeenCalled();
      for (const call of logged.error.mock.calls) {
        expect(typeof call[0]).toBe('string');
        expect(call.slice(1)).toEqual([{ organizationId: 'org-1' }]);
      }
      const everyLine = JSON.stringify(Object.values(logged).flatMap((f) => f.mock.calls));
      for (const caught of CAUGHT) expect(everyLine).not.toContain(caught);
    }
  });

  it('a validation refusal names the field and the rule, never the value', async () => {
    const res = await send('post', M, 'admin', { name: 'Logo', filename: 'secret-ish.png' });
    const message = 'Missing required fields: name, filename, mimeType, storagePath';
    expect(res.body).toEqual({ error: { code: 'validation_failed', message, details: { fields: [
      { field: 'mimeType', message }, { field: 'storagePath', message },
    ] } } });
    const retention = await send('put', ST, 'admin', { retentionDays: 3 });
    expect(retention.body).toEqual({ error: { code: 'validation_failed', message: 'Retention days must be between 7 and 365',
      details: { fields: [{ field: 'retentionDays', message: 'Retention days must be between 7 and 365' }] } } });
  });

  it('assets: the list is paged in the query (one more row than the page, newest first, ties broken by id)', async () => {
    const res = await send('get', `${M}?folderId=${FOLDER_ID}&search=logo&limit=2`, 'admin');
    expect(res.body).toEqual({ data: [expect.objectContaining({ id: ID, publicUrl: urlOf(ASSET) }), expect.any(Object)], next_cursor: expect.any(String) });
    const call = query.mock.calls.find((c) => String(c[0]).includes('FROM media_assets WHERE organization_id = $1'))!;
    expect(call[0]).toMatch(/ORDER BY created_at DESC, id LIMIT \$4 OFFSET \$5$/);
    expect(call[1]).toEqual(['org-1', FOLDER_ID, '%logo%', 3, 0]);
    expect(query.mock.calls.some((c) => String(c[0]).includes('COUNT(*) as total'))).toBe(false);
    const next = await send('get', `${M}?limit=2&cursor=${res.body.next_cursor}`, 'admin');
    expect(query.mock.calls.at(-1)![1]).toEqual(['org-1', 3, 2]);
    expect(next.status).toBe(200);
  });

  it('assets: reads and writes answer the asset with its public URL; delete answers what it deleted', async () => {
    expect((await send('get', `${M}/${ID}`, 'admin')).body).toEqual({ data: { ...ASSET, publicUrl: urlOf(ASSET) } });
    expect((await send('post', M, 'admin', NEW_ASSET)).body).toEqual({ data: { ...ASSET, publicUrl: urlOf(ASSET) } });
    expect((await send('put', `${M}/${ID}`, 'admin', { name: 'Renamed' })).body).toEqual({ data: { ...ASSET, name: 'Renamed', publicUrl: urlOf(ASSET) } });
    expect((await send('delete', `${M}/${ID}?deleteFile=true`, 'admin')).body).toEqual({ data: { deleted: true, id: ID } });
    expect(storage.deleteFile).toHaveBeenCalledWith('org-1', 'drive-file', 'google_drive');
    expect(cache.invalidate).toHaveBeenCalledWith('tok');
  });

  it('upload: answers the asset; a refused file says why with the limit in details', async () => {
    const res = await send('post', `${M}/upload`, 'admin', { name: 'Brand logo' }, PNG_FILE);
    expect([res.status, res.body]).toEqual([201, { data: { ...ASSET, publicUrl: urlOf(ASSET) } }]);
    expect(storage.uploadFile).toHaveBeenCalledWith('org-1', expect.any(Buffer), 'logo.png', 'image/png', undefined);

    const type = await send('post', `${M}/upload`, 'admin', {}, { buffer: PNG, name: 'notes.txt', type: 'text/plain' });
    expect(type.body.error).toMatchObject({ code: 'file_type_not_allowed', details: { allowed_types: expect.arrayContaining(['image/png']) } });
    expect(type.body.error.message).toMatch(/^File type not allowed\. Allowed types: image\/png/);

    storage.getSettings.mockResolvedValue(SETTINGS);
    const big = await send('post', `${M}/upload`, 'admin', {}, { buffer: Buffer.alloc(1024 * 1024 + 1), name: 'big.png', type: 'image/png' });
    expect(big.body).toEqual({ error: { code: 'file_too_large', message: 'File too large. Maximum size: 1MB', details: { max_size_mb: 1 } } });

    storage.getSettings.mockResolvedValue(null);
    storage.uploadFile.mockResolvedValue({ success: false, error: STORAGE_TEXT });
    const refused = await send('post', `${M}/upload`, 'admin', {}, PNG_FILE);
    expect(refused.body).toEqual({ error: { code: 'internal_error', message: 'Failed to upload file to storage' } });
  });

  it('folders: the whole tree in `{ data }`; new and deleted folders', async () => {
    const tree = await send('get', `${M}/folders`, 'admin');
    expect(tree.body).toEqual({ data: [{ id: FOLDER_ID, name: 'Logos', path: '/logos', driveFolderId: null, children: [
      { id: '55555555-5555-4555-8555-555555555555', name: 'Small', path: '/logos/small', driveFolderId: null, children: [] },
    ] }] });
    expect((await send('post', `${M}/folders`, 'admin', { name: 'Logos' })).body).toEqual({ data: FOLDER });
    expect((await send('delete', `${M}/folders/${FOLDER_ID}`, 'admin')).body).toEqual({ data: { deleted: true, id: FOLDER_ID } });
    sqlAnswers('COUNT(*) as count FROM media_assets WHERE folder_id', [{ count: '2' }])();
    expect((await send('delete', `${M}/folders/${FOLDER_ID}`, 'admin')).body).toEqual({ error: {
      code: 'folder_not_empty', message: 'Cannot delete folder with assets', details: { contains: 'assets' },
    } });
  });

  it('settings, status and setup answer `{ data }`; a failed setup says what to check, in fixed text', async () => {
    expect((await send('get', `${M}/settings`, 'admin')).body).toEqual({ data: expect.objectContaining({ organizationId: 'org-1', isConfigured: false, maxFileSizeMb: 10 }) });
    storage.getSettings.mockResolvedValue(SETTINGS);
    expect((await send('put', `${M}/settings`, 'admin', { maxFileSizeMb: 1 })).body).toEqual({ data: SETTINGS });
    expect((await send('get', `${M}/status`, 'admin')).body).toEqual({ data: {
      isConfigured: true, storageBackend: 'google_drive', hasGoogleWorkspace: false, hasDriveAccess: true,
      sharedDriveName: undefined, folderCount: 1, assetCount: 3,
    } });
    expect((await send('post', `${M}/setup`, 'admin', {})).body).toEqual({ data: STORAGE_STATUS });
    storage.setupStorage.mockResolvedValue({ success: false, error: GOOGLE_TEXT });
    const failed = await send('post', `${M}/setup`, 'admin', {});
    expect(failed.body.error.code).toBe('internal_error');
    expect(failed.body.error.message).toMatch(/^Storage was not set up\./);
  });

  it('tracking: own figures and organization figures answer `{ data }`; series are lists', async () => {
    expect((await send('get', `${T}/my-stats`, 'member')).body).toEqual({ data: { today: { opens: 1, unique: 1 } } });
    expect(mine.getMyStats).toHaveBeenCalledWith('u-member');
    const daily = await send('get', `${T}/my-stats/daily?days=7&limit=2`, 'member');
    expect(daily.body).toEqual({ data: [{ date: '2026-12-03', opens: 1 }, { date: '2026-12-02', opens: 2 }], next_cursor: expect.any(String) });
    expect(mine.getDailyStats).toHaveBeenCalledWith('u-member', 7);
    expect((await send('get', `${T}/my-stats/daily?days=7&limit=2&cursor=${daily.body.next_cursor}`, 'member')).body)
      .toEqual({ data: [{ date: '2026-12-01', opens: 3 }], next_cursor: null });
    expect((await send('get', `${T}/my-stats/summary`, 'member')).body).toEqual({ data: { todayOpens: 1 } });

    expect((await send('get', `${AT}/organization-stats?days=400`, 'admin')).body).toEqual({ data: { summary: { totalOpens: 4 } } });
    expect(admin.getOrganizationStats).toHaveBeenCalledWith('org-1', 365);
    expect((await send('get', `${AT}/user/p1/stats`, 'admin')).body).toEqual({ data: { today: { opens: 2, unique: 1 } } });
    expect((await send('get', `${AT}/trend`, 'admin')).body).toEqual({ data: { trend: { opens: 10 } } });
    expect(admin.getEngagementTrend).toHaveBeenCalledWith('org-1', 7);
    expect((await send('get', `${AT}/peak-hours?days=3`, 'admin')).body).toEqual({ data: [
      { hour: 9, day: 'Monday', avgOpens: 5 }, { hour: 10, day: 'Monday', avgOpens: 4 }], next_cursor: null });
    expect(admin.getOrgPeakHours).toHaveBeenCalledWith('org-1', 7);
    expect((await send('get', `${AT}/devices`, 'admin')).body).toEqual({ data: { desktop: 1, mobile: 2, tablet: 0, total: 3 } });
  });

  it('tracking: inactive people are paged in the query', async () => {
    const res = await send('get', `${AT}/inactive-users?days=14&limit=1`, 'admin');
    expect(res.body).toEqual({ data: [{ userId: 'p1', name: 'Pat', email: 'pat@example.com', lastActivity: null }], next_cursor: null });
    expect(admin.getInactiveTrackedUsers).toHaveBeenCalledWith('org-1', 14, { limit: 2, offset: 0 });
  });

  it('tracking settings: read and saved as one object', async () => {
    const stored = { userTrackingEnabled: true, campaignTrackingEnabled: true, retentionDays: 30, showUserDashboard: true, excludeBots: true };
    expect((await send('get', ST, 'admin')).body).toEqual({ data: stored });
    const saved = await send('put', ST, 'admin', { retentionDays: 30, excludeBots: true });
    expect(saved.body).toEqual({ data: stored });
    const writes = query.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO organization_settings'));
    expect(writes.map((c) => c[1])).toEqual([['org-1', 'tracking_retention_days', '30'], ['org-1', 'tracking_exclude_bots', 'true']]);
  });
});

describe('public routes in sent mail: unchanged', () => {
  it('the asset proxy health and refusals keep their bodies', async () => {
    const health = await send('get', '/a/_health');
    expect([health.status, health.body]).toEqual([200, { success: true, service: 'asset-proxy', cache: { connected: true, keyCount: 2 } }]);
    query.mockResolvedValue({ rows: [] });
    const missing = await send('get', '/a/no-such-token/logo.png');
    expect([missing.status, missing.body]).toEqual([404, { success: false, error: 'Asset not found' }]);
  });

  it('the asset proxy serves the file itself', async () => {
    query.mockResolvedValue({ rows: [{ ...ASSET, isPublic: true }] });
    const res = await send('get', `/a/${ASSET.accessToken}/logo.png`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(Buffer.compare(res.body as Buffer, PNG)).toBe(0);
  });

  it('the tracking pixel answers a GIF, and its health check keeps its body', async () => {
    for (const path of ['/api/t/p/abcdefghijklmnop1234.gif', '/api/t/u/abcdefghijklmnop1234.gif']) {
      const res = await send('get', path);
      expect([res.status, res.headers['content-type']]).toEqual([200, 'image/gif']);
    }
    const health = await send('get', '/api/t/health');
    expect([health.status, health.body.status, health.body.service]).toEqual([200, 'ok', 'tracking']);
  });
});
