/** The AI usage page, drawn: the figures the API answers are the ones shown. */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { AIUsage } from './AIUsage';
import { fakeApi, ok, renderPage } from '../../test/renderPage';

describe('AI usage', () => {
  it('shows the totals, the days and the models', async () => {
    fakeApi({
      'GET /api/v1/ai/usage': ok({
        total_requests: 1201, total_tokens: 3402, avg_latency_ms: 153, error_rate: 0.25,
        by_day: [{ date: '2026-12-20', requests: 17, tokens: 19 }],
        by_model: [{ model: 'small-model', requests: 1201, tokens: 3402 }],
      }),
    });
    renderPage(<AIUsage organizationId="org-1" />, { permissions: ['settings:read'] });

    expect(await screen.findByText((1201).toLocaleString())).toBeInTheDocument();
    expect(screen.getAllByText((3402).toLocaleString(), { exact: false }).length).toBeGreaterThan(0);
    expect(screen.getByText('153ms')).toBeInTheDocument();
    expect(screen.getByText('25.0%')).toBeInTheDocument();
    expect(screen.getAllByText(/small-model/).length).toBeGreaterThan(0);
    expect(screen.getAllByText('17').length).toBeGreaterThan(0);
  });
});
