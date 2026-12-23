/**
 * A step that was done with something left undone (a group setting Google did
 * not take) shows as a warning with each line, and counts as completed.
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import ActionTimeline, { type TimelineStep } from './ActionTimeline';

describe('ActionTimeline: a step completed with things not done', () => {
  it('shows each line under the step and counts the step as completed', () => {
    const steps: TimelineStep[] = [
      { id: '1', step: 'suspend_account', stepOrder: 1, status: 'success' },
      {
        id: '2', step: 'release_address', stepOrder: 2, status: 'warning',
        errorMessage: 'The group on old@example.net was not set to "Who can join group: Invited users only".\nSecond line',
      },
    ];
    render(<ActionTimeline steps={steps} actionType="offboard" />);
    expect(screen.getByText('2 / 2 completed')).toBeInTheDocument();
    expect(screen.getByText(/was not set to "Who can join group: Invited users only"/)).toBeInTheDocument();
    expect(screen.getByText(/Second line/)).toBeInTheDocument();
  });
});
