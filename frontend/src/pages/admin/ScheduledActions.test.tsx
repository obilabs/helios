/**
 * A scheduled action that completed with things it did not do is marked in
 * the list, and its detail panel lists them under "Not done by this run".
 * A clean completion and a failure are shown as before.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import ScheduledActions from './ScheduledActions';
import { fakeApi, ok, page, refuse, renderPage } from '../../test/renderPage';
import type { ActionLog, ScheduledAction } from '../../hooks/queries/useScheduledActions';

const ACTIONS = '/api/v1/lifecycle/scheduled-actions';
const LOGS = '/api/v1/lifecycle/logs';

const action = (id: string, email: string, status: string, errorMessage?: string) => ({
  id, target_email: email, target_first_name: id, target_last_name: 'Example', action_type: 'offboard',
  scheduled_for: '2026-12-20T10:00:00Z', is_recurring: false, status, total_steps: 3, completed_steps: 3,
  error_message: errorMessage, requires_approval: false, created_at: '2026-12-19T10:00:00Z', updated_at: '2026-12-20T10:05:00Z',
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

describe('Scheduled actions: cancelling', () => {
  it('is offered for what is planned and for an offboarding in progress, in the row and the panel', async () => {
    const api = fakeApi({
      [`GET ${ACTIONS}`]: page([action('Ann', 'ann@example.net', 'pending'), action('Ben', 'ben@example.net', 'in_progress'),
        { ...action('Cy', 'cy@example.net', 'in_progress'), action_type: 'suspend' }, action('Di', 'di@example.net', 'completed')]),
      [`GET ${LOGS}`]: page([]), [`DELETE ${ACTIONS}/Ben`]: ok({}),
    });
    const { user } = renderPage(<ScheduledActions organizationId="org-1" />, { permissions: ['admin:full'] });
    const row = async (email: string) => within((await screen.findByText(new RegExp(email.replace('.', '\\.')))).closest('tr')!);
    const offered = [];
    for (const who of ['ann', 'ben', 'cy', 'di']) offered.push((await row(`${who}@example.net`)).queryByTitle('Cancel') !== null);
    expect(offered).toEqual([true, true, false, false]);
    await user.click((await row('ben@example.net')).getByText(/ben@example\.net/));
    await user.click(await screen.findByRole('button', { name: 'Cancel Action' }));
    const buttons = await screen.findAllByRole('button', { name: 'Cancel Action' });
    await user.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(api.calls.some((c) => c.key === `DELETE ${ACTIONS}/Ben`)).toBe(true));
  });
});

describe('Scheduled actions: a cancellation that is refused', () => {
  it('says why in the dialog, which stays open; closed and opened again, it is empty', async () => {
    const why = 'This offboarding has already sent the deletion of an account, so it can no longer be cancelled.';
    fakeApi({
      [`GET ${ACTIONS}`]: page([action('Ben', 'ben@example.net', 'in_progress')]), [`GET ${LOGS}`]: page([]),
      [`DELETE ${ACTIONS}/Ben`]: refuse(400, 'invalid_state', why),
    });
    const { user } = renderPage(<ScheduledActions organizationId="org-1" />, { permissions: ['admin:full'] });
    await user.click(await screen.findByTitle('Cancel'));
    await user.click(await screen.findByRole('button', { name: 'Cancel Action' }));
    const said = await screen.findByText(why);
    expect(said.closest('.modal-content')).toContainElement(screen.getByRole('heading', { name: 'Cancel Scheduled Action' }));
    await user.click(screen.getByRole('button', { name: 'Keep Action' }));
    expect(screen.queryByText(why)).toBeNull();
    await user.click(screen.getByTitle('Cancel'));
    expect(screen.queryByText(why)).toBeNull();
  });
});

describe('Scheduled actions: the fields the server sends', () => {
  const ACTION: ScheduledAction = {
    id: 'a1', person_id: 'p1', target_email: 'pat@example.net', target_first_name: 'Pat', target_last_name: 'Lee', action_type: 'offboard', onboarding_template_id: 't1', offboarding_template_id: 't2',
    template_name: 'Leaver', scheduled_for: '2026-12-20T10:00:00Z', is_recurring: true, recurrence_interval: 'weekly', status: 'in_progress', total_steps: 7, completed_steps: 3, current_step: 'transfer_drive',
    error_message: 'x', requires_approval: true, approved_by: 'u1', approved_at: '2026-12-20T09:00:00Z', rejected_by: 'u2', rejected_at: '2026-12-20T09:00:00Z', rejection_reason: 'r', created_by: 'u1',
    created_at: '2026-12-19T10:00:00Z', updated_at: '2026-12-20T10:05:00Z',
  };
  const LOG: ActionLog = {
    id: 'l1', action_step: 'suspend_account', step_description: 'Suspend the account', step_order: 1, status: 'failed', duration_ms: 1500, error_message: 'Google said no', executed_at: '2026-12-20T10:01:00Z', details: {},
  };

  it('the row and the panel show them, and the logs are asked for by action_id', async () => {
    const api = fakeApi({ [`GET ${ACTIONS}`]: page([ACTION]), [`GET ${LOGS}`]: page([LOG]) });
    const { user } = renderPage(<ScheduledActions organizationId="org-1" />, { permissions: ['admin:full'] });
    const row = (await screen.findByText(/pat@example\.net/)).closest('tr')!;
    expect(row.textContent).toContain('Pat Lee');
    await user.click(within(row).getByText(/pat@example\.net/));
    expect(await screen.findByText('Google said no')).toBeInTheDocument();
    expect(screen.getByText('Suspend the account')).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === `GET ${LOGS}`)?.url).toContain('action_id=a1');
  });
});
