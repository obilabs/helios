/**
 * A scheduled action that completed with things it did not do is marked in
 * the list, and its detail panel lists them under "Not done by this run".
 * A clean completion and a failure are shown as before.
 */
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import ScheduledActions from './ScheduledActions';
import { fakeApi, page, renderPage } from '../../test/renderPage';

const ACTIONS = '/api/v1/lifecycle/scheduled-actions';
const LOGS = '/api/v1/lifecycle/logs';

const action = (id: string, email: string, status: string, errorMessage?: string) => ({
  id, targetEmail: email, targetFirstName: id, targetLastName: 'Example', actionType: 'offboard',
  scheduledFor: '2026-12-20T10:00:00Z', isRecurring: false, status, totalSteps: 3, completedSteps: 3,
  errorMessage, requiresApproval: false, createdAt: '2026-12-19T10:00:00Z', updatedAt: '2026-12-20T10:05:00Z',
});

describe('Scheduled actions: a run completed with items not done', () => {
  it('marks the row, and the panel lists each line; a clean run and a failure are unchanged', async () => {
    fakeApi({
      [`GET ${ACTIONS}`]: page([
        action('Todd', 'todd@example.net', 'completed', 'The group on todd@example.net was not set to "Who can join group: Invited users only".\nSecond line'),
        action('Ada', 'ada@example.net', 'completed'),
        action('Bo', 'bo@example.net', 'failed', 'Release address failed: Backend Error'),
      ]),
      [`GET ${LOGS}`]: page([]),
    });
    const { user } = renderPage(<ScheduledActions organizationId="org-1" />, { permissions: ['admin:full'] });

    const marks = await screen.findAllByLabelText('Completed, with items not done');
    expect(marks).toHaveLength(1);
    const toddRow = marks[0].closest('tr')!;
    expect(within(toddRow).getByText(/todd@example\.net/)).toBeInTheDocument();

    await user.click(within(toddRow).getByText(/todd@example\.net/));
    expect(await screen.findByRole('heading', { name: 'Not done by this run' })).toBeInTheDocument();
    expect(screen.getByText(/was not set to "Who can join group: Invited users only"/)).toBeInTheDocument();
    expect(screen.getByText('Second line')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Error' })).not.toBeInTheDocument();
  });

  it('a failed action still shows its message under "Error"', async () => {
    fakeApi({
      [`GET ${ACTIONS}`]: page([action('Bo', 'bo@example.net', 'failed', 'Release address failed: Backend Error')]),
      [`GET ${LOGS}`]: page([]),
    });
    const { user } = renderPage(<ScheduledActions organizationId="org-1" />, { permissions: ['admin:full'] });
    const cell = await screen.findByText(/bo@example\.net/);
    expect(screen.queryByLabelText('Completed, with items not done')).not.toBeInTheDocument();
    await user.click(cell);
    expect(await screen.findByRole('heading', { name: 'Error' })).toBeInTheDocument();
    expect(screen.getByText('Release address failed: Backend Error')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Not done by this run' })).not.toBeInTheDocument();
  });
});
