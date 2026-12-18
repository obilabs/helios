/**
 * The person's own onboarding page, drawn. It reads two lists of the signed-in
 * person's own: tasks and training. Either can fail on its own; the page must
 * then say so, and must not show a made-up percentage, "nothing assigned" or
 * "All Done!". Starting and finishing training names the training item, not
 * the progress row.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import UserOnboardingPortal from './UserOnboardingPortal';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const TASKS = 'GET /api/v1/lifecycle/tasks/my';
const TRAINING = 'GET /api/v1/training/my-progress';
const CONTENT = '00000000-0000-4000-8000-0000000000c1';
const PROGRESS = '00000000-0000-4000-8000-0000000000a1';

const task = {
  id: '00000000-0000-4000-8000-0000000000b1',
  title: 'Sign the handbook',
  category: 'hr',
  status: 'completed',
  priority: 'medium',
};

const assigned = {
  id: PROGRESS,
  content_id: CONTENT,
  title: 'Security basics',
  description: 'Read this first.',
  content_type: 'document',
  estimated_duration_minutes: 15,
  is_mandatory: true,
  status: 'not_started',
  progress_percent: 0,
};

const failed = () => refuse(500, 'internal_error', 'Failed to get progress');

describe('Onboarding portal', () => {
  it('a member sees their tasks and training, and progress counts both', async () => {
    const api = fakeApi({ [TASKS]: page([task]), [TRAINING]: page([assigned]) });
    const { user } = renderPage(<UserOnboardingPortal />);

    expect(await screen.findByText('1/1')).toBeInTheDocument(); // tasks
    expect(screen.getByText('0/1')).toBeInTheDocument(); // training
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(api.calls.find((c) => c.key === TRAINING)?.url).toContain('limit=500');

    await user.click(screen.getByRole('button', { name: /^Training/ }));
    expect(screen.getAllByText('Security basics').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Read this first.').length).toBeGreaterThan(0);
  });

  it('starting training names the training item, not the progress row', async () => {
    const api = fakeApi({
      [TASKS]: page([]),
      [TRAINING]: page([assigned]),
      [`POST /api/v1/training/progress/${CONTENT}/start`]: ok({ ...assigned, status: 'in_progress' }),
    });
    const { user } = renderPage(<UserOnboardingPortal />);

    await screen.findByText('0/1');
    await user.click(screen.getAllByRole('button', { name: /Read Document|Start/ })[0]);
    expect(api.called(`POST /api/v1/training/progress/${CONTENT}/start`)).toBe(true);
    expect(api.called(`POST /api/v1/training/progress/${PROGRESS}/start`)).toBe(false);
  });

  it('training that could not be read is said, with no percentage and no "nothing assigned"', async () => {
    fakeApi({ [TASKS]: page([task]), [TRAINING]: failed() });
    const { user } = renderPage(<UserOnboardingPortal />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Your training could not be loaded: Failed to get progress');
    expect(screen.queryByText('100%')).not.toBeInTheDocument();
    expect(screen.getByText('Not loaded')).toBeInTheDocument();
    expect(screen.queryByText('All Done!')).not.toBeInTheDocument();
    // The tasks that did load are still shown.
    expect(await screen.findByText('1/1')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Training/ }));
    expect(screen.queryByText('No Training Assigned')).not.toBeInTheDocument();
  });

  it('tasks that were refused are said; the training still shows', async () => {
    fakeApi({ [TASKS]: refuse(403, 'forbidden', 'You do not have permission to do this.'), [TRAINING]: page([assigned]) });
    const { user } = renderPage(<UserOnboardingPortal />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Your tasks could not be loaded: You do not have permission to do this.');
    expect(await screen.findByText('0/1')).toBeInTheDocument();
    expect(screen.queryByText(/%$/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Tasks/ }));
    expect(screen.queryByText('No Tasks Assigned')).not.toBeInTheDocument();
  });
});
