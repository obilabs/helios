import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../config/api';
import {
  createMediaFolder,
  deleteMediaFile,
  listMediaFiles,
  listMediaFolders,
  loadMediaStorage,
  mediaFolderPathOf,
  mediaStorageStatus,
  myDailyTracking,
  myTrackingStats,
  saveTrackingSettings,
  setupMediaStorage,
  trackingSettings,
  uploadMediaFile,
} from './signaturesApi';

/**
 * The media library and tracking services against replies in core's shapes,
 * as the backend serves them (backend signature-media-on-core.test.ts).
 */

type Reply = { status?: number; body?: unknown };

function stub(routes: Record<string, Reply | Reply[]>) {
  const calls: Array<{ call: string; body: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const sent = init?.body;
    calls.push({ call: `${method} ${url}`, body: sent instanceof FormData ? sent : sent ? JSON.parse(String(sent)) : undefined });
    const entry = routes[`${method} ${url}`];
    const reply = Array.isArray(entry) ? entry.shift() : entry;
    if (!reply) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'No route.' } }), { status: 404 });
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }));
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

const M = '/api/v1/media-files';

describe('media library', () => {
  it('reads every page of files, 500 at a time, with the filters', async () => {
    const calls = stub({
      [`GET ${M}?limit=500&folder_id=f1&search=logo`]: { body: { data: [{ id: 'a1' }], next_cursor: 'next' } },
      [`GET ${M}?limit=500&folder_id=f1&search=logo&cursor=next`]: { body: { data: [{ id: 'a2' }], next_cursor: null } },
    });
    await expect(listMediaFiles({ folderId: 'f1', search: 'logo' })).resolves.toEqual([{ id: 'a1' }, { id: 'a2' }]);
    expect(calls).toHaveLength(2);
    stub({ [`GET ${M}?limit=500&category=profiles`]: { body: { data: [], next_cursor: null } } });
    await expect(listMediaFiles({ folderId: null, category: 'profiles', search: '' })).resolves.toEqual([]);
  });

  it('uploads the file and its fields as a form, and answers the new file', async () => {
    const calls = stub({ [`POST ${M}/upload`]: { status: 201, body: { data: { id: 'a1', public_url: 'https://example.test/a/tok/logo.png' } } } });
    const file = new File(['png'], 'logo.png', { type: 'image/png' });
    await expect(uploadMediaFile<{ public_url: string }>(file, { name: 'Logo', folderId: 'f1', category: 'campaign-banner' }))
      .resolves.toEqual({ id: 'a1', public_url: 'https://example.test/a/tok/logo.png' });
    const form = calls[0].body as FormData;
    expect([form.get('name'), form.get('folder_id'), form.get('category'), (form.get('file') as File).name])
      .toEqual(['Logo', 'f1', 'campaign-banner', 'logo.png']);
  });

  it('a refused upload throws with its reason and limit', async () => {
    stub({ [`POST ${M}/upload`]: { status: 400, body: { error: { code: 'file_too_large', message: 'File too large. Maximum size: 1MB', details: { max_size_mb: 1 } } } } });
    const err = await uploadMediaFile(new File(['x'], 'big.png', { type: 'image/png' })).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect([err.code, err.message, err.details]).toEqual(['file_too_large', 'File too large. Maximum size: 1MB', { max_size_mb: 1 }]);
  });

  it('deletes a file from storage as well', async () => {
    const calls = stub({ [`DELETE ${M}/a%201?delete_file=true`]: { body: { data: { deleted: true, id: 'a 1' } } } });
    await expect(deleteMediaFile('a 1')).resolves.toEqual({ deleted: true, id: 'a 1' });
    expect(calls).toHaveLength(1);
  });

  it('folders: the tree, a new folder inside a parent by its path, and the path of a folder', async () => {
    const tree = [{ id: 'f1', path: '/logos', children: [{ id: 'f2', path: '/logos/small', children: [] }] }];
    const calls = stub({
      [`GET ${M}/folders`]: { body: { data: tree } },
      [`POST ${M}/folders`]: { status: 201, body: { data: { id: 'f3', path: '/logos/small/icons' } } },
    });
    await expect(listMediaFolders()).resolves.toEqual(tree);
    expect(mediaFolderPathOf(tree, 'f2')).toBe('/logos/small');
    expect(mediaFolderPathOf(tree, null)).toBeUndefined();
    expect(mediaFolderPathOf(tree, 'gone')).toBeUndefined();
    await createMediaFolder('Icons', '/logos/small');
    expect(calls[1].body).toEqual({ name: 'Icons', parent_path: '/logos/small' });
  });

  it('status and setup read `{ data }`; a failed setup throws its message', async () => {
    stub({
      [`GET ${M}/status`]: { body: { data: { is_configured: false, folder_count: 0 } } },
      [`POST ${M}/setup`]: { status: 500, body: { error: { code: 'internal_error', message: 'Storage was not set up.' } } },
    });
    await expect(mediaStorageStatus()).resolves.toEqual({ is_configured: false, folder_count: 0 });
    await expect(setupMediaStorage()).rejects.toThrow('Storage was not set up.');
  });
});

