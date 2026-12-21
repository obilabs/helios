import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import Licenses from './Licenses';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const OVERVIEW = 'GET /api/v1/organization/licenses';

const MICROSOFT = {
  id: 'lic-ms-1', source: 'microsoft_365', external_id: '6fd2c87f-b296-42f0-b197-1e91e994b900', name: 'Microsoft 365 E3',
  sku_code: 'ENTERPRISEPACK', seat_unit: 'seat', seat_count: 25, seats_assigned: 20, seats_available: 5,
  last_synced_at: '2026-12-21T10:00:00.000Z', features: ['EXCHANGE_S_ENTERPRISE'],
};
// Google does not report seat totals: null, never 0 or -1.
const GOOGLE = {
  id: 'gw-Google-Apps-1010020025', source: 'google_workspace', external_id: 'Google-Apps/1010020025', name: 'Google Workspace Business Plus',
  sku_code: null, seat_unit: 'seat', seat_count: null, seats_assigned: 4, seats_available: null,
  last_synced_at: null, features: [],
};
const overview = ok({ licenses: [GOOGLE, MICROSOFT], summary: { total: 2, google_workspace: 1, microsoft_365: 1 } });

/** The value shown on a summary card, found by its label. */
const card = (label: string) => screen.getAllByText(label).find((el) => el.classList.contains('summary-label'))?.previousElementSibling?.textContent;
const row = (name: string) => screen.getByText(name).closest('tr')!;

/** Nothing on the page can be edited: what a sync fills is read-only. */
function expectNothingEditable(): void {
  expect(screen.queryAllByRole('textbox')).toEqual([]);
  expect(screen.queryAllByRole('spinbutton')).toEqual([]);
  expect(screen.queryAllByRole('combobox')).toEqual([]);
  expect(screen.queryByRole('button', { name: /save|edit|delete|add/i })).toBeNull();
}

describe('Licenses', () => {
  it('a reader sees the seat fields and when each licence was synced, and nothing to edit', async () => {
    const api = fakeApi({ [OVERVIEW]: overview });
    renderPage(<Licenses />, { permissions: ['platform_licenses:read'] });

    expect(await screen.findByText('Microsoft 365 E3')).toBeInTheDocument();
    const ms = within(row('Microsoft 365 E3'));
    expect(ms.getByText('20')).toBeInTheDocument(); // assigned
    expect(ms.getByText('25')).toBeInTheDocument(); // seats
    expect(ms.getByText('80%')).toBeInTheDocument();
    expect(ms.getByText('ENTERPRISEPACK')).toBeInTheDocument();
    expect(ms.getByText(new Date(MICROSOFT.last_synced_at).toLocaleString())).toBeInTheDocument();

    const g = within(row('Google Workspace Business Plus'));
    expect(g.getByText('4')).toBeInTheDocument();
    expect(g.getAllByText('Not reported')).toHaveLength(2); // seats, usage
    expect(g.getByText('Read live from Google Workspace')).toBeInTheDocument();
    expect(screen.queryByText('-1')).toBeNull();
    expect(screen.queryByText('N/A')).toBeNull();

    expect(card('Total License Types')).toBe('2');
    expect(card('Google Workspace')).toBe('1');
    expect(card('Microsoft 365')).toBe('1');
    expectNothingEditable();
    expect(api.unhandled).toEqual([]);
  });

  it("an admin sees the same read-only seats, and opens a Google licence's holders", async () => {
    const api = fakeApi({
      [OVERVIEW]: overview,
      'GET /api/v1/organization/licenses/Google-Apps/1010020025/users': page([{ email: 'pat@example.com', userId: 'pat@example.com' }]),
    });
    const { user } = renderPage(<Licenses />, { permissions: ['admin:full'] });

    await user.click(await screen.findByText('Microsoft 365 E3'));
    const ms = within(screen.getByRole('dialog', { name: 'Microsoft 365 E3' }));
    expect(ms.getByText('Seats').nextElementSibling?.textContent).toBe('25');
    expect(ms.getByText('Assigned').nextElementSibling?.textContent).toBe('20');
    expect(ms.getByText('Available').nextElementSibling?.textContent).toBe('5');
    expect(ms.getByText(/^From Microsoft 365, synced /)).toBeInTheDocument();
    expectNothingEditable();

    await user.click(screen.getByText('Google Workspace Business Plus'));
    const g = within(screen.getByRole('dialog', { name: 'Google Workspace Business Plus' }));
    expect(g.getByText('Seats').nextElementSibling?.textContent).toBe('Not reported');
    expect(await g.findByText('pat@example.com')).toBeInTheDocument();
    expect(api.called('GET /api/v1/organization/licenses/Google-Apps/1010020025/users')).toBe(true);
    expectNothingEditable();
    expect(api.unhandled).toEqual([]);
  });

  it('a refused read says so: no "no licenses" message and no zero counts', async () => {
    fakeApi({ [OVERVIEW]: refuse(403, 'forbidden', 'You do not have permission to view licenses.') });
    renderPage(<Licenses />, { permissions: [] });

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('You do not have permission to view licenses.')).toBeInTheDocument();
    expect(screen.queryByText('No licenses found')).toBeNull();
    expect(screen.queryByText('Total License Types')).toBeNull();
  });
});
