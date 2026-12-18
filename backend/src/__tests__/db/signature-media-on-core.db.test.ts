/**
 * The media library and tracking SQL 7c-5b changed, through the real routers
 * against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 *   GET    /api/v1/media-files                        paged in the query, newest first, ties by id
 *   GET    /api/v1/media-files/:id, POST, PUT, DELETE  the shared column list
 *   POST   /api/v1/media-files/upload                  the shared column list (storage stood in for)
 *   GET    /api/v1/media-files/folders                 ordered by path, then id
 *   GET    /api/v1/media-files/status                  counts
 *   GET    /api/v1/admin/tracking/inactive-users       paged in the query (admin-analytics getInactiveTrackedUsers)
 *   GET    /api/v1/admin/tracking/peak-hours           ties broken by day and hour (getOrgPeakHours)
 *   GET/PUT /api/v1/settings/tracking                  the shared settings read
 *
 * Only the session, storage, the asset cache and Google Drive are stood in
 * for; the guards, handlers, analytics services and SQL are real. Two
 * organizations: a list must never show B's rows to A. The analytics
 * services answer an empty list when their query fails, so each case checks
 * the rows it seeded are there.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const orgA = randomUUID();
const orgB = randomUUID();
const tag = orgA.slice(0, 8);

const session = (req: any, _res: any, next: any) => {
  req.user = {
    userId: randomUUID(),
    organizationId: req.headers['x-org'] === 'B' ? orgB : orgA,
    role: 'user',
    permissions: ['admin:full'],
  };
  next();
};
jest.unstable_mockModule('../../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));
jest.unstable_mockModule('../../services/media-asset-storage.service.js', () => ({
  DEFAULT_ALLOWED_MIME_TYPES: ['image/png'],
  mediaAssetStorageService: {
    getSettings: async (): Promise<null> => null,
    getStatus: async () => ({ isConfigured: true, backend: 'google_drive', canUpload: true }),
    uploadFile: async () => ({ success: true, result: { storagePath: `uploaded-${tag}` } }),
    deleteFile: async () => ({ success: true }),
    createFolder: async () => ({ success: false }),
  },
}));
jest.unstable_mockModule('../../services/media-asset-cache.service.js', () => ({
  mediaAssetCacheService: { invalidate: async (): Promise<void> => undefined },
}));
jest.unstable_mockModule('../../services/google-drive.service.js', () => ({
  googleDriveService: { testConnection: async () => ({ success: false }) },
}));

const { db } = await import('../../database/connection.js');
const { default: mediaRoutes } = await import('../../routes/media-files.routes.js');
const { default: trackingAnalyticsRoutes } = await import('../../routes/tracking-analytics.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1', session);
  a.use('/api/v1/media-files', mediaRoutes);
  a.use('/api/v1', trackingAnalyticsRoutes);
  return a;
}
const call = (verb: 'get' | 'post' | 'put' | 'delete', path: string, org: 'A' | 'B' = 'A') =>
  (request(app()) as any)[verb](path).set('x-org', org) as request.Test;
const get = (path: string, org: 'A' | 'B' = 'A') => call('get', path, org);

/** Walk a list page by page; returns each page's rows. */
async function walk(path: string, limit: number, org: 'A' | 'B' = 'A'): Promise<any[][]> {
  const pages: any[][] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 10; i++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(`${path}${sep}limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`, org);
    expect(res.status).toBe(200);
    pages.push(res.body.data);
    cursor = res.body.next_cursor;
    if (!cursor) return pages;
  }
  throw new Error('too many pages');
}

const SAME_TIME = '2026-11-01T09:00:00Z';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ids: Record<string, string[]> = { assets: [], folders: [], quiet: [] };
let olderAsset = '';
let lapsed = '';
let campaignA = '';

