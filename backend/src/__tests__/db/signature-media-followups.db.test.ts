/**
 * Follow-ups to the signature and media routes, through the real routers,
 * services and SQL against a real database (CI "Seed Schema Contract" job).
 * Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database. Google Drive
 * and MinIO are stood in for; nothing calls Google.
 *
 *   DELETE /signatures/campaigns/:id/assignments/:aid   only that campaign's assignment
 *   campaign changes the state does not allow           400/409 with a code, not 500
 *   a path id that is not a UUID                         400 invalid_id, not 500
 *   POST /signatures/sync/retry                          every failed and errored person, past 1000
 *   a stored sync reason                                 served as fixed text
 *   POST /media-files/folders (Drive)                    the parent is found by its folder id
 *   POST /media-files/upload                             MinIO set up on first use; a folder
 *                                                        outside the assets location refused
 */
import { jest, describe, it, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const orgA = randomUUID();
const orgB = randomUUID();
const orgMinio = randomUUID();
const orgDown = randomUUID();
const tag = orgA.slice(0, 8);
const ORGS: Record<string, string> = { A: orgA, B: orgB, M: orgMinio, D: orgDown };

const session = (req: any, _res: any, next: any) => {
  req.user = {
    userId: randomUUID(),
    organizationId: ORGS[(req.headers['x-org'] as string) || 'A'],
    role: 'user',
    permissions: ['admin:full'],
  };
  next();
};
jest.unstable_mockModule('../../middleware/auth.js', () => ({ authenticateToken: session, requireAuth: session }));

const fn = () => jest.fn<(...a: any[]) => any>();
const drive = { createFolder: fn(), uploadFile: fn(), assetLocationOf: fn(), testConnection: fn(), downloadAssetFile: fn(), deleteFile: fn() };
jest.unstable_mockModule('../../services/google-drive.service.js', () => ({ googleDriveService: drive }));
const s3 = { initialize: fn(), listFiles: fn(), uploadFile: fn(), downloadFile: fn(), deleteFile: fn() };
jest.unstable_mockModule('../../services/s3.service.js', () => ({ s3Service: s3 }));

const { db } = await import('../../database/connection.js');
const { signatureSyncService } = await import('../../services/signature-sync.service.js');
const { default: signaturesRoutes } = await import('../../routes/signatures.routes.js');
const { default: assignmentRoutes } = await import('../../routes/signature-assignments.routes.js');
const { default: syncRoutes } = await import('../../routes/signature-sync.routes.js');
const { default: campaignRoutes } = await import('../../routes/signature-campaigns.routes.js');
const { default: mediaRoutes } = await import('../../routes/media-files.routes.js');
const { mediaAssetStorageService } = await import('../../services/media-asset-storage.service.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1', session);
  a.use('/api/v1/signatures/v2/assignments', assignmentRoutes);
  a.use('/api/v1/signatures/sync', syncRoutes);
  a.use('/api/v1/signatures/campaigns', campaignRoutes);
  a.use('/api/v1/signatures', signaturesRoutes);
  a.use('/api/v1/media-files', mediaRoutes);
  return a;
}
const call = (verb: 'get' | 'post' | 'put' | 'delete', path: string, org = 'A') => request(app())[verb](path).set('x-org', org);

// A 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
// Built at run time so no fixture looks like a real message.
const RAW_GOOGLE_TEXT = ['Mail service not enabled', 'for', `pat@${tag}.example.com`].join(' ');

let templateA = '';
const campaigns: Record<string, string> = {};
let assignmentOfSecond = '';
const failedPeople: string[] = [];
let erroredPerson = '';
let syncedPerson = '';
let rawErrorPerson = '';

