/**
 * The Media Files page, drawn. The page needs signatures:read; its storage
 * settings need settings:read, which readers and technicians do not hold. A
 * refused or failed settings read must never take the page down; a failed
 * status read must.
 */
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { MediaFiles } from './MediaFiles';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const STATUS = 'GET /api/v1/media-files/status';
const SETTINGS = 'GET /api/v1/media-files/settings';
const FILES = 'GET /api/v1/media-files';
const FOLDERS = 'GET /api/v1/media-files/folders';

const READER = ['signatures:read'];
const ADMIN = ['admin:full'];

const status = {
  isConfigured: true,
  storageBackend: 'minio',
  hasGoogleWorkspace: true,
  hasDriveAccess: true,
  folderCount: 0,
  assetCount: 1,
};

const settings = {
  organizationId: 'org-1',
  storageBackend: 'minio',
  driveSharedDriveId: null,
  driveRootFolderId: null,
  cacheTtlSeconds: 7200, // not the screen's default (3600), so it proves the read
  maxFileSizeMb: 10,
  allowedMimeTypes: ['image/png'],
  isConfigured: true,
};

const logo = {
  id: '00000000-0000-4000-8000-000000000001',
  organizationId: 'org-1',
  storageType: 'minio',
  storagePath: 'brand/logo.pdf',
  name: 'Company logo',
  filename: 'logo.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 2048,
  folderId: null,
  category: null,
  accessToken: 'token',
  isPublic: true,
  accessCount: 0,
  lastAccessedAt: null,
  createdBy: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  publicUrl: '/a/token',
};

/** The routes the page reads, with settings answered as given. */
function mediaApi(settingsReply = ok(settings)) {
  return fakeApi({
    [STATUS]: ok(status),
    [SETTINGS]: settingsReply,
    [FILES]: page([logo]),
    [FOLDERS]: ok([]),
  });
}

/** Wait for the page, open the Files tab and wait for the list. */
async function openFiles(user: ReturnType<typeof renderPage>['user']) {
  await screen.findByRole('heading', { name: 'Media Files' });
  await user.click(screen.getByRole('button', { name: 'Files' }));
  return screen.findByText('Company logo');
}

describe('Media Files page', () => {
  it('lists files for a reader without asking for the settings', async () => {
    // The server refuses a reader's settings read, as it would.
    const api = mediaApi(refuse(403, 'forbidden', 'You do not have permission to do that.'));
    const { user } = renderPage(<MediaFiles organizationId="org-1" />, { permissions: READER });

    expect(await openFiles(user)).toBeInTheDocument();
    expect(api.called(SETTINGS)).toBe(false);
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument();
    expect(api.unhandled).toEqual([]);
  });

  it('still lists files when an admin\'s settings read is refused, and says so', async () => {
    const api = mediaApi(refuse(403, 'forbidden', 'Storage settings are not available.'));
    const { user } = renderPage(<MediaFiles organizationId="org-1" />, { permissions: ADMIN });

    expect(await screen.findByText('Storage settings are not available.')).toBeInTheDocument();
    expect(await openFiles(user)).toBeInTheDocument();
    expect(api.called(SETTINGS)).toBe(true);
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });

  it('shows an admin the Settings tab with the stored settings', async () => {
    const api = mediaApi();
    const { user } = renderPage(<MediaFiles organizationId="org-1" />, { permissions: ADMIN });

    await screen.findByRole('heading', { name: 'Media Files' });
    const tab = screen.getByRole('button', { name: 'Settings' });
    await user.click(tab);
    const panel = (await screen.findByText('Storage Configuration')).closest('.settings-card') as HTMLElement;
    expect(panel).toBeInTheDocument();
    expect(within(panel).getByDisplayValue('7200')).toBeInTheDocument();
    expect(api.called(SETTINGS)).toBe(true);
  });

  it('shows the error screen when the status read fails', async () => {
    fakeApi({
      [STATUS]: refuse(500, 'internal_error', 'Media storage status could not be read.'),
      [SETTINGS]: ok(settings),
    });
    renderPage(<MediaFiles organizationId="org-1" />, { permissions: ADMIN });

    expect(await screen.findByText('Media storage status could not be read.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Media Files' })).not.toBeInTheDocument();
  });
});