/** A person in `org`; returns the id. */
async function person(org: string, first: string): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
     VALUES ($1, $2, 'staff', $3, 'Tracked', $4)`,
    [id, org, first, `${first}.${id.slice(0, 8)}@${tag}.example.com`.toLowerCase()],
  );
  return id;
}

/** `person` is tracked (signature_user_tracking) in `org`. */
async function tracked(org: string, userId: string): Promise<void> {
  await db.query(
    `INSERT INTO signature_user_tracking (organization_id, user_id, tracking_token, is_active)
     VALUES ($1, $2, $3, true)`,
    [org, userId, `tt-${randomUUID()}`],
  );
}

/** One open of `userId`'s signature at `at`. */
async function open(userId: string, at: string): Promise<void> {
  // One pixel per person and campaign.
  const pixel = await db.query(
    `INSERT INTO signature_tracking_pixels (campaign_id, user_id, pixel_token) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING RETURNING id`,
    [campaignA, userId, `px-${randomUUID()}`],
  );
  const pixelId = pixel.rows[0]?.id ?? (await db.query(
    'SELECT id FROM signature_tracking_pixels WHERE campaign_id = $1 AND user_id = $2', [campaignA, userId])).rows[0].id;
  await db.query(
    `INSERT INTO signature_tracking_events (pixel_id, user_id, "timestamp", tracking_type, is_unique, device_type)
     VALUES ($1, $2, $3, 'user', true, 'desktop')`,
    [pixelId, userId, at],
  );
}

/** A recent moment on a fixed weekday and hour (server time zone), `weeksAgo` weeks back. */
async function recentAt(dow: number, hour: number): Promise<string> {
  const r = await db.query(
    `SELECT (date_trunc('week', NOW() - INTERVAL '7 days') + ($1::int - 1) * INTERVAL '1 day' + $2::int * INTERVAL '1 hour')::text AS at`,
    [dow === 0 ? 7 : dow, hour],
  );
  return r.rows[0].at;
}

run('media library and tracking SQL (real database)', () => {
  beforeAll(async () => {
    for (const [id, name] of [[orgA, `Media A ${tag}`], [orgB, `Media B ${tag}`]]) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
    }

    // Folders: a parent and a child in A, one in B.
    const parent = await db.query(
      `INSERT INTO media_asset_folders (organization_id, name, path) VALUES ($1, 'Logos', '/logos') RETURNING id`, [orgA]);
    const child = await db.query(
      `INSERT INTO media_asset_folders (organization_id, name, path, parent_id) VALUES ($1, 'Small', '/logos/small', $2) RETURNING id`,
      [orgA, parent.rows[0].id]);
    ids.folders.push(parent.rows[0].id, child.rows[0].id);
    await db.query(`INSERT INTO media_asset_folders (organization_id, name, path) VALUES ($1, 'Other', '/other')`, [orgB]);

    // Assets: three in A made at the same moment (in the parent folder), one older; one in B.
    for (const [org, name, createdAt, folder] of [
      [orgA, 'Tied', SAME_TIME, ids.folders[0]], [orgA, 'Tied', SAME_TIME, ids.folders[0]], [orgA, 'Tied', SAME_TIME, ids.folders[0]],
      [orgA, 'Older banner', '2026-10-01T09:00:00Z', null], [orgB, 'Other', SAME_TIME, null],
    ] as const) {
      const r = await db.query(
        `INSERT INTO media_assets (organization_id, storage_path, name, filename, mime_type, folder_id, created_at)
         VALUES ($1, $2, $3, 'logo.png', 'image/png', $4, $5) RETURNING id`,
        [org, `path-${randomUUID()}`, `${name} ${tag}`, folder, createdAt],
      );
      if (org === orgA && name === 'Tied') ids.assets.push(r.rows[0].id);
      if (name === 'Older banner') olderAsset = r.rows[0].id;
    }

    // Tracking: a template, a campaign (pixels need one), and people.
    const template = await db.query(
      `INSERT INTO signature_templates (organization_id, name, html_content) VALUES ($1, $2, '<p/>') RETURNING id`,
      [orgA, `Media template ${tag}`]);
    const campaign = await db.query(
      `INSERT INTO signature_campaigns (organization_id, name, template_id, start_date, end_date)
       VALUES ($1, $2, $3, NOW() - INTERVAL '30 days', NOW() + INTERVAL '30 days') RETURNING id`,
      [orgA, `Media campaign ${tag}`, template.rows[0].id]);
    campaignA = campaign.rows[0].id;

    // Three tracked people who never opened (no last activity: tied), one whose last open
    // is long ago, one who opened this week, and one in B.
    for (const name of ['Quiet', 'Quiet', 'Quiet']) {
      const id = await person(orgA, name);
      await tracked(orgA, id);
      ids.quiet.push(id);
    }
    lapsed = await person(orgA, 'Lapsed');
    await tracked(orgA, lapsed);
    await open(lapsed, new Date(Date.now() - 200 * 86_400_000).toISOString());
    const active = await person(orgA, 'Active');
    await tracked(orgA, active);
    // Peak hours: two opens on Monday 09:00; one each on Tuesday 08:00 and Monday 10:00 (a tie).
    await open(active, await recentAt(1, 9));
    await open(active, await recentAt(1, 9));
    await open(active, await recentAt(2, 8));
    await open(active, await recentAt(1, 10));
    const other = await person(orgB, 'Other');
    await tracked(orgB, other);
  });

  afterAll(async () => {
    for (const org of [orgA, orgB]) {
      await db.query(`DELETE FROM signature_tracking_events WHERE user_id IN (SELECT id FROM people WHERE organization_id = $1)`, [org]);
      await db.query(`DELETE FROM signature_tracking_pixels WHERE user_id IN (SELECT id FROM people WHERE organization_id = $1)`, [org]);
      for (const table of ['signature_user_tracking', 'signature_campaigns', 'signature_templates', 'people', 'media_assets',
        'organization_settings']) {
        await db.query(`DELETE FROM ${table} WHERE organization_id = $1`, [org]);
      }
      await db.query('DELETE FROM media_asset_folders WHERE organization_id = $1 AND parent_id IS NOT NULL', [org]);
      await db.query('DELETE FROM media_asset_folders WHERE organization_id = $1', [org]);
    }
    await db.close();
  });

  it('assets: newest first, ties by id, in pages; filters apply; inside the organization', async () => {
    const pages = await walk('/api/v1/media-files', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2]);
    const rows = pages.flat();
    expect(rows.slice(0, 3).map((r: any) => r.id)).toEqual([...ids.assets].sort());
    expect(rows[3].id).toBe(olderAsset);
    expect(rows[0]).toMatchObject({ organizationId: orgA, mimeType: 'image/png', publicUrl: expect.stringContaining(`/a/${rows[0].accessToken}/logo.png`) });
    expect(rows[0].accessToken).toEqual(expect.any(String));

    const inFolder = await get(`/api/v1/media-files?folderId=${ids.folders[0]}`);
    expect(inFolder.body.data.map((r: any) => r.id).sort()).toEqual([...ids.assets].sort());
    const search = await get('/api/v1/media-files?search=banner');
    expect([search.body.data.map((r: any) => r.id), search.body.next_cursor]).toEqual([[olderAsset], null]);
    const b = await get('/api/v1/media-files', 'B');
    expect(b.body.data.map((r: any) => r.name)).toEqual([`Other ${tag}`]);
  });

  it('assets: read, register, rename, upload and delete with the shared columns', async () => {
    const one = await get(`/api/v1/media-files/${olderAsset}`);
    expect([one.status, one.body.data.id, one.body.data.name]).toEqual([200, olderAsset, `Older banner ${tag}`]);
    expect((await get(`/api/v1/media-files/${olderAsset}`, 'B')).status).toBe(404);

    const made = await call('post', '/api/v1/media-files').send({ name: `Registered ${tag}`, filename: 'r.png', mimeType: 'image/png', storagePath: `reg-${tag}` });
    expect([made.status, made.body.data.name, made.body.data.isPublic]).toEqual([201, `Registered ${tag}`, true]);
    const renamed = await call('put', `/api/v1/media-files/${made.body.data.id}`).send({ name: `Renamed ${tag}`, folderId: ids.folders[1] });
    expect([renamed.status, renamed.body.data.name, renamed.body.data.folderId]).toEqual([200, `Renamed ${tag}`, ids.folders[1]]);
    expect((await call('put', `/api/v1/media-files/${made.body.data.id}`, 'B').send({ name: 'x' })).status).toBe(404);

    const uploaded = await call('post', '/api/v1/media-files/upload')
      .attach('file', Buffer.from('89504e47', 'hex'), { filename: 'up.png', contentType: 'image/png' }).field('name', `Uploaded ${tag}`);
    expect([uploaded.status, uploaded.body.data.name, uploaded.body.data.storagePath, uploaded.body.data.sizeBytes])
      .toEqual([201, `Uploaded ${tag}`, `uploaded-${tag}`, '4']);

    for (const id of [made.body.data.id, uploaded.body.data.id]) {
      expect((await call('delete', `/api/v1/media-files/${id}`, 'B')).status).toBe(404);
      expect((await call('delete', `/api/v1/media-files/${id}`)).body).toEqual({ data: { deleted: true, id } });
      expect((await get(`/api/v1/media-files/${id}`)).status).toBe(404);
    }
  });

  it('folders: the tree by path; counts in the status; inside the organization', async () => {
    const tree = await get('/api/v1/media-files/folders');
    expect(tree.body.data).toEqual([{ id: ids.folders[0], name: 'Logos', path: '/logos', driveFolderId: null, children: [
      { id: ids.folders[1], name: 'Small', path: '/logos/small', driveFolderId: null, children: [] },
    ] }]);
    expect((await get('/api/v1/media-files/folders', 'B')).body.data.map((f: any) => f.path)).toEqual(['/other']);
    const status = await get('/api/v1/media-files/status');
    expect(status.body.data).toMatchObject({ folderCount: 2, assetCount: 4, hasGoogleWorkspace: false });
  });

  it('inactive tracked people: last activity first, then the never-active by id, in pages; inside the organization', async () => {
    const pages = await walk('/api/v1/admin/tracking/inactive-users?days=30', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2]);
    const people = pages.flat().map((r: any) => r.userId);
    expect(people).toEqual([lapsed, ...[...ids.quiet].sort()]);
    const b = await get('/api/v1/admin/tracking/inactive-users', 'B');
    expect(b.body.data.map((r: any) => r.name)).toEqual(['Other Tracked']);
  });

  it('peak hours: most opens first, ties by day of the week and hour', async () => {
    const res = await get('/api/v1/admin/tracking/peak-hours?days=30');
    const slots = res.body.data.map((r: any) => [DAYS.indexOf(r.day), r.hour, r.avgOpens]);
    expect(slots[0][2]).toBe(2);
    expect(slots).toHaveLength(3);
    const tied = slots.slice(1);
    expect(tied.every((s: number[]) => s[2] === 1)).toBe(true);
    expect(tied).toEqual([...tied].sort((x: number[], y: number[]) => x[0] - y[0] || x[1] - y[1]));
    expect((await get('/api/v1/admin/tracking/peak-hours', 'B')).body).toEqual({ data: [], next_cursor: null });
  });

  it('tracking settings: defaults, then what was saved; inside the organization', async () => {
    const defaults = { userTrackingEnabled: true, campaignTrackingEnabled: true, retentionDays: 90, showUserDashboard: true, excludeBots: true };
    expect((await get('/api/v1/settings/tracking')).body).toEqual({ data: defaults });
    const saved = await call('put', '/api/v1/settings/tracking').send({ retentionDays: 30, excludeBots: false });
    expect(saved.body).toEqual({ data: { ...defaults, retentionDays: 30, excludeBots: false } });
    expect((await get('/api/v1/settings/tracking')).body.data).toMatchObject({ retentionDays: 30, excludeBots: false });
    expect((await get('/api/v1/settings/tracking', 'B')).body).toEqual({ data: defaults });
  });
});
