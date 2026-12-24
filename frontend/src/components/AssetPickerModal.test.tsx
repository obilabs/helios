/**
 * The asset picker, drawn: it filters by type, shows each file's picture, size
 * and address, asks for one folder's files, and hands the chosen file on.
 */
import { expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { AssetPickerModal } from './AssetPickerModal';
import { fakeApi, ok, page, renderPage } from '../test/renderPage';

const FILES = 'GET /api/v1/media-files';
const FOLDER = '00000000-0000-4000-8000-00000000000f';
const file = (id: string, name: string, mimeType: string) => ({
  id, name, filename: name, mime_type: mimeType, size_bytes: '2048', public_url: `https://example.test/a/${id}/${name}`, created_at: '2026-12-01T00:00:00.000Z',
});

it('shows pictures with their size and address, by folder, and gives the chosen one', async () => {
  const api = fakeApi({
    [FILES]: page([file('p1', 'logo.png', 'image/png'), file('d1', 'notes.pdf', 'application/pdf')]),
    'GET /api/v1/media-files/folders': ok([{ id: FOLDER, name: 'Logos', path: '/logos', children: [] }]),
  });
  const chosen = vi.fn();
  // One list for every draw: the picker reads the files again when it changes.
  const images = ['image/*'];
  const { user } = renderPage(<AssetPickerModal isOpen onClose={() => undefined} onSelect={chosen} acceptedTypes={images} />);

  const picture = await screen.findByRole('img', { name: 'logo.png' });
  expect(picture).toHaveAttribute('src', 'https://example.test/a/p1/logo.png');
  expect(screen.getByText('2.0 KB')).toBeInTheDocument();
  expect(screen.queryByText('notes.pdf')).not.toBeInTheDocument();

  await user.click(picture);
  expect(screen.getByText('image/png')).toBeInTheDocument();
  expect(screen.getAllByText('2.0 KB')).toHaveLength(2);
  expect(screen.getAllByRole('img', { name: 'logo.png' })[1]).toHaveAttribute('src', 'https://example.test/a/p1/logo.png');
  expect(screen.getByDisplayValue('https://example.test/a/p1/logo.png')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Select Asset' }));
  expect(chosen).toHaveBeenCalledWith(expect.objectContaining({ public_url: 'https://example.test/a/p1/logo.png' }));

  await user.click(screen.getByText('Logos'));
  await vi.waitFor(() => expect(api.calls.some((call) => call.key === FILES && call.url.includes(`folder_id=${FOLDER}`))).toBe(true));
  await screen.findAllByText('logo.png');
});
