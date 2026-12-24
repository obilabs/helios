/**
 * Settings > Email, drawn: the outgoing queue with its limit, and the recent
 * send log, from replies as the server sends them.
 */
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { EmailQueuePanel } from './EmailQueuePanel';
import { EmailSettings } from './EmailSettings';
import { fakeApi, ok, page, refuse, renderPage } from '../../test/renderPage';

const QUEUE = '/api/v1/settings/email/queue';
const ID = '00000000-0000-4000-8000-000000000001';
const LAST_TRY = '2026-12-02T09:00:00.000Z';
const NEXT_TRY = '2026-12-03T10:30:00.000Z';
const shown = (iso: string) => new Date(iso).toLocaleString();

const item = (extra: object = {}) => ({
  id: ID, purpose: 'password_setup', to_email: 'pat@example.com', status: 'pending', attempts: 2, max_attempts: 8,
  next_attempt_at: NEXT_TRY, last_error_code: 'smtp', last_error: 'Connection refused', created_at: LAST_TRY, ...extra,
});
const queue = (items: object[], extra: object = {}) => ({
  paused: false, paused_at: null, rate_per_minute: 30, counts: { pending: 1, sending: 0, sent: 0, failed: 0, cancelled: 0 }, items, ...extra,
});

describe('Settings > Email: the outgoing queue', () => {
  it('shows the limit, and each email with its tries, its next try and its last error', async () => {
    fakeApi({ [`GET ${QUEUE}`]: ok(queue([
      item(),
      item({ id: '00000000-0000-4000-8000-000000000002', to_email: 'sam@example.com', status: 'cancelled', last_error_code: 'email-not-configured', last_error: 'Email is not set up.' }),
    ])) });
    renderPage(<EmailQueuePanel refreshKey={0} configured />, { permissions: ['admin:full'] });

    expect(await screen.findByLabelText('Most emails a minute')).toHaveValue(30);
    expect(screen.queryByRole('button', { name: 'Save limit' })).not.toBeInTheDocument();
    expect(screen.getByText(/At most 30 a minute\./)).toBeInTheDocument();
    const row = within(screen.getByText('pat@example.com').closest('tr')!);
    expect(row.getByText('2 of 8')).toBeInTheDocument();
    expect(row.getByText(shown(LAST_TRY))).toBeInTheDocument();
    expect(row.getByText(`Next try ${shown(NEXT_TRY)}`)).toBeInTheDocument();
    expect(row.getByText('Connection refused')).toBeInTheDocument();
    const other = within(screen.getByText('sam@example.com').closest('tr')!);
    expect(other.getByText('Not sent: email not set up')).toBeInTheDocument();
    expect(other.queryByText('Email is not set up.')).not.toBeInTheDocument();
  });

  it('saves a new limit, retries and cancels an email', async () => {
    const api = fakeApi({
      [`GET ${QUEUE}`]: ok(queue([item(), item({ id: '00000000-0000-4000-8000-000000000003', to_email: 'lee@example.com', status: 'failed' })])),
      [`PUT ${QUEUE}`]: ok({ paused: false, paused_at: null, rate_per_minute: 12 }),
      [`POST ${QUEUE}/${ID}/cancel`]: ok({ cancelled: true }),
      [`POST ${QUEUE}/00000000-0000-4000-8000-000000000003/retry`]: ok({ state: 'queued', queue_id: 'q' }),
    });
    const { user } = renderPage(<EmailQueuePanel refreshKey={0} configured />, { permissions: ['admin:full'] });

    const limit = await screen.findByLabelText('Most emails a minute');
    await user.clear(limit);
    await user.type(limit, '12');
    await user.click(screen.getByRole('button', { name: 'Save limit' }));
    expect(await screen.findByText('At most 12 emails a minute.')).toBeInTheDocument();
    expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({ rate_per_minute: 12 });

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('The email to pat@example.com was cancelled.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Queued again for lee@example.com; not sent yet.')).toBeInTheDocument();
  });
});

describe('Settings > Email: the recent send log', () => {
  it('shows who each email went to, when, and why one was not sent', async () => {
    const attempt = (extra: object) => ({
      id: ID, purpose: 'test', to_address: 'pat@example.com', subject: 'Test email', status: 'failed',
      error_code: 'smtp', error_message: 'Connection refused', attempted_at: LAST_TRY, ...extra,
    });
    fakeApi({
      'GET /api/v1/settings/email': refuse(404, 'not_found', 'Email is not set up.'),
      'GET /api/v1/settings/email/config': ok({ provider: 'smtp', configured: false, config_unreadable: false, config: {}, secret_fields: {} }),
      'GET /api/v1/settings/email/attempts': page([
        attempt({}),
        attempt({ id: '00000000-0000-4000-8000-000000000002', to_address: 'sam@example.com', error_code: 'email-not-configured', error_message: 'No provider.' }),
      ]),
      [`GET ${QUEUE}`]: ok(queue([])),
    });
    renderPage(<EmailSettings />, { permissions: ['admin:full'] });

    const row = within((await screen.findByText('pat@example.com')).closest('tr')!);
    expect(row.getByText(shown(LAST_TRY))).toBeInTheDocument();
    expect(row.getByText('Not sent')).toBeInTheDocument();
    expect(row.getByText('Connection refused')).toBeInTheDocument();
    const other = within(screen.getByText('sam@example.com').closest('tr')!);
    expect(other.getByText('Email not set up')).toBeInTheDocument();
    expect(other.queryByText('No provider.')).not.toBeInTheDocument();
  });
});
