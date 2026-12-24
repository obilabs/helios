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
  is_configured: true,
  storage_backend: 'minio',
  has_google_workspace: true,
  has_drive_access: true,
  folder_count: 0,
  asset_count: 1,
};

const settings = {
  organization_id: 'org-1',
  storage_backend: 'minio',
  drive_shared_drive_id: null,
  drive_root_folder_id: null,
  cache_ttl_seconds: 7200, // not the screen's default (3600), so it proves the read
  max_file_size_mb: 10,
  allowed_mime_types: ['image/png'],
  is_configured: true,
};

const logo = {
  id: '00000000-0000-4000-8000-000000000001',
  organization_id: 'org-1',
  storage_type: 'minio',
  storage_path: 'brand/logo.pdf',
  name: 'Company logo',
  filename: 'logo.pdf',
  mime_type: 'application/pdf',
  size_bytes: 2048,
  folder_id: null,
  category: null,
  access_token: 'token',
  is_public: true,
  access_count: 0,
  last_accessed_at: null,
  created_by: null,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
  public_url: '/a/token',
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

  it('shows the counts, each file\'s picture, size, date and address, and the storage in use', async () => {
    const picture = { ...logo, mime_type: 'image/png', public_url: '/a/token/logo.png', access_count: 7 };
    fakeApi({
      [STATUS]: ok({ ...status, storage_backend: 'google_drive', folder_count: 4, asset_count: 9 }),
      [SETTINGS]: ok({ ...settings, storage_backend: 'google_drive', max_file_size_mb: 25, allowed_mime_types: ['image/webp'] }),
      [FILES]: page([picture]),
      [FOLDERS]: ok([]),
    });
    const { user } = renderPage(<MediaFiles organizationId="org-1" />, { permissions: ADMIN });

    expect(await screen.findByText('9')).toBeInTheDocument();
    expect(screen.getByText('4')).toBeInTheDocument();
    expect(screen.getByText('Using Google Drive for file storage')).toBeInTheDocument();

    await openFiles(user);
    const image = screen.getByRole('img', { name: 'Company logo' });
    expect(image).toHaveAttribute('src', '/a/token/logo.png');
    const date = screen.getByText(/2 KB/).textContent!.split('·')[1].trim();
    expect(date).toMatch(/2026/);
    await user.click(image);
    const details = within(screen.getByText('Asset Details').closest('.asset-detail-panel') as HTMLElement);
    expect(details.getByText('image/png')).toBeInTheDocument();
    expect(details.getByText(/^2 KB$/)).toBeInTheDocument();
    expect(details.getByText('7 times')).toBeInTheDocument();
    expect(details.getByText(date)).toBeInTheDocument();
    expect(details.getByDisplayValue('/a/token/logo.png')).toBeInTheDocument();
    expect(details.getByRole('img')).toHaveAttribute('src', '/a/token/logo.png');
    expect(details.getAllByRole('link')[0]).toHaveAttribute('href', '/a/token/logo.png');

    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByDisplayValue('25')).toBeInTheDocument();
    expect(screen.getByText('webp')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Google Drive/ })).toBeChecked();
  });

  it.each([
    [true, false, ['complete', '']],
    [false, true, ['', 'complete']],
  ])('before storage is set up, says what Google Workspace still needs (enabled %s, Drive %s)', async (enabled, drive, steps) => {
    fakeApi({
      [STATUS]: ok({ ...status, is_configured: false, has_google_workspace: enabled, has_drive_access: drive }),
      [SETTINGS]: ok({ ...settings, is_configured: false }),
    });
    const { container } = renderPage(<MediaFiles organizationId="org-1" />, { permissions: ADMIN });

    expect(await screen.findByText('Setup Required')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Files' })).toBeDisabled();
    expect(Array.from(container.querySelectorAll('li')).map((li) => li.className).slice(0, 2)).toEqual(steps);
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
