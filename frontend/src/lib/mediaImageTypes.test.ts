import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MEDIA_IMAGE_ACCEPT, MEDIA_IMAGE_TYPES } from './mediaImageTypes';

// The server accepts PNG, JPEG, GIF and WebP only, read from the file itself;
// a picker that offers more lets a person choose a file that is then refused.
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('media upload pickers offer only the accepted image types', () => {
  it('the list is the four types the server takes', () => {
    expect([...MEDIA_IMAGE_TYPES]).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
    expect(MEDIA_IMAGE_ACCEPT).toBe('image/png,image/jpeg,image/gif,image/webp');
  });

  it.each([
    ['../pages/MyProfile.tsx', 'MEDIA_IMAGE_TYPES'],
    ['../components/AssetPickerModal.tsx', 'MEDIA_IMAGE_ACCEPT'],
    ['../components/signatures/CampaignEditor.tsx', 'MEDIA_IMAGE_ACCEPT'],
  ])('%s takes its types from the shared list and offers no wildcard', (file, name) => {
    const source = read(file);
    expect(source).toContain(name);
    expect(source).not.toMatch(/['"]image\/\*['"]/);
    expect(source).not.toMatch(/image\/svg|accept="[^"]*\.(svg|pdf)/);
  });

  it('the Media Files page takes its types from the shared list', () => {
    const source = read('../pages/MediaFiles.tsx');
    expect(source).toContain('accept={MEDIA_IMAGE_ACCEPT}');
    expect(source).not.toMatch(/accept="/);
  });
});