async function person(org: string, first: string, last: string): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email) VALUES ($1, $2, 'staff', $3, $4, $5)`,
    [id, org, first, last, `${first}.${id.slice(0, 8)}@${tag}.example.com`.toLowerCase()],
  );
  return id;
}

async function status(userId: string, org: string, syncStatus: string, syncError: string | null = null, attempts = 0) {
  await db.query(
    `INSERT INTO user_signature_status (user_id, organization_id, sync_status, sync_error, sync_attempts) VALUES ($1, $2, $3, $4, $5)`,
    [userId, org, syncStatus, syncError, attempts],
  );
}

run('signature and media follow-ups (real database)', () => {
  beforeAll(async () => {
    for (const [key, id] of Object.entries(ORGS)) {
      await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, `Follow-ups ${key} ${tag}`]);
    }
    const t = await db.query(
      `INSERT INTO signature_templates (organization_id, name, html_content, status, is_active) VALUES ($1, $2, '<p/>', 'active', true) RETURNING id`,
      [orgA, `Template ${tag}`],
    );
    templateA = t.rows[0].id;
    for (const [key, state, start, end] of [
      ['first', 'draft', '2030-01-01', '2030-02-01'],
      ['second', 'draft', '2030-01-01', '2030-02-01'],
      ['completed', 'completed', '2026-01-01', '2026-02-01'],
      ['active', 'active', '2026-01-01', '2030-02-01'],
    ]) {
      const c = await db.query(
        `INSERT INTO signature_campaigns (organization_id, name, template_id, start_date, end_date, status)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [orgA, `Campaign ${key} ${tag}`, templateA, start, end, state],
      );
      campaigns[key] = c.rows[0].id;
    }
    const ca = await db.query(
      `INSERT INTO campaign_assignments (campaign_id, assignment_type, target_value) VALUES ($1, 'ou', '/unit') RETURNING id`,
      [campaigns['second']],
    );
    assignmentOfSecond = ca.rows[0].id;

    // 1002 people whose last sync failed, so a retry has to go past 1000.
    const bulk = await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       SELECT gen_random_uuid(), $1, 'staff', 'Failed', lpad(n::text, 5, '0'), 'failed.' || n || '@' || $2 || '.example.com'
       FROM generate_series(1, 1002) AS n RETURNING id`,
      [orgA, tag],
    );
    for (const row of bulk.rows) failedPeople.push(row.id);
    await db.query(
      `INSERT INTO user_signature_status (user_id, organization_id, sync_status, sync_error, sync_attempts)
       SELECT unnest($1::uuid[]), $2, 'failed', 'Gmail did not accept the signature.', 3`,
      [failedPeople, orgA],
    );
    erroredPerson = await person(orgA, 'Errored', 'Zed');
    await status(erroredPerson, orgA, 'error', 'The signature could not be synced.', 5);
    syncedPerson = await person(orgA, 'Synced', 'Zed');
    await status(syncedPerson, orgA, 'synced');
    // A reason stored before the text was fixed: raw text from Google.
    rawErrorPerson = await person(orgB, 'Raw', 'Reason');
    await status(rawErrorPerson, orgB, 'failed', RAW_GOOGLE_TEXT, 3);

    // Media: A on Drive (an assets Shared Drive); M and D have no settings row.
    await db.query(
      `INSERT INTO media_asset_settings (organization_id, storage_backend, drive_shared_drive_id, is_configured)
       VALUES ($1, 'google_drive', 'assetsSharedDrive01', true)`,
      [orgA],
    );
  });

  afterAll(async () => {
    for (const org of Object.values(ORGS)) {
      await db.query('DELETE FROM campaign_assignments WHERE campaign_id IN (SELECT id FROM signature_campaigns WHERE organization_id = $1)', [org]);
      for (const table of ['media_assets', 'signature_campaigns', 'user_signature_status', 'people', 'signature_templates', 'media_asset_settings']) {
        await db.query(`DELETE FROM ${table} WHERE organization_id = $1`, [org]);
      }
      await db.query('DELETE FROM media_asset_folders WHERE organization_id = $1 AND parent_id IS NOT NULL', [org]);
      await db.query('DELETE FROM media_asset_folders WHERE organization_id = $1', [org]);
    }
    await db.close();
  });

  beforeEach(() => {
    for (const f of [...Object.values(drive), ...Object.values(s3)]) f.mockReset();
  });

  it("a campaign assignment is deleted only through its own campaign", async () => {
    const wrong = await call('delete', `/api/v1/signatures/campaigns/${campaigns['first']}/assignments/${assignmentOfSecond}`);
    expect([wrong.status, wrong.body.error?.code]).toEqual([404, 'not_found']);
    const still = await db.query('SELECT id FROM campaign_assignments WHERE id = $1', [assignmentOfSecond]);
    expect(still.rows).toHaveLength(1);

    const right = await call('delete', `/api/v1/signatures/campaigns/${campaigns['second']}/assignments/${assignmentOfSecond}`);
    expect([right.status, right.body.data]).toEqual([200, { deleted: true, id: assignmentOfSecond }]);
    const gone = await db.query('SELECT id FROM campaign_assignments WHERE id = $1', [assignmentOfSecond]);
    expect(gone.rows).toHaveLength(0);
  });

  it('a campaign change the state or fields do not allow is a 4xx with a code', async () => {
    const launch = await call('post', `/api/v1/signatures/campaigns/${campaigns['completed']}/launch`);
    expect([launch.status, launch.body.error?.code]).toEqual([409, 'invalid_status']);
    const pause = await call('post', `/api/v1/signatures/campaigns/${campaigns['first']}/pause`);
    expect([pause.status, pause.body.error?.code]).toEqual([409, 'invalid_status']);
    const del = await call('delete', `/api/v1/signatures/campaigns/${campaigns['active']}`);
    expect([del.status, del.body.error?.code]).toEqual([409, 'campaign_active']);
    const dates = await call('post', '/api/v1/signatures/campaigns')
      .send({ name: 'Backwards', template_id: templateA, start_date: '2030-02-01', end_date: '2030-01-01' });
    expect([dates.status, dates.body.error?.code, dates.body.error?.details?.fields?.[0]?.field])
      .toEqual([400, 'validation_failed', 'end_date']);
    const template = await call('post', '/api/v1/signatures/campaigns')
      .send({ name: 'No template', template_id: randomUUID(), start_date: '2030-01-01', end_date: '2030-02-01' });
    expect([template.status, template.body.error?.details?.fields?.[0]?.field]).toEqual([400, 'template_id']);
    // Nothing changed.
    const row = await db.query('SELECT status FROM signature_campaigns WHERE id = $1', [campaigns['completed']]);
    expect(row.rows[0].status).toBe('completed');
  });

  it('a path id that is not a UUID is 400 invalid_id on every signature router', async () => {
    for (const [verb, path] of [
      ['get', '/api/v1/signatures/campaigns/not-a-uuid'],
      ['post', '/api/v1/signatures/campaigns/not-a-uuid/launch'],
      ['delete', `/api/v1/signatures/campaigns/${campaigns['first']}/assignments/not-a-uuid`],
      ['get', '/api/v1/signatures/templates/not-a-uuid'],
      ['delete', '/api/v1/signatures/assignments/not-a-uuid'],
      ['get', '/api/v1/signatures/users/not-a-uuid'],
      ['get', '/api/v1/signatures/v2/assignments/not-a-uuid'],
      ['get', '/api/v1/signatures/v2/assignments/targets'],
      ['get', '/api/v1/signatures/v2/assignments/user/not-a-uuid/effective'],
      ['get', '/api/v1/signatures/sync/users/not-a-uuid'],
      ['get', '/api/v1/media-files?folder_id=not-a-uuid'],
    ] as const) {
      const res = await call(verb, path);
      expect({ path, status: res.status, code: res.body.error?.code }).toEqual({ path, status: 400, code: 'invalid_id' });
    }
  });

  it('retry queues every person whose sync failed or ended in error, however many', async () => {
    const run = jest.spyOn(signatureSyncService, 'syncOrganizationSignatures')
      .mockResolvedValue({ organizationId: orgA, totalUsers: 0, successCount: 0, failureCount: 0, skippedCount: 0, results: [] });
    try {
      const res = await call('post', '/api/v1/signatures/sync/retry');
      expect([res.status, res.body.data?.retried]).toEqual([200, 1003]);
      const counts = await db.query(
        `SELECT sync_status, COUNT(*)::int AS n FROM user_signature_status WHERE organization_id = $1 GROUP BY sync_status ORDER BY sync_status`,
        [orgA],
      );
      expect(counts.rows).toEqual([{ sync_status: 'pending', n: 1003 }, { sync_status: 'synced', n: 1 }]);
      // Another organization's failed person is left as it was.
      const other = await db.query('SELECT sync_status FROM user_signature_status WHERE user_id = $1', [rawErrorPerson]);
      expect(other.rows[0].sync_status).toBe('failed');
    } finally {
      run.mockRestore();
    }
  });

  it('a stored sync reason is served as fixed text, never what Google said', async () => {
    const list = await call('get', '/api/v1/signatures/sync/users?status=failed', 'B');
    expect(list.body.data.map((r: any) => r.sync_error)).toEqual(['The signature could not be synced.']);
    const one = await call('get', `/api/v1/signatures/sync/users/${rawErrorPerson}`, 'B');
    expect(one.body.data.sync_error).toBe('The signature could not be synced.');
    const panel = await call('get', `/api/v1/signatures/users/${rawErrorPerson}`, 'B');
    expect(panel.body.data.sync_error).toBe('The signature could not be synced.');
    expect(JSON.stringify([list.body, one.body, panel.body])).not.toContain('Mail service');
  });

  it('Drive: a folder is made in the assets location, and a subfolder inside its parent', async () => {
    drive.createFolder.mockResolvedValueOnce({ success: true, folderId: 'driveFolderBrand01' })
      .mockResolvedValueOnce({ success: true, folderId: 'driveFolderLogos01' });
    const top = await call('post', '/api/v1/media-files/folders').send({ name: `Brand ${tag}` });
    expect([top.status, top.body.data?.drive_folder_id]).toEqual([201, 'driveFolderBrand01']);
    expect(drive.createFolder).toHaveBeenLastCalledWith(orgA, `Brand ${tag}`, 'assetsSharedDrive01');

    const sub = await call('post', '/api/v1/media-files/folders').send({ name: 'Logos', parent_path: top.body.data.path });
    expect([sub.status, sub.body.data?.drive_folder_id, sub.body.data?.parent_id]).toEqual([201, 'driveFolderLogos01', top.body.data.id]);
    expect(drive.createFolder).toHaveBeenLastCalledWith(orgA, 'Logos', 'driveFolderBrand01');
  });

  it('Drive: an upload into a folder outside the assets location is refused before anything is stored', async () => {
    const folder = await db.query(
      `INSERT INTO media_asset_folders (organization_id, name, path, drive_folder_id) VALUES ($1, 'Old', $2, 'driveFolderOld0001') RETURNING id`,
      [orgA, `/old-${tag}`],
    );
    drive.assetLocationOf.mockResolvedValue({ status: 'outside' });
    const res = await call('post', '/api/v1/media-files/upload').field('folder_id', folder.rows[0].id).attach('file', PNG, 'logo.png');
    expect([res.status, res.body.error?.code]).toEqual([409, 'folder_outside_storage']);
    expect(drive.assetLocationOf).toHaveBeenCalledWith(orgA, 'driveFolderOld0001', expect.objectContaining({ sharedDriveId: 'assetsSharedDrive01' }));
    expect(drive.uploadFile).not.toHaveBeenCalled();
    const stored = await db.query('SELECT id FROM media_assets WHERE organization_id = $1', [orgA]);
    expect(stored.rows).toHaveLength(0);

    // Inside: stored.
    drive.assetLocationOf.mockResolvedValue({ status: 'inside', drive: {} });
    drive.uploadFile.mockResolvedValue({ success: true, result: { storagePath: 'driveFileInside001' } });
    const ok = await call('post', '/api/v1/media-files/upload').field('folder_id', folder.rows[0].id).attach('file', PNG, 'logo.png');
    expect(ok.status).toBe(201);
    expect(drive.uploadFile).toHaveBeenCalledWith(orgA, expect.any(Buffer), 'logo.png', 'image/png', 'driveFolderOld0001');
  });

  it('MinIO auto-configure never replaces storage that is set up, even when it answers', async () => {
    s3.initialize.mockResolvedValue(undefined);
    s3.listFiles.mockResolvedValue([]);
    const switched = await mediaAssetStorageService.autoConfigureMinio(orgA);
    expect(switched).toBe(false);
    const settings = await db.query(
      'SELECT storage_backend, drive_shared_drive_id, is_configured FROM media_asset_settings WHERE organization_id = $1',
      [orgA],
    );
    expect(settings.rows).toEqual([
      { storage_backend: 'google_drive', drive_shared_drive_id: 'assetsSharedDrive01', is_configured: true },
    ]);
  });

  it('MinIO: the first upload sets storage up, as opening Media Files does', async () => {
    s3.initialize.mockResolvedValue(undefined);
    s3.listFiles.mockResolvedValue([]);
    s3.uploadFile.mockResolvedValue({ success: true, key: `${orgMinio}/public/2026/12/1_ab.png`, url: 'u' });
    const res = await call('post', '/api/v1/media-files/upload', 'M').attach('file', PNG, 'logo.png');
    expect([res.status, res.body.data?.storage_type]).toEqual([201, 'minio']);
    const settings = await db.query('SELECT storage_backend, is_configured FROM media_asset_settings WHERE organization_id = $1', [orgMinio]);
    expect(settings.rows).toEqual([{ storage_backend: 'minio', is_configured: true }]);
  });

  it('nothing set up and MinIO not answering: still 409, nothing stored', async () => {
    s3.initialize.mockRejectedValue(new Error('connect refused'));
    const res = await call('post', '/api/v1/media-files/upload', 'D').attach('file', PNG, 'logo.png');
    expect([res.status, res.body.error?.code]).toEqual([409, 'not_configured']);
    expect(s3.uploadFile).not.toHaveBeenCalled();
    const settings = await db.query('SELECT 1 FROM media_asset_settings WHERE organization_id = $1', [orgDown]);
    expect(settings.rows).toHaveLength(0);
  });
});
