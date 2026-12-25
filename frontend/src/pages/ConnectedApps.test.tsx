import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { ConnectedApps } from './ConnectedApps';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const APPS = 'GET /api/v1/organization/security/oauth-apps';
const app = (n: number, riskLevel = 'low', personCount = 1) => ({
  id: `id-${n}`, client_id: `client-${n}`, display_name: `App ${n}`, scopes: ['openid'], risk_level: riskLevel, person_count: personCount,
  first_seen_at: '2026-11-01T12:00:00Z', last_seen_at: '2026-12-01T12:00:00Z',
});

const day = (at: string) => new Date(at).toLocaleDateString();
const RED = 'rgb(220, 38, 38)';

/** The value shown on a stat card, found by its label. */
const card = (label: string) => screen.getByText(label).previousElementSibling?.textContent;

describe('Connected apps', () => {
  it('reads every page of apps for a reader and counts all of them', async () => {
    const api = fakeApi({
      [APPS]: (call) => (call.url.includes('cursor=p2')
        ? page([app(3, 'high', 4)])
        : page([app(1, 'high', 2), app(2, 'low', 3)], 'p2')),
    });
    renderPage(<ConnectedApps organizationId="org-1" />, { permissions: ['security:read'] });

    expect(await screen.findByText('App 3')).toBeInTheDocument();
    expect(screen.getByText('App 1')).toBeInTheDocument();
    expect(card('Connected Apps')).toBe('3');
    expect(card('Total Grants')).toBe('9');
    expect(card('High Risk Apps')).toBe('2');
    expect(api.calls.filter((c) => c.key === APPS).map((c) => c.url)).toEqual([
      expect.stringContaining('limit=500'), expect.stringContaining('cursor=p2'),
    ]);
    expect(api.calls[0].url).toContain('sort_by=person_count&sort_order=desc');
    expect(api.unhandled).toEqual([]);
  });

  it("an admin opens an app's users and revokes it", async () => {
    const api = fakeApi({
      [APPS]: page([app(1, 'high', 2)]),
      'GET /api/v1/organization/security/oauth-apps/client-1/users': page([
        { email: 'pat@example.com', scopes: ['openid'], synced_at: '2026-12-02T12:00:00Z' },
      ]),
      'DELETE /api/v1/organization/security/oauth-apps/client-1': ok({ complete: true, revoked_count: 1, failed_count: 0, not_revoked: [] }),
    });
    const { user } = renderPage(<ConnectedApps organizationId="org-1" />, { permissions: ['admin:full'] });

    await user.click(await screen.findByRole('button', { name: 'View Users' }));
    expect(await screen.findByText('pat@example.com')).toBeInTheDocument();
    expect(screen.getByText('2 users have granted access')).toBeInTheDocument();
    expect(screen.getByText('high risk')).toHaveStyle(`color: ${RED}`);
    expect(screen.getByText(day('2026-12-02T12:00:00Z'))).toBeInTheDocument();
    expect(screen.getAllByText('App 1')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: /Revoke from All Users/ }));
    expect(await screen.findByText(/revoke "App 1" from all 2 users/)).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Revoke All' }));
    expect(await screen.findByText(/Revoked App 1 from 1 users/)).toBeInTheDocument();
    expect(api.called('DELETE /api/v1/organization/security/oauth-apps/client-1')).toBe(true);
    expect(api.unhandled).toEqual([]);
  });

  it('searches and filters the apps, and shows how many people use each, its risk and when it was last seen', async () => {
    fakeApi({ [APPS]: page([app(1, 'high', 24), app(2, 'low', 37)]) });
    const { user, container } = renderPage(<ConnectedApps organizationId="org-1" />, { permissions: ['security:read'] });

    const row = (await screen.findByText('App 1')).closest('tr') as HTMLElement;
    expect(within(row).getByText('24')).toBeInTheDocument();
    expect(within(row).getByText('high')).toBeInTheDocument();
    expect(within(row).getByText(day('2026-12-01T12:00:00Z'))).toBeInTheDocument();
    await user.selectOptions(container.querySelector('select') as HTMLSelectElement, 'low');
    expect(screen.queryByText('App 1')).not.toBeInTheDocument();
    expect(screen.getByText('App 2')).toBeInTheDocument();
    await user.selectOptions(container.querySelector('select') as HTMLSelectElement, 'all');
    await user.type(screen.getByPlaceholderText(/Search/), 'app 1');
    expect(screen.getByText('App 1')).toBeInTheDocument();
    expect(screen.queryByText('App 2')).not.toBeInTheDocument();
  });

  it('a sync says what it read; a revoke that Google refused for some says for how many', async () => {
    fakeApi({
      [APPS]: page([app(1, 'high', 2)]),
      'POST /api/v1/organization/security/oauth-apps/sync': ok({ complete: true, apps_found: 7, processed_person_count: 9 }),
      'GET /api/v1/organization/security/oauth-apps/client-1/users': page([]),
      'DELETE /api/v1/organization/security/oauth-apps/client-1': ok({ complete: false, revoked_count: 3, failed_count: 2, not_revoked: ['a', 'b'] }),
    });
    const { user } = renderPage(<ConnectedApps organizationId="org-1" />, { permissions: ['admin:full'] });

    await user.click(await screen.findByRole('button', { name: /Sync/ }));
    expect(await screen.findByText('Synced 7 apps from 9 users')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'View Users' }));
    await user.click(await screen.findByRole('button', { name: /Revoke from All Users/ }));
    await user.click(await screen.findByRole('button', { name: 'Revoke All' }));
    expect(await screen.findByText('Revoked App 1 from 3 of 5 users; 2 could not be revoked')).toBeInTheDocument();
  });

  it('a sync or revoke that stopped part-way is not reported as done', async () => {
    fakeApi({
      [APPS]: page([app(1, 'high', 2)]),
      'POST /api/v1/organization/security/oauth-apps/sync': ok({ complete: false, apps_found: 4, processed_person_count: 6 }),
      'GET /api/v1/organization/security/oauth-apps/client-1/users': page([]),
      'DELETE /api/v1/organization/security/oauth-apps/client-1': ok({ complete: false, revoked_count: 0, failed_count: 0, not_revoked: [] }),
    });
    const { user } = renderPage(<ConnectedApps organizationId="org-1" />, { permissions: ['admin:full'] });

    await user.click(await screen.findByRole('button', { name: /Sync/ }));
    expect(await screen.findByText('The sync did not finish: 4 apps from 6 users were read before it stopped')).toBeInTheDocument();
    expect(screen.queryByText(/^Synced 0 apps/)).not.toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: 'View Users' }));
    await user.click(await screen.findByRole('button', { name: /Revoke from All Users/ }));
    await user.click(await screen.findByRole('button', { name: 'Revoke All' }));
    expect(await screen.findByText(/The revoke did not finish/)).toBeInTheDocument();
    expect(screen.queryByText(/^Revoked App 1 from 0 users/)).not.toBeInTheDocument();
  });

  it('a refused read says so: no "no apps" message and no zero counts', async () => {
    fakeApi({ [APPS]: refuse(403, 'forbidden', 'You do not have permission to view connected apps.') });
    renderPage(<ConnectedApps organizationId="org-1" />, { permissions: [] });

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('You do not have permission to view connected apps.')).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('No connected apps found')).not.toBeInTheDocument();
    expect(card('Connected Apps')).toBe('-');
    expect(card('Total Grants')).toBe('-');
    expect(card('High Risk Apps')).toBe('-');
  });

  it("a failed read of an app's users is said in the dialog, not shown as nobody", async () => {
    fakeApi({
      [APPS]: page([app(1)]),
      'GET /api/v1/organization/security/oauth-apps/client-1/users': refuse(500, 'internal_error', 'The app users could not be read.'),
    });
    const { user } = renderPage(<ConnectedApps organizationId="org-1" />, { permissions: ['security:read'] });

    await user.click(await screen.findByRole('button', { name: 'View Users' }));
    expect(await screen.findByText('The app users could not be read.')).toBeInTheDocument();
  });
});