describe('open tracking', () => {
  it('own figures, and every page of own opens per day', async () => {
    const calls = stub({
      ['GET /api/v1/tracking/my-stats']: { body: { data: { today: { opens: 1, unique: 1 } } } },
      ['GET /api/v1/tracking/my-stats/daily?limit=500&days=7']: { body: { data: [{ date: '2026-12-02' }], next_cursor: 'n' } },
      ['GET /api/v1/tracking/my-stats/daily?limit=500&days=7&cursor=n']: { body: { data: [{ date: '2026-12-01' }], next_cursor: null } },
    });
    await expect(myTrackingStats()).resolves.toEqual({ today: { opens: 1, unique: 1 } });
    await expect(myDailyTracking(7)).resolves.toEqual([{ date: '2026-12-02' }, { date: '2026-12-01' }]);
    expect(calls).toHaveLength(3);
  });

  it('settings are read and saved as one object; a refusal throws its message', async () => {
    const stored = { user_tracking_enabled: true, retention_days: 30 };
    const calls = stub({
      ['GET /api/v1/settings/tracking']: { body: { data: stored } },
      ['PUT /api/v1/settings/tracking']: [
        { body: { data: { ...stored, retention_days: 60 } } },
        { status: 400, body: { error: { code: 'validation_failed', message: 'Retention days must be between 7 and 365' } } },
      ],
    });
    await expect(trackingSettings()).resolves.toEqual(stored);
    await expect(saveTrackingSettings({ retention_days: 60 })).resolves.toEqual({ ...stored, retention_days: 60 });
    expect(calls[1].body).toEqual({ retention_days: 60 });
    await expect(saveTrackingSettings({ retention_days: 3 })).rejects.toThrow('Retention days must be between 7 and 365');
  });
});

describe('Media Files page load', () => {
  const STATUS = { is_configured: true, folder_count: 1, asset_count: 3 };
  const REFUSED = { status: 403, body: { error: { code: 'forbidden', message: "The 'settings:read' permission is required.", details: { permission: 'settings:read' } } } };

  it('a refused settings read leaves the settings empty and keeps the status (the page still lists files)', async () => {
    const calls = stub({ [`GET ${M}/status`]: { body: { data: STATUS } }, [`GET ${M}/settings`]: REFUSED });
    await expect(loadMediaStorage(true)).resolves.toEqual({
      status: STATUS, settings: null, settingsError: "The 'settings:read' permission is required.",
    });
    expect(calls.map((c) => c.call).sort()).toEqual([`GET ${M}/settings`, `GET ${M}/status`]);
  });

  it('without settings:read the settings are not asked for', async () => {
    const calls = stub({ [`GET ${M}/status`]: { body: { data: STATUS } } });
    await expect(loadMediaStorage(false)).resolves.toEqual({ status: STATUS, settings: null, settingsError: null });
    expect(calls.map((c) => c.call)).toEqual([`GET ${M}/status`]);
  });

  it('with settings:read both are read; a refused status still stops the page', async () => {
    stub({ [`GET ${M}/status`]: { body: { data: STATUS } }, [`GET ${M}/settings`]: { body: { data: { maxFileSizeMb: 5 } } } });
    await expect(loadMediaStorage(true)).resolves.toEqual({ status: STATUS, settings: { maxFileSizeMb: 5 }, settingsError: null });
    stub({ [`GET ${M}/status`]: { status: 500, body: { error: { code: 'internal_error', message: 'Failed to get status' } } } });
    await expect(loadMediaStorage(false)).rejects.toThrow('Failed to get status');
  });

  it('the page loads through it, asking for settings only with settings:read', () => {
    // No DOM in this test run: the page's source is checked for the wiring instead.
    const page = readFileSync(fileURLToPath(new URL('../pages/MediaFiles.tsx', import.meta.url)), 'utf8');
    expect(page).toContain("usePermissions().can('settings:read')");
    expect(page).toContain('loadMediaStorage<SetupStatus, Settings>(canReadSettings)');
    expect(page).not.toMatch(/mediaStorageSettings|mediaStorageStatus/);
  });
});
