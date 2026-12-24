/**
 * The Training Content page, drawn. The list is read in pages to the end; a
 * reader reaching the page (the nav hides it, a typed URL does not) is refused
 * by the server, and the page must say so rather than offer "create your first
 * training content". A refused stats read, delete or save is said plainly.
 */
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import TrainingContentPage from './TrainingContent';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const LIST = 'GET /api/v1/training/content';
const ID = '00000000-0000-4000-8000-000000000001';
const ID2 = '00000000-0000-4000-8000-000000000002';

const READER = ['people:read', 'training:read'];
const ADMIN = ['admin:full'];

const item = (id: string, title: string) => ({
  id,
  title,
  description: 'Read this first.',
  content_type: 'document',
  estimated_duration_minutes: 15,
  is_active: true,
  is_mandatory: true,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
});

const notAllowed = () => refuse(403, 'forbidden', 'You do not have permission to do this.');

describe('Training Content page', () => {
  it('an admin sees every item, read in pages to the end', async () => {
    const api = fakeApi({
      [LIST]: (call) => (call.url.includes('cursor=') ? page([item(ID2, 'Password basics')]) : page([item(ID, 'Security basics')], 'next')),
    });
    renderPage(<TrainingContentPage />, { permissions: ADMIN });

    expect(await screen.findByRole('heading', { name: 'Security basics' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Password basics' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === LIST)).toHaveLength(2);
    expect(api.calls[0].url).toContain('limit=500');
  });

  it('a reader who reaches the page is told the list was refused, not offered an empty list', async () => {
    fakeApi({ [LIST]: notAllowed() });
    renderPage(<TrainingContentPage />, { permissions: READER });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The training content could not be loaded');
    expect(alert).toHaveTextContent('You do not have permission to do this.');
    expect(screen.queryByText('No training content found')).not.toBeInTheDocument();
  });

  it('an admin with no content sees the empty state', async () => {
    fakeApi({ [LIST]: page([]) });
    renderPage(<TrainingContentPage />, { permissions: ADMIN });
    expect(await screen.findByText('No training content found')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stats are shown from `{ data }`; a refused stats read is said', async () => {
    let refused = false;
    fakeApi({
      [LIST]: page([item(ID, 'Security basics')]),
      [`GET /api/v1/training/content/${ID}/stats`]: () =>
        (refused ? notAllowed() : ok({ total_assigned: 4, completed: 3, in_progress: 1, avg_score: 87.5 })),
    });
    const { user } = renderPage(<TrainingContentPage />, { permissions: ADMIN });

    await screen.findByRole('heading', { name: 'Security basics' });
    await user.click(screen.getByTitle('View Stats'));
    expect(await screen.findByText('4 assigned')).toBeInTheDocument();
    expect(screen.getByText('3 completed')).toBeInTheDocument();
    expect(screen.getByText('88% avg score')).toBeInTheDocument();

    refused = true;
    await user.click(screen.getByTitle('View Stats'));
    expect(await screen.findByRole('alert')).toHaveTextContent('The stats could not be loaded: You do not have permission to do this.');
  });

  it('a refused delete keeps the item and says why', async () => {
    fakeApi({
      [LIST]: page([item(ID, 'Security basics')]),
      [`DELETE /api/v1/training/content/${ID}`]: refuse(404, 'not_found', 'Content not found'),
    });
    const { user } = renderPage(<TrainingContentPage />, { permissions: ADMIN });

    await screen.findByRole('heading', { name: 'Security basics' });
    await user.click(screen.getByTitle('Delete'));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('"Security basics" was not deleted: Content not found');
    expect(screen.getByRole('heading', { name: 'Security basics' })).toBeInTheDocument();
  });

  it('a refused save keeps the editor open with the reason', async () => {
    const api = fakeApi({
      [LIST]: page([]),
      'POST /api/v1/training/content': refuse(500, 'internal_error', 'Failed to create content'),
    });
    const { user } = renderPage(<TrainingContentPage />, { permissions: ADMIN });

    await screen.findByText('No training content found');
    await user.click(screen.getAllByRole('button', { name: /Add Content/ })[0]);
    await user.type(screen.getAllByRole('textbox')[1], 'New course');
    await user.click(screen.getByRole('button', { name: 'Create Content' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved: Failed to create content');
    expect(screen.getByRole('heading', { name: 'Add Content' })).toBeInTheDocument();
    expect(api.called('POST /api/v1/training/content')).toBe(true);
  });
});
