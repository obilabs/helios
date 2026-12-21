import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import SecurityEvents from './SecurityEvents';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const EVENTS = 'GET /api/v1/organization/security-events';
const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const event = (id: string, title: string, acknowledged = false) => ({
  id, event_type: 'login', severity: 'warning', title, description: 'd', user_email: 'pat@example.com',
  acknowledged, created_at: '2026-12-01T00:00:00Z',
});

/** The list read, and the unacknowledged count read (`acknowledged=false`). */
const events = (rows: unknown[], next: string | null = null, unacknowledged: unknown[] = rows) =>
  (call: { url: string }) => (call.url.includes('acknowledged=false') ? page(unacknowledged) : page(rows, next));

describe('Security Events', () => {
  it('shows a reader the first page and the next on "Load more", with the unacknowledged count', async () => {
    const api = fakeApi({
      [EVENTS]: (call) => (call.url.includes('cursor=c2')
        ? page([event(ID2, 'Second event')])
        : events([event(ID1, 'First event')], 'c2', [event(ID1, 'First event'), event(ID2, 'Second event')])(call)),
    });
    const { user } = renderPage(<SecurityEvents />, { permissions: ['security:read'] });

    expect(await screen.findByText('First event')).toBeInTheDocument();
    expect(await screen.findByText('2 unacknowledged')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Second event')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    expect(api.unhandled).toEqual([]);
  });

  it('an admin acknowledges an event', async () => {
    let acknowledged = false;
    const api = fakeApi({
      [EVENTS]: () => (acknowledged ? page([event(ID1, 'First event', true)]) : page([event(ID1, 'First event')])),
      [`PATCH /api/v1/organization/security-events/${ID1}/acknowledge`]: () => { acknowledged = true; return ok({ id: ID1, acknowledged: true }); },
    });
    const { user } = renderPage(<SecurityEvents />, { permissions: ['admin:full'] });

    await user.click(await screen.findByRole('button', { name: 'Acknowledge' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Acknowledge' })).not.toBeInTheDocument());
    expect(screen.getByText('First event')).toBeInTheDocument();
    expect(api.called(`PATCH /api/v1/organization/security-events/${ID1}/acknowledge`)).toBe(true);
    expect(api.unhandled).toEqual([]);
  });

  it('a refused read says so, with no "no events" message and no count', async () => {
    fakeApi({ [EVENTS]: refuse(403, 'forbidden', 'You do not have permission to view security events.') });
    renderPage(<SecurityEvents />, { permissions: [] });

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('You do not have permission to view security events.')).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('No security events found')).not.toBeInTheDocument();
    expect(screen.queryByText(/unacknowledged$/)).not.toBeInTheDocument();
  });

  it('a refused acknowledgement is said, and the event stays on the list', async () => {
    fakeApi({
      [EVENTS]: page([event(ID1, 'First event')]),
      [`PATCH /api/v1/organization/security-events/${ID1}/acknowledge`]: refuse(403, 'forbidden', 'You cannot acknowledge events.'),
    });
    const { user } = renderPage(<SecurityEvents />, { permissions: ['security:read'] });

    await user.click(await screen.findByRole('button', { name: 'Acknowledge' }));
    expect(await screen.findByText('You cannot acknowledge events.')).toBeInTheDocument();
    expect(screen.getByText('First event')).toBeInTheDocument();
  });
});
