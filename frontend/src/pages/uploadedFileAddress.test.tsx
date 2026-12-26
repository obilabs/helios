/**
 * The two screens that store a media file's address: the profile photo (My
 * Profile, from the picker) and a campaign's banner (uploaded in the editor).
 * Each reads `public_url` from the media reply.
 */
import { expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import CampaignEditor from '../components/signatures/CampaignEditor';
import { MyProfile } from './MyProfile';
import { fakeApi, ok, page, renderPage } from '../test/renderPage';

const FILE = {
  id: 'p1', name: 'portrait.png', filename: 'portrait.png', mime_type: 'image/png', size_bytes: '2048',
  public_url: 'https://example.test/a/tok/portrait.png', created_at: '2026-12-01T00:00:00.000Z',
};
const PROFILE = '/api/v1/me/profile';

it('My Profile saves the chosen photo\'s address', async () => {
  const api = fakeApi({
    [`GET ${PROFILE}`]: ok({
      profile: { id: 'u1', email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', photo_url: null },
      fun_facts: [], interests: [], expertise_topics: [], media: {}, completeness: { score: 10, suggestions: [] },
    }),
    [`PUT ${PROFILE}`]: ok({ updated: true }),
    'GET /api/v1/media-files': page([FILE]),
    'GET /api/v1/media-files/folders': ok([]),
  });
  const { user } = renderPage(<MyProfile organizationId="org-1" />, { permissions: [] });

  await user.click(await screen.findByRole('button', { name: 'Change Photo' }));
  await user.click(await screen.findByRole('img', { name: 'portrait.png' }));
  await user.click(screen.getByRole('button', { name: 'Select Asset' }));
  await waitFor(() => expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({ photo_url: FILE.public_url }));
});

it('the campaign editor shows an uploaded banner from its address', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  fakeApi({
    'GET /api/v1/signatures/templates': page([]),
    [`GET /api/v1/signatures/campaigns/${id}/assignments`]: page([]),
    'POST /api/v1/media-files/upload': ok(FILE, 201),
  });
  const campaign = { id, name: 'Winter', template_id: 't1', start_date: '2026-12-01', end_date: '2026-12-31' };
  const { user, container } = renderPage(
    <CampaignEditor campaign={campaign as never} onClose={() => undefined} onSave={() => undefined} />, { permissions: ['admin:full'] });

  await user.click(await screen.findByRole('button', { name: /Next|Continue/ }));
  await user.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, new File(['png'], 'banner.png', { type: 'image/png' }));
  expect(await screen.findByRole('img', { name: 'Campaign banner' })).toHaveAttribute('src', FILE.public_url);
});
