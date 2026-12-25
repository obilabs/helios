/**
 * The email engagement widget, drawn. Its figures come from the tracking
 * routes, which answer a 500 when a figure cannot be read: the widget then
 * says so and shows no number at all, rather than a zero that was not
 * measured. With no opens yet it says there is no data.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { EmailEngagementWidget } from './EmailEngagementWidget';
import { fakeApi, ok, page, refuse, renderPage } from '../../test/renderPage';

const STATS = 'GET /api/v1/tracking/my-stats';
const DAILY = 'GET /api/v1/tracking/my-stats/daily';

const NO_OPENS = {
  today: { opens: 0, unique: 0 },
  this_week: { opens: 0, unique: 0 },
  this_month: { opens: 0, unique: 0 },
  trend: { direction: 'stable', percentage: 0 },
  peak_hours: [],
  by_device: { desktop: 0, mobile: 0, tablet: 0 },
};

describe('EmailEngagementWidget', () => {
  it('a failed read shows the error and a retry, and no figures', async () => {
    fakeApi({
      [STATS]: refuse(500, 'internal_error', 'Failed to retrieve statistics'),
      [DAILY]: page([]),
    });
    renderPage(<EmailEngagementWidget />);

    expect(await screen.findByText('Failed to retrieve statistics')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('opens this week')).not.toBeInTheDocument();
  });

  it('no opens yet: says there is no data', async () => {
    fakeApi({ [STATS]: ok(NO_OPENS), [DAILY]: page([]) });
    renderPage(<EmailEngagementWidget />);

    expect(await screen.findByText('No engagement data yet')).toBeInTheDocument();
    expect(screen.getByText('Peak: No data yet')).toBeInTheDocument();
  });
});
