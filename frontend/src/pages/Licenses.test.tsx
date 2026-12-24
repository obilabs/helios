import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import Licenses from './Licenses';
import { formatDateOnly } from '../utils/dateOnly';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const OVERVIEW = 'GET /api/v1/organization/licenses';

const MICROSOFT = {
  id: 'lic-ms-1', source: 'microsoft_365', external_id: '6fd2c87f-b296-42f0-b197-1e91e994b900', name: 'Microsoft 365 E3',
  sku_code: 'ENTERPRISEPACK', seat_unit: 'seat', seat_count: 25, seats_assigned: 20, seats_available: 5,
  seat_count_reported_on: null, last_synced_at: '2026-12-21T10:00:00.000Z', features: ['EXCHANGE_S_ENTERPRISE'],
};
// Google reports no seat total for this edition: null, never 0 or -1.
const GOOGLE = {
  id: 'lic-gw-1', source: 'google_workspace', external_id: 'Google-Apps/1010020025', name: 'Google Workspace Business Plus',
  sku_code: null, seat_unit: 'seat', seat_count: null, seats_assigned: 4, seats_available: null,
  seat_count_reported_on: null, last_synced_at: '2026-12-22T09:30:00.000Z', features: [] as string[],
};
// One it does report: the total is for a past day.
const GOOGLE_TOTAL = {
  ...GOOGLE, id: 'lic-gw-2', external_id: 'Google-Apps/1010020020', name: 'Google Workspace Enterprise Plus',
  seat_count: 50, seats_assigned: 45, seats_available: 5, seat_count_reported_on: '2026-12-19',
};
const SYNCED = { status: 'completed', last_synced_at: GOOGLE.last_synced_at, error: null };
const reply = (licenses: object[], google_workspace_sync: object | null = SYNCED) => ok({
  licenses, google_workspace_sync,
  summary: { total: licenses.length, google_workspace: licenses.filter((l) => l !== MICROSOFT).length, microsoft_365: licenses.includes(MICROSOFT) ? 1 : 0 },
});
const overview = reply([GOOGLE, MICROSOFT]);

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
    expect(g.getAllByText('Not reported by Google')).toHaveLength(2); // seats, usage
    expect(g.getByText(new Date(GOOGLE.last_synced_at).toLocaleString())).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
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
    expect(g.getByText('Seats').nextElementSibling?.textContent).toBe('Not reported by Google');
    expect(g.getByText(/^From Google Workspace, synced /)).toBeInTheDocument();
    expect(await g.findByText('pat@example.com')).toBeInTheDocument();
    expect(api.called('GET /api/v1/organization/licenses/Google-Apps/1010020025/users')).toBe(true);
    expectNothingEditable();
    expect(api.unhandled).toEqual([]);
  });

  it("a Google total shows the report's date; the assignments do not", async () => {
    fakeApi({ [OVERVIEW]: reply([GOOGLE_TOTAL]) });
    renderPage(<Licenses />, { permissions: ['platform_licenses:read'] });
    const r = within((await screen.findByText(GOOGLE_TOTAL.name)).closest('tr')!);
    expect(r.getByText(`50 as of ${formatDateOnly('2026-12-19')}`)).toBeInTheDocument();
    expect(r.getByText('45')).toBeInTheDocument();
    expect(r.getByText('90%')).toBeInTheDocument();
  });

  it.each([
    ['never synced', [], { status: 'never', last_synced_at: null, error: null }, /have not been synced yet/],
    ['partly read', [GOOGLE], { status: 'partial', last_synced_at: GOOGLE.last_synced_at, error: 'Google refused its usage report.' }, /^Google refused its usage report\.$/],
    ['failed', [GOOGLE], { status: 'failed', last_synced_at: GOOGLE.last_synced_at, error: 'Google did not answer.' },
      `The last Google license sync failed. Google did not answer. The Google licenses shown are from ${new Date(GOOGLE.last_synced_at).toLocaleString()}.`],
  ])('Google licences %s: the page says so', async (_case, licenses, sync, text) => {
    fakeApi({ [OVERVIEW]: reply(licenses, sync) });
    renderPage(<Licenses />, { permissions: ['platform_licenses:read'] });
    expect((await screen.findByRole('status')).textContent).toMatch(text);
  });

  it.each([
    ['completed', 'Not reported by Google'],
    ['partial', 'Not available'],
    ['failed', 'Not available'],
  ])('a missing Google total after a %s sync reads "%s", in the table and the details', async (status, text) => {
    fakeApi({
      [OVERVIEW]: reply([GOOGLE, { ...MICROSOFT, seat_count: null, seats_available: null }], { ...SYNCED, status, error: status === 'completed' ? null : 'x' }),
      'GET /api/v1/organization/licenses/Google-Apps/1010020025/users': page([]),
    });
    const { user } = renderPage(<Licenses />, { permissions: ['platform_licenses:read'] });
    await screen.findByText(GOOGLE.name);
    expect(within(row(GOOGLE.name)).getAllByText(text)).toHaveLength(2); // seats, usage
    expect(within(row(MICROSOFT.name)).getAllByText('Not reported')).toHaveLength(2);
    await user.click(screen.getByText(GOOGLE.name));
    expect(within(screen.getByRole('dialog', { name: GOOGLE.name })).getAllByText(text)).toHaveLength(2); // seats, available
    expect(screen.queryByText(text === 'Not available' ? 'Not reported by Google' : 'Not available')).toBeNull();
  });

  it('a failed read of the holders is said, not shown as nobody', async () => {
    fakeApi({
      [OVERVIEW]: overview,
      'GET /api/v1/organization/licenses/Google-Apps/1010020025/users': refuse(502, 'upstream_error', 'Google did not list the users.'),
    });
    const { user } = renderPage(<Licenses />, { permissions: ['admin:full'] });
    await user.click(await screen.findByText(GOOGLE.name));
    expect(await screen.findByText('Google did not list the users.')).toBeInTheDocument();
    expect(screen.queryByText('Nobody holds this license')).toBeNull();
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
