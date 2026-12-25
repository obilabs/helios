/**
 * The Login Locations widget, drawn from whole replies of GET
 * login-activity/map and /stats: the counts, the markers, and one country's
 * figures when its marker is pressed.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { LoginMapWidget } from './LoginMapWidget';
import { fakeApi, ok, renderPage } from '../../test/renderPage';

const MAP = 'GET /api/v1/login-activity/map';
const STATS = 'GET /api/v1/login-activity/stats';
const country = (code: string, name: string, login_count: number, person_count: number, suspicious_count: number) =>
  ({ code, name, login_count, person_count, suspicious_count, last_sign_in_at: '2026-12-01T00:00:00Z', latitude: 45, longitude: -64 });
const locations = { available: true, attribution: { text: 'Location data', url: 'https://example.test' } };
const stats = (over: object = {}) => ok({ total_logins_7d: 41, suspicious_logins_7d: 6, unique_countries_7d: 2, logins_24h: 13, locations, ...over });
const map = (...countries: object[]) => ok({ countries, period: { start: '', end: '' } });
/** The figure above a label. */
const figure = (label: string) => screen.getByText(label).previousElementSibling?.textContent;

describe('Login Locations', () => {
  it("shows the counts and each country's figures", async () => {
    fakeApi({ [MAP]: map(country('CA', 'Canada', 120, 7, 0), country('FR', 'France', 5, 3, 2)), [STATS]: stats() });
    const { user, container } = renderPage(<LoginMapWidget />);

    expect(await screen.findByText('24h logins')).toBeInTheDocument();
    expect([figure('24h logins'), figure('Countries'), figure('7d total')]).toEqual(['13', '2', '41']);
    expect(container.querySelector('.suspicious-badge')?.textContent).toBe('6');
    const markers = [...container.querySelectorAll('.country-marker')];
    expect(markers.map((m) => m.querySelector('.marker-circle')?.getAttribute('r'))).toEqual(['12', '6']);
    expect(markers.map((m) => m.classList.contains('suspicious'))).toEqual([false, true]);
    expect(container.querySelectorAll('.marker-alert-ring')).toHaveLength(1);

    await user.click(markers[1]);
    expect(screen.getByText('3 users')).toBeInTheDocument();
    expect(screen.getByText('5 logins')).toBeInTheDocument();
    expect(screen.getByText('2 suspicious')).toBeInTheDocument();
    await user.click(markers[0]);
    expect(screen.getByText('7 users')).toBeInTheDocument();
    expect(screen.queryByText(/suspicious$/)).not.toBeInTheDocument();
  });

  it('counts logins whose place is not known, and shows no badge without a suspicious one', async () => {
    fakeApi({ [MAP]: map(), [STATS]: stats({ suspicious_logins_7d: 0, unique_countries_7d: 0 }) });
    const { container } = renderPage(<LoginMapWidget />);

    expect(await screen.findByText('7d total')).toBeInTheDocument();
    expect(container.querySelector('.suspicious-badge')).toBeNull();
    expect(screen.queryByText('No login data available')).not.toBeInTheDocument();
  });

  it('says there is no data when there were no logins', async () => {
    fakeApi({ [MAP]: map(), [STATS]: stats({ total_logins_7d: 0, suspicious_logins_7d: 0, unique_countries_7d: 0, logins_24h: 0 }) });
    renderPage(<LoginMapWidget />);
    expect(await screen.findByText('No login data available')).toBeInTheDocument();
  });
});
